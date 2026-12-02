"""The assistant service: wires brain, memory, governance, missions, proactivity and voice,
and publishes live events (state, messages, approvals, initiatives) to the web UI."""

from __future__ import annotations

import base64
import contextlib
import json
import queue
import sys
import threading
import time
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import Any

from spectre.assistant import call, codeview, engines, greetings, sessions, team, tools, winapi
from spectre.assistant.brain import Brain, ClaudeCLI
from spectre.assistant.company import DEPARTMENTS, Companies
from spectre.assistant.config import (
    AGENT_NAMES,
    AGENT_ORDER,
    AGENT_ROLES,
    HOSTED_AGENTS,
    ROLES,
    AssistantConfig,
    resolve_role,
)
from spectre.assistant.custom_agents import CustomAgents
from spectre.assistant.db import Database
from spectre.assistant.governance import Gate, Level
from spectre.assistant.learning import Learning
from spectre.assistant.meeting import REQUEST_KV, MeetingError, Meetings, Recorder
from spectre.assistant.memory import Memory
from spectre.assistant.messengers import Messenger, Signal, WhatsApp, all_messengers
from spectre.assistant.missions import MissionEngine
from spectre.assistant.proactive import Proactive
from spectre.assistant.providers import ProviderError, Providers, split_ref
from spectre.assistant.routines import Routines
from spectre.assistant.saas import Saas
from spectre.assistant.telegram import Telegram, save_token
from spectre.assistant.vision.faces import (
    SPOOF,
    SPOOF_LOOKS,
    UNKNOWN,
    FaceBook,
    Liveness,
    Presence,
    speaker_note,
)
from spectre.assistant.voice.listen import SAMPLE_RATE, looks_unfinished, to_wav
from spectre.assistant.webhooks import Rejected, Webhooks
from spectre.assistant.webpush import WebPush
from spectre.config import DEFAULT_SPECS, model_label

Event = dict[str, Any]
LEVEL_EVERY_S = 0.05
DEVICE_STATES = ("listening", "thinking", "speaking", "sleeping", "away")
PHONE_HOLD_S = 30.0  # a phone that stopped telling its state (closed, offline) frees the PC
SPEAK_THERE_S = 600.0  # Spectre speaks on the phone for 10 min after the user last used it
ATTACHMENTS = "pieces-jointes"  # in the brain's workspace: files joined to messages
MAX_ATTACHMENTS = 10
INLINE_TEXT = 20_000  # bytes: a short text file also goes into the message


class AssistantService:
    """One instance per running assistant (web server + optional voice)."""

    def __init__(
        self,
        root: Path,
        config: AssistantConfig | None = None,
        *,
        cli: ClaudeCLI | None = None,
        fetch: Callable[[str], Any] | None = None,
    ) -> None:
        self.root = root
        self.config = config or AssistantConfig.load(root)
        self.db = Database(root / "spectre.db")
        self.memory = Memory(self.db)
        self.gate = Gate(
            self.db,
            auto_max_level=self.config.auto_max_level,
            per_minute=self.config.actions_per_minute,
            per_day=self.config.actions_per_day,
        )
        self.ctx = tools.make_context(self.db, root, self.config.allowed_roots)
        self.cli = cli or ClaudeCLI(self.config, root)
        self.brain = Brain(self.db, self.cli, self.config)
        kwargs: dict[str, Any] = {"fetch": fetch} if fetch else {}
        self.proactive = Proactive(
            self.db, self.cli, self.config, self._on_initiative, is_free=self._free, **kwargs
        )
        self.missions = MissionEngine(
            self.db,
            self.cli,
            lambda kind, title, body: self.proactive.add_initiative(kind, title, body),
            model=self.config.mission_model,
            lead_model=self.config.planner_model or self.config.brain_model,
            verifier_model=self.config.verifier_model,
            fallbacks=self.config.fallback_models,
            parallel=self.config.mission_parallel,
        )
        self.providers = Providers(root)
        self.missions.learn = self.config.learn_from_missions
        self.missions.learning_model = self.config.learning_model
        self.missions.earned_autonomy = self.config.earned_autonomy
        self.telegram = Telegram(root, self.db, self._telegram_reply)
        self.messengers = all_messengers(root, self.db, self._remote_reply)
        self.recorder = Recorder(
            Meetings(self.db), self._meeting_stt, self._meeting_mic, self._meeting_done
        )
        self._stt: Any = None
        self.webhooks = Webhooks(self.db)
        self.push = WebPush(self.db, root)
        self._config_mtime = self._config_stamp()
        self.voice: Any = None
        self.voice_state = "off"
        # one conversation, several devices: what the phone is doing, the device the user last
        # spoke into (Spectre answers and announces there, once), phone turns in progress
        self._phone: tuple[str, float] = ("away", -1e9)
        self._last_device: tuple[str, float] = ("pc", -1e9)
        self._phone_turns = 0
        self.phone_wake: Callable[[], Any] | None = None  # makes the phone's wake word spotter
        self._phone_wake_rec: Any = None
        self._wake_lock = threading.Lock()
        self.faces = FaceBook(self.db)
        self.presence = Presence(self.db, self._on_arrival, time.monotonic)
        self.liveness = Liveness(time.monotonic)
        self.phone_liveness = Liveness(time.monotonic)  # another camera, another light
        self.camera: Any = None
        self._spoof_logged_at = -1e9
        self._presence_sent: tuple[Event, float] = ({}, -1e9)
        self._subscribers: list[queue.Queue[Event]] = []
        self._sub_lock = threading.Lock()
        self._busy = threading.Lock()
        self.power: Callable[[], Event] = winapi.power_status  # on battery: may go to sleep
        self._stop = threading.Event()
        self._level_at = 0.0
        self._seen = {
            "approvals": self._max_id("approvals"),
            "initiatives": self._max_id("initiatives"),
            "activity": self._max_id("activity"),
        }
        self._tools_running: set[int] = set()  # tool calls shown as running, awaiting their end

    # ---- lifecycle -----------------------------------------------------------------------

    def start(self, *, background: bool = True) -> None:
        self.memory.mirror(self.root / "memoire")
        if background:  # pragma: no cover - threads exercised manually
            self.missions.start()
            self.proactive.start()
            self.telegram.start()
            for messenger in self.messengers.values():
                messenger.start()
            threading.Thread(target=self._watch, name="spectre-watch", daemon=True).start()
            if self.config.desktop_watch:
                threading.Thread(
                    target=self._watch_desktop, name="spectre-desktop", daemon=True
                ).start()

    def stop(self) -> None:
        self._stop.set()
        self.missions.stop()
        self.proactive.stop()
        self.telegram.stop()
        for messenger in self.messengers.values():
            messenger.stop()
        if self.recorder.recording:
            self.recorder.stop_event.set()
        if self.voice is not None:
            self.voice.stop.set()
        if self.camera is not None:
            self.camera.stop.set()

    # ---- events ----------------------------------------------------------------------------

    def subscribe(self) -> queue.Queue[Event]:
        q: queue.Queue[Event] = queue.Queue(maxsize=500)
        with self._sub_lock:
            self._subscribers.append(q)
        if self.phone_holds():
            q.put({"type": "state", "state": self._phone[0], "detail": "", "device": "phone"})
        else:
            q.put({"type": "state", "state": self.voice_state, "detail": "", "device": "pc"})
        return q

    def unsubscribe(self, q: queue.Queue[Event]) -> None:
        with self._sub_lock:
            if q in self._subscribers:
                self._subscribers.remove(q)

    def publish(self, event: Event) -> None:
        with self._sub_lock:
            targets = list(self._subscribers)
        for q in targets:
            with contextlib.suppress(queue.Full):
                q.put_nowait(event)

    def _free(self) -> bool:
        """Nobody is talking with Spectre right now (a good moment to come over)."""
        return self.voice_state in ("sleeping", "off") and not self._busy.locked()

    # ---- one conversation, several devices -------------------------------------------------

    def device_state(self, device: str, state: str) -> Event:
        """The phone tells where its own voice is (listening, thinking, speaking, sleeping, or
        away when its page is hidden): every page shows it, and the PC stays quiet meanwhile."""
        if device != "phone" or state not in DEVICE_STATES:
            raise ValueError(f"état d'appareil inconnu : {device}/{state}")
        now = time.monotonic()
        self._phone = (state, now)
        if state != "away":
            self._last_device = ("phone", now)
        elif self._last_device[0] == "phone":  # the phone went away: the PC speaks again
            self._last_device = ("pc", now)
        if state in ("sleeping", "away"):  # the phone is done: every page shows the PC again
            self.publish({"type": "state", "state": self.voice_state, "detail": "", "device": "pc"})
        else:
            self.publish({"type": "state", "state": state, "detail": "", "device": "phone"})
        return {"ok": True}

    def remote_wake(self, pcm: bytes, *, start: bool = False, end: bool = False) -> Event:
        """Did the user say « Spectre » into the phone? The phone sends what it hears while
        someone speaks (16 kHz mono int16, in short pieces; `start` opens a stretch of speech,
        `end` closes it). Heard while the PC is already in a conversation: not taken."""
        if self.voice is None or self.phone_wake is None:
            raise ValueError("la voix n'est pas active (lance Spectre avec la voix)")
        with self._wake_lock:
            if self._phone_wake_rec is None:
                self._phone_wake_rec = self.phone_wake()
            spotter = self._phone_wake_rec
            if start:
                spotter.reset()
            heard = bool(spotter.heard(pcm[: len(pcm) // 2 * 2], end=end))
        if not heard:
            return {"wake": False}
        if self.voice_state not in ("sleeping", "off"):
            return {"wake": False, "busy": True}  # the PC heard it first: it answers
        self.device_state("phone", "listening")  # at once: the PC stops listening for its name
        return {"wake": True}

    def phone_holds(self) -> bool:
        """The user is talking with Spectre through the phone right now: the PC does not wake
        (its microphone would hear « Spectre » in the phone's loudspeaker) nor announce."""
        if self._phone_turns > 0:
            return True
        state, at = self._phone
        return state in ("listening", "thinking", "speaking") and (
            time.monotonic() - at < PHONE_HOLD_S
        )

    def speaks_on(self) -> str:
        """Where Spectre's spontaneous words (initiatives, greetings) are said, on one device
        only: the phone when the user spoke into it lately and its page is open, else the PC."""
        device, at = self._last_device
        if device == "phone" and time.monotonic() - at < SPEAK_THERE_S:
            return "phone"
        return "pc"

    def _on_initiative(self, kind: str, title: str, body: str) -> None:
        enabled = self.voice is not None and self.config.speak_initiatives
        where = self.speaks_on()  # said once, on the device the user is using
        self.publish(
            {
                "type": "initiative",
                "kind": kind,
                "title": title,
                "body": body,
                "speak": enabled and where == "phone",
                "on": where,
            }
        )
        if kind == "lien":  # Spectre comes to talk: its words join the conversation
            self.publish({"type": "message", "role": "spectre", "text": body, "channel": "voice"})
        speak = enabled and where == "pc" and not self.phone_holds()
        if speak and self.voice_state == "sleeping":
            threading.Thread(target=self._announce, args=(kind, title, body), daemon=True).start()
        self._to_telegram(f"{title}\n{body}" if kind != "lien" else body)
        self._to_devices(title, body)

    def _to_devices(self, title: str, body: str) -> None:
        """A native notification on every subscribed device (in the background)."""
        if self.push.subscriptions():
            threading.Thread(target=self.push.send, args=(title, body), daemon=True).start()

    def _to_telegram(self, text: str) -> None:
        """Also send it to the paired Telegram chats and messaging contacts (in the
        background: never blocks)."""
        if not self.config.telegram_notify:
            return
        if self.telegram.chats():
            threading.Thread(target=self.telegram.broadcast, args=(text,), daemon=True).start()
        for messenger in self.messengers.values():
            if messenger.configured and messenger.contacts():
                threading.Thread(target=messenger.broadcast, args=(text,), daemon=True).start()

    def _announce(self, kind: str, title: str, body: str) -> None:
        if kind == "lien":
            self.voice.say(body)
            self.voice.trigger()  # then listen, so the user can simply answer
        else:
            self.voice.say(f"{title}. {body}")

    def _max_id(self, table: str) -> int:
        row = self.db.one(f"SELECT COALESCE(MAX(id), 0) AS n FROM {table}")  # noqa: S608 - fixed
        return int(row["n"]) if row else 0

    def _config_stamp(self) -> float:
        try:
            return (self.root / "config.json").stat().st_mtime
        except OSError:
            return 0.0

    def reload_config(self) -> bool:
        """Pick up `config.json` changed by another process (the brain's `set_model` tool runs
        in the MCP server); the same config object is shared by the brain and proactivity."""
        stamp = self._config_stamp()
        if stamp == self._config_mtime:
            return False
        self._config_mtime = stamp
        fresh = AssistantConfig.load(self.root)
        self.config.__dict__.update(fresh.__dict__)
        self._apply_config()
        self.publish({"type": "config", "brain_model": self.config.brain_model})
        return True

    def _apply_config(self) -> None:
        cfg = self.config
        self.gate.auto_max_level = cfg.auto_max_level
        self.gate.per_minute = cfg.actions_per_minute
        self.gate.per_day = cfg.actions_per_day
        self.missions.model = cfg.mission_model
        self.missions.lead_model = cfg.planner_model or cfg.brain_model
        self.missions.verifier_model = cfg.verifier_model
        self.missions.fallbacks = list(cfg.fallback_models)
        self.missions.parallel = cfg.mission_parallel
        self.missions.learn = cfg.learn_from_missions
        self.missions.learning_model = cfg.learning_model
        self.missions.earned_autonomy = cfg.earned_autonomy

    def poll_changes(self) -> None:
        """Publish approvals/initiatives created elsewhere (e.g. by the MCP tool process)."""
        self.reload_config()
        self._meeting_request()
        self.poll_tools()
        for table, kind in (("approvals", "approval"), ("initiatives", "initiative_row")):
            rows = self.db.all(
                f"SELECT * FROM {table} WHERE id > ? ORDER BY id",  # noqa: S608 - fixed names
                (self._seen[table],),
            )
            for row in rows:
                self._seen[table] = row["id"]
                self.publish({"type": kind, "row": row})
                if kind == "approval":
                    self._to_devices(
                        "Spectre attend ta validation",
                        f"#{row['id']} {row['tool']} : {row['reason']}",
                    )
                    self._to_telegram(
                        f"Spectre attend ta validation (#{row['id']}, {row['tool']}) : "
                        f"{row['reason']}.\nRéponds /approve {row['id']} ou /deny {row['id']}."
                    )

    def poll_tools(self) -> None:
        """Publish every tool call as it starts and ends, Spectre's and its agents' alike (the
        CLI agents' calls are written by their MCP process): the page opens them live."""
        from spectre.assistant import activity

        rows = self.db.all(
            "SELECT * FROM activity WHERE kind = 'tool' AND id > ? ORDER BY id LIMIT 200",
            (self._seen["activity"],),
        )
        if self._tools_running:
            marks = ",".join("?" * len(self._tools_running))
            rows += self.db.all(
                f"SELECT * FROM activity WHERE id IN ({marks}) AND status != 'running'",  # noqa: S608
                tuple(sorted(self._tools_running)),
            )
        for row in rows:
            self._seen["activity"] = max(self._seen["activity"], row["id"])
            if row["status"] == "running":
                self._tools_running.add(row["id"])
            else:
                self._tools_running.discard(row["id"])
            self.publish({"type": "tool", **activity.live(row)})

    def _watch(self) -> None:  # pragma: no cover - thread wrapper
        while not self._stop.wait(1.5):
            self.poll_changes()

    def _watch_desktop(self) -> None:  # pragma: no cover - needs a real Windows desktop
        """Every few seconds, the programs the user opened or closed (desktop_apps)."""
        from spectre.assistant import desktop

        watcher = desktop.Desktop(self.db)
        while not self._stop.wait(5.0):
            try:
                watcher.observe(front=desktop.front_window())
            except (OSError, AttributeError, ValueError):
                continue

    # ---- conversation ----------------------------------------------------------------------

    def set_level(self, rms: float) -> None:
        """Loudness heard or spoken (int16 RMS), throttled to ~20 events/s for the voice orb."""
        now = time.monotonic()
        if rms > 0 and now - self._level_at < LEVEL_EVERY_S:
            return
        self._level_at = now
        level = min(1.0, (max(rms, 0.0) / 6000) ** 0.6)
        # the PC's microphone or voice: a page shows it only while the PC is in a conversation
        self.publish({"type": "level", "v": round(level, 3), "device": "pc"})

    def set_voice_state(self, state: str, detail: str = "") -> None:
        if state != "heard":
            self.voice_state = state
        if state == "listening":
            self._last_device = ("pc", time.monotonic())
        if state == "listening" and self.camera is not None:
            wake = getattr(self.camera, "wake", None)
            if wake is not None:  # someone speaks: the camera looks at full pace at once
                wake()
        self.publish({"type": "state", "state": state, "detail": detail, "device": "pc"})

    def attach(self, name: str, data: bytes) -> Event:
        """Keep a file the user joins to a message (paperclip, paste, drop) in the workspace,
        where Spectre reads it whole when the message is sent."""
        from spectre import attachments

        path = attachments.store(self.cli.workspace / ATTACHMENTS, name, data)
        return {
            "id": path.name,
            "name": attachments.safe_name(name),
            "kind": attachments.kind(path.name),
            "size": len(data),
        }

    def joined(self, ids: list[str]) -> str:
        """What a message says of its attached files: where Spectre reads each one, and the
        text of the short text ones (an engine without file reading still sees it)."""
        from spectre import attachments

        folder = self.cli.workspace / ATTACHMENTS
        lines = []
        for raw in ids[:MAX_ATTACHMENTS]:
            path = folder / Path(raw).name
            if not path.is_file():
                raise ValueError(f"pièce jointe introuvable : {raw}")
            name = path.name.split("-", 1)[-1]
            kind = attachments.kind(path.name)
            line = (
                f"[Pièce jointe : {name} ({kind}, {path.stat().st_size // 1024 + 1} Ko) — "
                f"lis-la avec l'outil Read : {ATTACHMENTS}/{path.name}]"
            )
            if kind == "texte" and path.stat().st_size <= INLINE_TEXT:
                line += f"\n--- {name} ---\n{attachments.decode(path.read_bytes()).strip()}"
            lines.append(line)
        return "\n".join(lines)

    def chat(
        self,
        text: str,
        channel: str = "text",
        attached: list[str] | None = None,
        note: str = "",
    ) -> str:
        """One turn with the brain (serialised: Spectre answers one thing at a time). `note`
        is context for the brain only (who the camera sees), never shown as the user's words."""
        text = text.strip()
        if attached:
            text = f"{text or 'Regarde ce que je te joins.'}\n\n{self.joined(attached)}"
        if not text:
            raise ValueError("message vide")
        self.publish({"type": "message", "role": "user", "text": text, "channel": channel})
        if text.split(maxsplit=1)[0].lower() == "/model":
            answer = self.model_command(text)
            self.publish({"type": "message", "role": "spectre", "text": answer, "channel": channel})
            return answer
        with self._busy:
            if channel == "text":
                self.publish({"type": "state", "state": "thinking", "detail": ""})
            reply = self.brain.ask(text, channel=channel, note=note)
            if channel == "text":
                self.publish({"type": "state", "state": self.voice_state, "detail": ""})
        self.publish(
            {
                "type": "message",
                "role": "spectre",
                "text": reply.text,
                "channel": channel,
                "error": reply.is_error,
            }
        )
        self.poll_changes()
        return reply.text

    def history(self, limit: int = 60) -> list[Event]:
        rows = self.db.all(
            "SELECT ts, kind, source, text FROM events WHERE kind IN ('utterance', 'reply') "
            "ORDER BY id DESC LIMIT ?",
            (limit,),
        )
        return [
            {
                "ts": r["ts"],
                "role": "user" if r["source"] == "user" else "spectre",
                "text": r["text"],
            }
            for r in reversed(rows)
        ]

    # ---- approvals, missions, initiatives, memory -----------------------------------------

    def approvals(self, status: str = "pending") -> list[Event]:
        return self.db.all(
            "SELECT * FROM approvals WHERE status = ? ORDER BY id DESC LIMIT 50", (status,)
        )

    def approve(self, approval_id: int) -> str:
        result = tools.run_approved(self.gate, self.ctx, approval_id)
        self.publish({"type": "approval_done", "id": approval_id, "result": result})
        self.db.log_event("approval", "user", f"validé #{approval_id}: {result[:200]}")
        return result

    def deny(self, approval_id: int, reason: str = "") -> None:
        tools.deny(self.ctx, approval_id, reason)
        self.publish({"type": "approval_done", "id": approval_id, "result": "refusé"})
        self.db.log_event("approval", "user", f"refusé #{approval_id}")

    def missions_list(self) -> list[Event]:
        from spectre.assistant.learning import mission_changes

        rows = self.db.all(
            "SELECT id, ts, goal, status, steps, report, error, updated_at FROM missions "
            "ORDER BY id DESC LIMIT 30"
        )
        for row in rows:  # file changes a restore point can undo
            row["changes"] = len(mission_changes(self.db, row["id"]))
        return rows

    def rollback_mission(self, mission_id: int) -> str:
        """The user's own click: undo the mission's file changes (audited)."""
        from spectre.assistant import actions

        result = actions.rollback_mission(self.ctx, mission_id)
        self.gate.record(
            "rollback_mission",
            {"mission_id": mission_id},
            Level.DESTRUCTIVE,
            "overwrite_file",
            "user",
            result,
        )
        return result

    # ---- learning -------------------------------------------------------------------------------

    def learning(self) -> Learning:
        return Learning(self.db, self.root)

    def learning_state(self) -> Event:
        learning = self.learning()
        return {
            "proposals": learning.proposals(),
            "skills": learning.skills(),
            "archived": learning.skills(archived=True),
            "learn": self.config.learn_from_missions,
        }

    def learning_decide(self, proposal_id: int, approve: bool) -> Event:
        learning = self.learning()
        row = learning.approve(proposal_id) if approve else learning.reject(proposal_id)
        self.gate.record(
            "skill_proposal",
            {"id": proposal_id, "name": row["name"]},
            Level.WRITE,
            "skill",
            "user",
            row["status"],
        )
        return row

    def learning_skill(self, name: str, action: str) -> Event:
        learning = self.learning()
        if action == "pin":
            learning.pin(name, True)
        elif action == "unpin":
            learning.pin(name, False)
        elif action == "archive":
            learning.archive(name)
        elif action == "restore":
            learning.restore(name)
        else:
            raise KeyError(action)
        return self.learning_state()

    def search(self, query: str) -> list[Event]:
        from spectre.assistant.learning import search_history

        return search_history(self.db, query, 20)

    def start_mission(self, goal: str, kind: str = "mission", agent: str = "") -> str:
        args = {"goal": goal, "kind": kind} | ({"agent": agent} if agent else {})
        return tools.execute(self.gate, self.ctx, "start_mission", args)

    # ---- technical department ---------------------------------------------------------------

    def dev(self, company_id: int) -> Event:
        from spectre.assistant.devteam import DevTeam

        company = Companies(self.db).get(company_id)
        devteam = DevTeam(self.db, self.root)
        return {"config": devteam.config(company["id"]), "jobs": devteam.jobs(company["id"])}

    def dev_configure(self, company_id: int, data: dict[str, Any]) -> Event:
        """The user's own form: configure the repository (audited)."""
        from spectre.assistant import actions
        from spectre.assistant.devteam import DevTeam

        company = Companies(self.db).get(company_id)
        repo = actions.resolve_path(self.ctx, str(data.get("path", "")))
        setup = DevTeam(self.db, self.root).configure(
            company["id"],
            str(repo),
            str(data.get("test_command", "")),
            str(data.get("base_branch", "")),
            str(data.get("sandbox", "") or "local"),
            str(data.get("docker_image", "")),
            str(data.get("env_allow", "")),
        )
        self.gate.record("set_dev_repo", setup, Level.CRITICAL, "dev_config", "user", "")
        return setup

    def dev_action(self, job_id: int, action: str) -> str:
        """The user's own click: open the PR or discard the work (audited)."""
        from spectre.assistant.devteam import DevTeam

        devteam = DevTeam(self.db, self.root)
        if action == "pr":
            result = devteam.open_pr(job_id)
            self.gate.record(
                "open_pr", {"job": job_id}, Level.EXTERNAL, "external_send", "user", result
            )
        elif action == "discard":
            result = devteam.discard(job_id)
            self.gate.record(
                "discard_dev_job", {"job": job_id}, Level.DESTRUCTIVE, "delete_file", "user", result
            )
        else:
            raise KeyError(action)
        self.publish({"type": "company"})
        return result

    # ---- meetings ------------------------------------------------------------------------------

    def _meeting_stt(self) -> Any:
        """The speech engine: the voice loop's, or a local one loaded on first use."""
        if self.voice is not None and getattr(self.voice, "stt", None) is not None:
            return self.voice.stt
        if self._stt is None:
            try:
                from spectre.assistant.voice.engines import WhisperSTT
            except ImportError as exc:
                raise MeetingError(
                    "la reconnaissance vocale n'est pas installée (uv sync --extra voice)"
                ) from exc
            self._stt = WhisperSTT(self.config.stt_model, self.config.language)
        return self._stt

    def _meeting_mic(self) -> Any:  # pragma: no cover - real microphone
        from spectre.assistant.voice.engines import Microphone, pick_microphone

        return Microphone(device=pick_microphone(self.config.mic_device)[0])

    def _voice_muted(self, muted: bool) -> None:
        """Spectre must not answer « Spectre » said during a meeting."""
        mic = getattr(self.voice, "mic", None)
        muted_event = getattr(mic, "muted", None)
        if muted_event is not None:
            (muted_event.set if muted else muted_event.clear)()

    def _meeting_done(self, kind: str, title: str, body: str) -> None:
        self._voice_muted(False)
        self.proactive.add_initiative(kind, title, body)
        self.publish({"type": "meeting"})

    def meetings(self) -> list[Event]:
        return Meetings(self.db).all()

    def meeting(self, meeting_id: int) -> Event:
        return Meetings(self.db).get(meeting_id) | {"recording": self.recorder.recording}

    def meeting_start(self, title: str = "", company: str = "") -> Event:
        company_id = Companies(self.db).get(company)["id"] if company.strip() else None
        self._voice_muted(True)  # before listening: a short meeting may end at once
        try:
            meeting = self.recorder.start(title, company_id)
        except Exception:
            self._voice_muted(False)
            raise
        self.gate.record("meeting", {"id": meeting["id"]}, Level.WRITE, "meeting", "user", "start")
        self.publish({"type": "meeting"})
        return meeting

    def meeting_stop(self) -> Event:
        meeting_id = self.recorder.stop()
        self._voice_muted(False)
        self.publish({"type": "meeting"})
        return Meetings(self.db).get(int(meeting_id or 0))

    def meeting_upload(self, data: bytes, title: str = "", company: str = "") -> Event:
        company_id = Companies(self.db).get(company)["id"] if company.strip() else None
        meeting = self.recorder.transcribe_file(data, title, company_id)
        self.publish({"type": "meeting"})
        return meeting

    def _meeting_request(self) -> None:
        """A start or stop asked by the brain's `meeting` tool (another process)."""
        raw = self.db.get_kv(REQUEST_KV)
        if not raw:
            return
        self.db.set_kv(REQUEST_KV, "")
        try:
            request = json.loads(raw)
            if request.get("action") == "start":
                company = str(request.get("company") or "")
                self.meeting_start(str(request.get("title") or ""), company)
            elif request.get("action") == "stop" and self.recorder.recording:
                self.meeting_stop()
        except (MeetingError, ValueError) as exc:
            self.proactive.add_initiative("reunion", "Réunion impossible", str(exc))

    # ---- Telegram ----------------------------------------------------------------------------

    def _telegram_reply(self, text: str, chat_id: int) -> str:
        """A message from a paired Telegram chat: a command, or a turn with the brain."""
        return self._remote_reply(text, "telegram")

    def _remote_reply(self, text: str, channel: str) -> str:
        """A message from a paired chat (Telegram, WhatsApp, Signal, Discord, Reddit)."""
        command, _, rest = text.partition(" ")
        command = command.lower().split("@")[0]
        try:
            if command in ("/approve", "/valider") and rest.strip().lstrip("#").isdigit():
                return f"Validé : {self.approve(int(rest.strip().lstrip('#')))}"
            if command in ("/deny", "/refuser") and rest.strip().lstrip("#").isdigit():
                self.deny(int(rest.strip().lstrip("#")), f"refusé depuis {channel}")
                return "Refusé."
        except (KeyError, ValueError) as exc:
            return f"Impossible : {exc}"
        if command == "/status":
            s = self.status()
            return (
                f"Cerveau : {s['brain_label']}. Validations en attente : {s['pending_approvals']}. "
                f"Missions en cours : {s['missions_running']}."
            )
        return self.chat(text, channel)

    def telegram_status(self) -> Event:
        return self.telegram.status() | {"notify": self.config.telegram_notify}

    def telegram_token(self, token: str) -> Event:
        """Save the bot token (in the assistant's .env, never shown back) and start the bot."""
        save_token(self.root, token)
        self.telegram.stop()
        self.telegram.connect()
        self.telegram.start()
        self.gate.record("telegram_token", {}, Level.CRITICAL, "external_send", "user", "jeton")
        return self.telegram_status()

    def telegram_pair(self) -> Event:
        if not self.telegram.token:
            raise ValueError("ajoute d'abord le jeton du bot (donné par @BotFather)")
        if not self.telegram.username:  # the @name makes the QR code's link
            with contextlib.suppress(OSError, ValueError, KeyError):
                self.telegram.connect()
        self.telegram.pairing_code()
        return self.telegram_status()

    # ---- other messaging apps (messengers.py) ----------------------------------------------

    def _messenger(self, name: str) -> Messenger:
        if name not in self.messengers:
            raise KeyError(f"messagerie inconnue : {name}")
        return self.messengers[name]

    def messengers_status(self) -> list[Event]:
        return [m.status() for m in self.messengers.values()]

    def messenger_setup(self, name: str, values: dict[str, Any]) -> Event:
        """Save an app's settings (in the assistant's .env, never shown back) and start it."""
        messenger = self._messenger(name)
        messenger.setup(values)
        messenger.restart()
        self.gate.record(f"{name}_setup", {}, Level.CRITICAL, "external_send", "user", "réglages")
        return messenger.status()

    def messenger_pair(self, name: str) -> Event:
        messenger = self._messenger(name)
        if isinstance(messenger, Signal):
            messenger.start_link()
            return messenger.status()
        if not messenger.configured:
            raise ValueError(f"règle d'abord {messenger.label} (voir le guide)")
        with contextlib.suppress(OSError, ValueError, KeyError, RuntimeError):
            messenger.connect()  # the bot's name or number makes the QR code's link
        messenger.pairing_code()
        return messenger.status()

    def messenger_unlink(self, name: str, contact_id: str) -> Event:
        messenger = self._messenger(name)
        messenger.unlink(contact_id)
        return messenger.status()

    def whatsapp_verify(self, query: dict[str, str]) -> tuple[int, str]:
        whatsapp = self.messengers["whatsapp"]
        return whatsapp.verify(query) if isinstance(whatsapp, WhatsApp) else (404, "")

    def whatsapp_receive(self, headers: dict[str, str], body: bytes) -> int:
        whatsapp = self.messengers["whatsapp"]
        return whatsapp.receive(headers, body) if isinstance(whatsapp, WhatsApp) else 404

    def telegram_unlink(self, chat_id: int) -> Event:
        self.telegram.unlink(chat_id)
        return self.telegram_status()

    # ---- routines and webhooks -------------------------------------------------------------

    def routines(self) -> list[Event]:
        return Routines(self.db).all()

    def webhooks_list(self, base: str = "") -> list[Event]:
        """The webhooks, with their URL; secrets are shown only in part."""
        return [
            w | {"secret": f"{w['secret'][:6]}…", "url": f"{base}/hooks/{w['name']}"}
            for w in self.webhooks.all()
        ]

    def create_webhook(self, data: dict[str, Any], base: str = "") -> Event:
        """Create a webhook from the interface; its full secret is returned this once."""
        events = data.get("events") or []
        if isinstance(events, str):
            events = [e for e in events.replace(";", ",").split(",") if e.strip()]
        row = self.webhooks.create(
            str(data.get("name", "")),
            str(data.get("source", "generic")),
            action=str(data.get("action", "notify")),
            instructions=str(data.get("instructions", "")),
            events=[str(e) for e in events],
            secret=str(data.get("secret", "")),
            agent=str(data.get("agent", "")),
        )
        self.gate.record(
            "create_webhook", {"name": row["name"]}, Level.WRITE, "webhook", "user", ""
        )
        return row | {"url": f"{base}/hooks/{row['name']}"}

    def delete_webhook(self, name: str) -> Event:
        row = self.webhooks.delete(name)
        self.gate.record("delete_webhook", {"name": name}, Level.DESTRUCTIVE, "webhook", "user", "")
        return {"name": row["name"]}

    # ---- external MCP servers (added by the user from the interface) ------------------------

    def mcp_list(self) -> list[Event]:
        from spectre.assistant import mcp_clients

        return mcp_clients.describe(self.root)

    def mcp_save(self, data: dict[str, Any]) -> Event:
        from spectre.assistant import mcp_clients
        from spectre.assistant.actions import ActionError

        try:
            card = mcp_clients.save_from_user(self.root, data)
        except (ActionError, ValueError) as exc:
            raise ValueError(str(exc)) from exc
        self.gate.record(
            "mcp_server_save", {"name": card["name"], "target": card["target"]},
            Level.WRITE, "mcp_server", "user", "",
        )  # fmt: skip
        return card

    def mcp_delete(self, name: str) -> Event:
        from spectre.assistant import mcp_clients
        from spectre.assistant.actions import ActionError

        try:
            result = mcp_clients.delete(self.root, name)
        except ActionError as exc:
            raise ValueError(str(exc)) from exc
        self.gate.record(
            "mcp_server_delete", {"name": name}, Level.DESTRUCTIVE, "mcp_server", "user", ""
        )
        return {"result": result}

    def mcp_toggle(self, name: str, enabled: bool) -> Event:
        from spectre.assistant import mcp_clients
        from spectre.assistant.actions import ActionError

        try:
            return mcp_clients.set_enabled(self.root, name, enabled)
        except ActionError as exc:
            raise ValueError(str(exc)) from exc

    def mcp_agents(self, name: str, agents: str) -> Event:
        """The user sets which agents may use a plugged server (empty = every agent)."""
        from spectre.assistant import mcp_clients
        from spectre.assistant.actions import ActionError

        try:
            card = mcp_clients.set_agents(self.root, name, agents.strip() or "tous")
        except ActionError as exc:
            raise ValueError(str(exc)) from exc
        self.gate.record(
            "mcp_server_agents", {"name": name, "agents": agents},
            Level.WRITE, "mcp_server", "user", "",
        )  # fmt: skip
        return card

    def mcp_secret(self, name: str, var: str, value: str) -> Event:
        """The user types a secret a card refers to; only its name reaches the audit."""
        from spectre.assistant import mcp_clients
        from spectre.assistant.actions import ActionError

        try:
            card = mcp_clients.set_secret(self.root, name, var, value)
        except ActionError as exc:
            raise ValueError(str(exc)) from exc
        self.gate.record(
            "mcp_server_secret", {"name": name, "secret": var},
            Level.WRITE, "mcp_server", "user", "",
        )  # fmt: skip
        return card

    def mcp_test(self, name: str) -> Event:
        """Connect to a server and list its tools (the user's check after adding it)."""
        from spectre.assistant import mcp_clients
        from spectre.assistant.actions import ActionError

        try:
            found = mcp_clients.list_tools(self.ctx, name)
        except ActionError as exc:
            return {"ok": False, "error": str(exc), "tools": []}
        return {
            "ok": True,
            "tools": [{"name": t["name"], "description": t["description"]} for t in found],
        }

    # ---- the pages the user opens in Chrome (Spectre's extension) ---------------------------

    def browser_page(self, authorization: str, body: bytes) -> tuple[int, str]:
        """`POST /browser/page` from the extension: (HTTP status, message)."""
        from spectre.assistant import browser_pages

        if not browser_pages.authorized(self.root, authorization):
            return 401, "clé de l'extension invalide (copie-la depuis les réglages de Spectre)"
        try:
            data = json.loads(body.decode("utf-8") or "{}")
            if not isinstance(data, dict):
                raise ValueError("objet JSON attendu")
            saved = browser_pages.Pages(self.db).save(
                str(data.get("url", "")), str(data.get("title", "")), str(data.get("text", ""))
            )
        except (ValueError, UnicodeDecodeError) as exc:
            return 400, str(exc)
        return 200, f"page #{saved['id']} reçue ({saved['chars']} caractères)"

    def browser(self) -> Event:
        from spectre.assistant import browser_pages

        return {
            "ready": bool(browser_pages.token(self.root, create=False)),
            "pages": browser_pages.Pages(self.db).recent(),
            "extension": str(Path(__file__).resolve().parents[3] / "tools" / "chrome-extension"),
        }

    def browser_token(self, renew: bool = False) -> Event:
        from spectre.assistant import browser_pages

        value = browser_pages.renew(self.root) if renew else browser_pages.token(self.root)
        return {"token": value}

    def browser_forget(self) -> Event:
        from spectre.assistant import browser_pages

        return {"forgotten": browser_pages.Pages(self.db).forget()}

    def hook(self, name: str, headers: dict[str, str], body: bytes) -> tuple[int, str]:
        """A call on /hooks/<name>: (HTTP status, message)."""
        try:
            done = self.webhooks.receive(name, headers, body, self.proactive.add_initiative)
        except Rejected as exc:
            self.db.log_event("webhook_refused", "web", f"{name}: {exc.reason}")
            return exc.status, exc.reason
        return 200, done

    # ---- earned autonomy and costs -----------------------------------------------------------

    def trust_board(self) -> list[Event]:
        from spectre.assistant.trust import Trust

        return Trust(self.db).agents()

    def costs(self, company_id: int | None = None, days: int = 30) -> Event:
        from spectre.assistant import spend

        return spend.summary(self.db, datetime.now().astimezone(), company_id, days)

    # ---- board and experiments ----------------------------------------------------------------

    def decisions(self, company_id: int) -> Event:
        from spectre.assistant.board import Board, memo
        from spectre.assistant.experiments import Experiments, describe

        company = Companies(self.db).get(company_id)
        rows = Board(self.db, self.root).all(company["id"])
        experiments = Experiments(self.db, self.root).all(company["id"])
        return {
            "decisions": [
                d | {"memo": memo(d, company["name"]) if d["status"] != "deliberating" else ""}
                for d in rows
            ],
            "experiments": [e | {"text": describe(e)} for e in experiments],
            "metrics": sorted(self.saas().kpis(company["id"], datetime.now().astimezone())),
        }

    # ---- SaaS monitoring -------------------------------------------------------------------------

    def saas(self) -> Saas:
        return Saas(self.db, self.root)

    def saas_dashboard(self, company_id: int) -> Event:
        Companies(self.db).get(company_id)
        return self.saas().dashboard(company_id, datetime.now().astimezone())

    def saas_add_source(self, company_id: int, data: dict[str, Any]) -> Event:
        """Add a source; its key goes to the assistant's .env and is never sent back."""
        Companies(self.db).get(company_id)
        keys = ("url", "table", "date_column", "repo", "fields", "address", "coins", "currency")
        config: dict[str, Any] = {k: data[k] for k in keys if k in data}
        source = self.saas().add_source(
            company_id,
            str(data.get("kind", "")),
            str(data.get("name", "")),
            config,
            str(data.get("key", "")),
        )
        self.gate.record(
            "saas_source",
            {"kind": source["kind"], "name": source["name"]},
            Level.WRITE,
            "company",
            "user",
            "",
        )
        threading.Thread(target=self.saas_check, args=(source["id"],), daemon=True).start()
        return {k: v for k, v in source.items() if k != "key_env"}

    def saas_check(self, source_id: int) -> Event:
        """Collect one source now (and check its company's alerts)."""
        saas = self.saas()
        source = saas.source(source_id)
        now = datetime.now().astimezone()
        found = saas.check(source, now)
        saas.alerts_check(source["company_id"], now, self.proactive.add_initiative)
        self.publish({"type": "company"})
        return {"metrics": found, "error": saas.source(source_id)["last_error"]}

    def saas_report_routine(self, company_id: int) -> str:
        """The weekly report, as a Monday 9 o'clock routine."""
        found = Companies(self.db).get(company_id)
        return self.act(
            "create_routine",
            {
                "name": f"Rapport hebdo {found['name']}"[:60],
                "schedule": "chaque lundi à 9h",
                "kind": "question",
                "prompt": (
                    f"Fais le rapport hebdomadaire de l'entreprise « {found['name']} » : lis "
                    "saas_report et company_board, commente les tendances en chef d'entreprise "
                    "(chiffres à l'appui), signale les risques et propose trois actions concrètes."
                ),
            },
        )

    # ---- companies: org chart and task board --------------------------------------------------

    def act(self, tool: str, args: dict[str, Any]) -> str:
        """A click in the interface, through the gate and the audit like Spectre's own calls."""
        result = tools.execute(self.gate, self.ctx, tool, args)
        if result.startswith(("ÉCHEC", "REFUSÉ")):
            raise ValueError(result.split(" : ", 1)[-1])
        self.publish({"type": "company"})
        return result

    def companies(self) -> list[Event]:
        return Companies(self.db).all()

    def company(self, company_id: int) -> Event:
        """A company with its posts, its tasks and who can hold a post."""
        companies = Companies(self.db)
        found = companies.get(company_id)
        posts = companies.posts(found["id"])
        agents = [{"key": key, "name": AGENT_NAMES[key]} for key in AGENT_ORDER]
        agents += [
            {"key": f"agent:{a['id']}", "name": a["name"]} for a in CustomAgents(self.db).list()
        ]
        missions = {
            m["id"]: m["status"]
            for m in self.db.all("SELECT id, status FROM missions ORDER BY id DESC LIMIT 200")
        }
        return {
            "company": found,
            "departments": [
                {
                    "key": key,
                    "label": label,
                    "agent": posts[key],
                    "agent_label": companies.agent_label(posts[key]),
                }
                for key, (label, _) in DEPARTMENTS.items()
            ],
            "tasks": [
                t | {"mission_status": missions.get(t["mission_id"] or 0, "")}
                for t in companies.tasks(found["id"])
            ],
            "ready": [t["id"] for t in companies.ready(found["id"])],
            "waiting": companies.waiting_tasks(found["id"]),
            "agents": agents,
            "parallel": self.missions.parallel,
            "active": self.missions.active(),
        }

    def task_card(self, task_id: int) -> Event:
        return Companies(self.db).card(task_id)

    def task_file(self, task_id: int, path: str) -> Event:
        task = Companies(self.db).task(task_id)
        known = codeview.files(self.db, mission=task["mission_id"]) if task["mission_id"] else []
        return codeview.read(path, known)

    # ---- the live code viewer (« View » on a team card) ------------------------------------

    def code_live(self, key: str, since: int = 0) -> Event:
        return codeview.live(self.db, self._agent_key(key), since)

    def code_file(self, key: str, path: str) -> Event:
        return codeview.read(path, codeview.files(self.db, agent=self._agent_key(key)))

    def _agent_key(self, key: str) -> str:
        if key in AGENT_NAMES or key.startswith("agent:"):
            return key
        raise KeyError(key)

    def initiatives(self, status: str = "pending") -> list[Event]:
        return self.db.all(
            "SELECT * FROM initiatives WHERE status = ? ORDER BY id DESC LIMIT 50", (status,)
        )

    def resolve_initiative(self, initiative_id: int, status: str) -> None:
        if status not in ("done", "dismissed"):
            raise ValueError("statut attendu : done ou dismissed")
        if not self.db.one("SELECT 1 FROM initiatives WHERE id = ?", (initiative_id,)):
            raise KeyError(initiative_id)
        self.db.execute("UPDATE initiatives SET status = ? WHERE id = ?", (status, initiative_id))

    def facts(self, query: str = "", category: str | None = None) -> list[Event]:
        if query.strip():
            return self.memory.recall(query, limit=100)
        return self.memory.list(category=category or None)

    def forget(self, fact_id: int) -> Event:
        fact = self.memory.forget(fact_id)
        self.memory.mirror(self.root / "memoire")
        return fact

    def correct(self, fact_id: int, value: str) -> Event:
        fact = self.memory.correct(fact_id, value)
        self.memory.mirror(self.root / "memoire")
        return fact

    def audit(self, limit: int = 100) -> list[Event]:
        return self.db.all("SELECT * FROM audit ORDER BY id DESC LIMIT ?", (limit,))

    def status(self) -> Event:
        return {
            "name": self.config.name,
            "voice": self.voice_state,
            "voice_available": self.voice is not None,
            "phone_wake": self.voice is not None and self.phone_wake is not None,
            "brain_model": self.config.brain_model,
            "brain_label": model_label(self.config.brain_model),
            "pending_approvals": len(self.approvals()),
            "pending_initiatives": len(self.initiatives()),
            "facts": len(self.memory.list()),
            "missions_running": len(
                self.db.all("SELECT id FROM missions WHERE status IN ('queued', 'running')")
            ),
            "camera": self.camera is not None,
            "camera_working": bool(getattr(self.camera, "working", self.camera is not None)),
            "present": self.presence.present(),
            "power": self.power(),
        }

    def agents(self) -> Event:
        """Every agent by name: Spectre and its sub-agents, then the writing pipeline."""
        cfg = self.config
        labels = {"chatgpt": "Codex", "mistral": "Vibe", "cursor": "Cursor"}
        labels |= {"antigravity": "Antigravity"}

        def engine_of(key: str) -> str:
            if key in HOSTED_AGENTS:
                return engines.resolve(cfg, key)
            if key not in labels:
                return f"{model_label(key)} · Claude Code"
            moved = cfg.agent_engines.get(key, "")
            if moved:
                return f"{moved} (au lieu de {labels[key]})"
            model = str(getattr(cfg, team.MODEL_SETTING[key]))
            return f"{labels[key]}{f' ({model})' if model else ''}"

        assistant = [
            {
                "key": key,
                "name": AGENT_NAMES[key],
                "engine": engine_of(key),
                "role": AGENT_ROLES[key],
                "available": team.available(cfg, key),
                "default": key == cfg.mission_model,
            }
            for key in AGENT_ORDER
        ]
        redaction = [
            {"key": spec.name, "name": spec.name.capitalize(), "engine": model_label(spec.model)}
            for spec in DEFAULT_SPECS.values()
        ]
        created = [
            {
                "key": f"agent:{a['id']}",
                "id": a["id"],
                "name": a["name"],
                "engine": self._engine_label(a["engine"], assistant),
                "role": a["role"],
                "instructions": a["instructions"],
            }
            for a in CustomAgents(self.db).list()
        ]
        return {"assistant": assistant, "created": created, "redaction": redaction}

    def _engine_label(self, engine: str, assistant: list[Event]) -> str:
        provider, model = split_ref(engine)
        if not provider:
            return next((x["engine"] for x in assistant if x["key"] == engine), engine)
        found = self.providers.all().get(provider)
        return f"{model} · {found.label if found else provider}"

    def create_agent(self, data: dict[str, Any]) -> str:
        """Create an agent from the interface, through the gate like Spectre would."""
        args = {k: str(data.get(k, "")) for k in ("name", "engine", "role", "instructions")}
        result = tools.execute(self.gate, self.ctx, "create_agent", args)
        if result.startswith("ÉCHEC"):
            raise ValueError(result.removeprefix("ÉCHEC : "))
        return result

    def delete_agent(self, agent_id: int) -> Event:
        """The user removes a created agent (their own click: no approval needed)."""
        agent = CustomAgents(self.db).delete(f"agent:{agent_id}")
        self.gate.record(
            "delete_agent", {"id": agent_id}, Level.DESTRUCTIVE, "agent", "user", agent["name"]
        )
        return agent

    def update_config(self, changes: dict[str, Any]) -> Event:
        changes = dict(changes)
        probe = AssistantConfig()
        parallel = changes.get("mission_parallel")
        if parallel is not None and (not isinstance(parallel, int) or not 1 <= parallel <= 4):
            raise ValueError("missions en parallèle : de 1 à 4")
        for key, value in changes.items():  # engines are checked like `set_model` would
            if key in ROLES and isinstance(value, str):
                engines.assign(probe, self.providers, key, value)
                changes[key] = getattr(probe, key)
            elif key == "fallback_models" and isinstance(value, list):
                engines.set_fallbacks(probe, self.providers, [str(v) for v in value])
                changes[key] = probe.fallback_models
        self.config.update(changes)
        self.config.save(self.root)
        self._config_mtime = self._config_stamp()
        self._apply_config()
        return self.config.__dict__.copy()

    # ---- engines (LLM providers) -------------------------------------------------------------

    def models(self) -> Event:
        """Each role's engine, the fallback chain and the providers (never their keys)."""
        return {
            "roles": engines.roles(self.config),
            "fallbacks": list(self.config.fallback_models),
            "cli": ["opus", "sonnet", "haiku", "chatgpt", "mistral"],
            "providers": self.providers.describe(),
        }

    def provider_models(self, provider: str) -> Event:
        online, models = self.providers.listing(provider)
        return {"provider": provider, "models": models, "online": online}

    def set_engine(self, data: dict[str, Any]) -> Event:
        """Switch a role's engine, or replace the fallback chain, from the interface."""
        if "fallbacks" in data:
            raw = data["fallbacks"]
            items = raw if isinstance(raw, list) else str(raw).replace(";", ",").split(",")
            self.update_config({"fallback_models": [str(i) for i in items]})
        else:
            role = resolve_role(str(data.get("role", "")))
            if not role:
                raise ValueError("rôle inconnu")
            self.update_config({role: str(data.get("engine", "")).strip()})
        return self.models()

    def model_command(self, text: str) -> str:
        """Hermes-style `/model`: show the engines, or switch one, without asking the brain.
        `/model` · `/model <engine>` (the brain) · `/model <role> <engine>` ·
        `/model secours <engine>, <engine>` (empty = none)."""
        args = text.split()[1:]
        try:
            if not args:
                return engines.summary(self.config, self.providers)
            if args[0].lower() in ("secours", "fallback", "fallbacks"):
                self.set_engine({"fallbacks": " ".join(args[1:])})
                return "Moteurs de secours : " + (", ".join(self.config.fallback_models) or "aucun")
            if len(args) == 1:
                role, engine = "brain_model", args[0]
            else:
                role, engine = resolve_role(args[0]), " ".join(args[1:])
                if not role:
                    raise ProviderError(
                        f"rôle inconnu « {args[0]} » : cerveau, mission, verificateur ou "
                        "planificateur"
                    )
            self.set_engine({"role": role, "engine": engine})
        except (ProviderError, ValueError) as exc:
            return f"Impossible : {exc}"
        value = getattr(self.config, role) or "le cerveau"
        return f"C'est fait : {ROLES[role].split(' :')[0]} sur {value}."

    # ---- voice -----------------------------------------------------------------------------

    def attach_voice(self, voice: Any) -> None:
        self.voice = voice

    def push_to_talk(self) -> None:
        if self.voice is None:
            raise ValueError("la voix n'est pas active (lance avec --voice)")
        self.voice.trigger()

    def voice_reply(self, text: str) -> str:
        """Words said to the PC: the voice and the camera work on the same instant, so the
        brain hears them with who is in front of the screen right now."""
        seen = self.presence.snapshot() if self.camera is not None else None
        return self.chat(text, channel="voice", note=speaker_note(seen))

    def remote_turn(self, pcm: bytes) -> Event:
        """Has the speaker on the phone finished (Smart Turn, from the audio so far)? The phone
        asks at each pause; `done` is None when the model is not loaded (it then waits for
        a plain 1.8 s pause)."""
        turn = getattr(self.voice, "turn", None) if self.voice is not None else None
        if turn is None or len(pcm) < SAMPLE_RATE // 2:  # under a quarter of a second
            return {"done": None}
        try:
            return {"done": bool(turn.done(pcm))}
        except Exception:  # noqa: BLE001 - the phone falls back to the plain pause
            return {"done": None}

    def remote_voice(self, pcm: bytes, before: str = "", *, final: bool = False) -> Event:
        """A turn spoken into another device (the phone, 16 kHz mono int16): Spectre transcribes
        it with its own speech recognition, answers, and returns its voice as a WAV to play
        there; nothing is played on the PC.

        A sentence that stops mid-way ("je voudrais que tu…") is not answered: the reply says
        `more`, the device keeps listening and sends the rest with `before` = what was heard;
        `final` answers `before` as is when nothing more was said (as the PC voice does)."""
        if self.voice is None:
            raise ValueError("la voix n'est pas active (lance Spectre avec la voix)")
        self._phone_turns += 1  # the PC keeps quiet until the phone has answered
        self._last_device = ("phone", time.monotonic())
        try:
            heard = ""
            if len(pcm) >= SAMPLE_RATE:  # under half a second: nothing was said
                heard = str(self.voice.stt.transcribe(pcm)).strip()
            text = f"{before.strip()} {heard}".strip()
            if not text:
                return {"heard": "", "reply": "", "audio": ""}
            if heard and not final and looks_unfinished(text):
                return {"heard": text, "reply": "", "audio": "", "more": True}
            # every page shows what was heard, as when the PC hears it
            self.publish({"type": "state", "state": "heard", "detail": text, "device": "phone"})
            # as on the PC: the brain hears the words with who the phone's camera sees right now
            note = speaker_note(self.presence.snapshot("phone", fresh_s=6.0), phone=True)
            reply = self.chat(text, channel="voice", note=note)
            return {"heard": text, "reply": reply, "audio": self.render_speech(reply)}
        finally:
            self._phone_turns -= 1

    # ---- the team and its video call -------------------------------------------------------

    def team(self) -> Event:
        mine, alive = team.portraits(self.root), team.clips(self.root)
        agents = team.members(self.db, self.config)
        for agent in agents:
            agent["portrait"] = agent["key"].replace(":", "-") in mine
            agent["clips"] = (
                alive.get(agent["key"].replace(":", "-"), []) if agent["portrait"] else []
            )
        return {"agents": agents, "voices": team.VOICES}

    def generate_portrait(self, key: str) -> Event:
        """Launch a realistic portrait of an agent (ComfyUI); saved when it is ready."""
        from spectre.assistant import media

        studio = media.Studio(self.db, self.config, self.root)
        job = studio.submit(
            f"portrait:{key}", media.portrait_prompt(key), width=512, height=640, agent="chatgpt"
        )
        return {"minutes": job["minutes"]}

    def team_portrait(self, key: str, data: bytes | None) -> Event:
        """Set (bytes) or remove (None) the user's own picture of an agent."""
        if data is None:
            team.delete_portrait(self.root, key)
        else:
            team.save_portrait(self.root, key, data)
        return {"ok": True}

    def team_change(self, key: str, data: dict[str, Any]) -> Event:
        """Change an agent's engine, its model in its own tool, or its voice on the call."""
        changes = team.change(self.db, self.config, self.providers, key, data)
        if changes:
            self.update_config(changes)
        return {"agents": team.members(self.db, self.config)}

    def team_models(self, key: str) -> Event:
        from spectre.assistant import cli_agents

        return {"key": key, "models": cli_agents.models(key, self.config)}

    def team_details(self, key: str) -> Event:
        return team.details(self.db, self.config, key, self.root)

    def call_state(self, since: int, since_event: int) -> Event:
        state = call.snapshot(self.db, since, since_event)
        mine, alive = team.portraits(self.root), team.clips(self.root)
        for agent in state["agents"]:  # the portrait the user chose: drawn look or picture
            look = self.config.agent_looks.get(agent["key"], {})
            agent["look"] = look
            agent["gender"] = look.get("g", agent["gender"])
            agent["portrait"] = agent["key"].replace(":", "-") in mine
            agent["clips"] = (
                alive.get(agent["key"].replace(":", "-"), []) if agent["portrait"] else []
            )
        return state

    def call_standup(self) -> Event:
        return {"lines": call.standup(self.db)}

    def call_recap(self, mission: int | None, hours: float) -> Event:
        return {"markdown": call.recap(self.db, mission=mission, hours=hours)}

    def call_tree(self) -> Event:
        return call.tree(self.db)

    def call_board(self) -> Event:
        roots = sessions.Roots.default(self.root)
        return {"missions": call.board(self.db), "sessions": sessions.scan(roots)}

    def call_replay(self, mission: int) -> Event:
        return call.replay(self.db, mission)

    def call_session(self, tool: str, sid: str) -> Event:
        found = sessions.timeline(sessions.Roots.default(self.root), tool, sid)
        if found is None:
            raise KeyError(sid)
        return found

    def speak_as(self, key: str, text: str) -> str:
        """An agent's own voice saying `text` (base64 WAV), clear and without effect; "" when
        the local voices are not installed (the page then uses the browser's voices)."""
        text = text.strip()[:600]
        if not text:
            return ""
        gender = next((m["gender"] for m in call.members(self.db) if m["key"] == key), "m")
        gender = str(self.config.agent_looks.get(key, {}).get("g", gender))
        voice, pace = team.voice_of(self.config, key, gender)
        model, speaker, _label, _gender = team.VOICES[voice]
        if not (self.root / "models" / "piper" / f"{model}.onnx").is_file():
            return ""  # never a download during a call: the browser speaks instead
        cache = self.__dict__.setdefault("_call_voices", {})
        try:
            if (voice, pace) not in cache:
                from spectre.assistant.voice.engines import PiperTTS

                cache[(voice, pace)] = PiperTTS(self.root / "models", model, speaker, "aucun", pace)
            rendered = cache[(voice, pace)].render(text)
        except Exception:  # noqa: BLE001 - no Piper here: the browser speaks instead
            return ""
        return base64.b64encode(to_wav(*rendered)).decode("ascii") if rendered else ""

    def render_speech(self, text: str) -> str:
        """Spectre's voice saying `text`, as a base64 WAV for another device (the phone) to
        play: typed replies and initiatives; "" when nothing can be rendered."""
        if self.voice is None:
            raise ValueError("la voix n'est pas active (lance Spectre avec la voix)")
        render = getattr(self.voice.tts, "render", None)  # the Windows fallback voice cannot
        try:
            rendered = render(text) if text.strip() and render else None
        except Exception as err:  # noqa: BLE001 - the answer is still shown, only unspoken
            print(f"Voix : rendu impossible ({err!r}).", file=sys.stderr, flush=True)
            rendered = None
        return base64.b64encode(to_wav(*rendered)).decode("ascii") if rendered else ""

    # ---- vision (opt-in) -------------------------------------------------------------------

    def attach_camera(self, camera: Any) -> None:
        self.camera = camera

    def on_faces(
        self, faces: list[dict[str, Any]], confirm: bool = False, source: str = "pc"
    ) -> None:
        """One camera look: identify live, enrolled people; flag photos and screens. `confirm`
        (the PC camera, several looks a second): a newcomer is here once two looks agree.
        `source` keeps what the PC and the phone see apart: each has its own view."""
        liveness = self.liveness if source == "pc" else self.phone_liveness
        # a photo is judged over several looks of the PC camera (one blurred picture used to
        # turn the owner into a "photo"); a single picture from the phone is judged alone
        names = [
            liveness.judge(
                self.faces.identify(face["feature"])[0],
                bool(face.get("live", True)),
                bool(face.get("sharp", True)),
                need=SPOOF_LOOKS if confirm else 1,
            )
            for face in faces
        ]
        present = self.presence.sighting(names, confirm=confirm, source=source)
        spoofs = names.count(SPOOF)
        if spoofs and time.monotonic() - self._spoof_logged_at > 60:
            self._spoof_logged_at = time.monotonic()
            self.db.log_event("spoof", "camera", "photo ou écran présenté à la caméra")
        event = {
            "type": "presence",
            "people": present,
            "unknown": names.count(UNKNOWN),
            "spoof": spoofs,
        }
        # several looks a second: the page is told at once of a change, else every 2 s
        last, at = self._presence_sent
        if event != last or time.monotonic() - at >= 2.0:
            self._presence_sent = (event, time.monotonic())
            self.publish(event)

    def remote_frame(self, jpeg: bytes) -> Event:
        """A picture from another device's camera (the phone), analysed like the PC camera's:
        enrolled, live people become present; nothing is stored."""
        if self.camera is None:
            raise ValueError(
                "la reconnaissance des visages n'est pas active (active-la dans les réglages "
                "puis relance Spectre)"
            )
        if not jpeg:
            raise ValueError("image vide")
        faces = self.camera.engine.embeddings_jpeg(jpeg)
        self.on_faces(faces, source="phone")
        return {"faces": len(faces), "present": self.presence.present()}

    def _on_arrival(self, name: str, away_s: float) -> None:
        self.db.log_event("presence", "camera", f"{name} est là")
        # writing the line takes a few seconds: not on the camera's thread
        threading.Thread(target=self.welcome, args=(name, away_s), daemon=True).start()

    def welcome(self, name: str, away_s: float) -> str:
        """Greet once a day as suits the hour; afterwards (a return, a restart) start the
        conversation instead, never with the same words. Then listen, so they can answer."""
        situation = (
            f"{name} revient devant toi après {int(away_s // 60)} minutes d'absence"
            if away_s
            else f"tu viens de voir {name} arriver devant toi (ou tu viens d'être rallumé)"
        )
        now = datetime.now().astimezone()
        text = greetings.compose(self.cli, self.db, now, name, situation)
        self.db.set_kv("befriend_opener", f"{time.time()}|{text}")  # the brain will know it
        where = self.speaks_on()  # said once, on the device the user is using
        free = self.voice is not None and self.voice_state == "sleeping" and not self.phone_holds()
        self.publish(
            {
                "type": "arrival",
                "name": name,
                "text": text,
                "speak": self.voice is not None and where == "phone",
                "on": where,
            }
        )
        if free and where == "pc":
            self.voice.say(text)
            self.voice.trigger()
        return text

    def enroll_face(self, name: str, samples: int = 6, attempts: int = 30) -> int:
        """Look through the camera until `samples` single-face shots are taken, then store them."""
        if self.camera is None:
            raise ValueError("la caméra n'est pas active (lance avec --camera)")
        shots: list[list[float]] = []
        for _ in range(attempts):
            try:
                faces = self.camera.grab()
            except RuntimeError as err:  # taken by another program, unplugged
                raise ValueError(str(err)) from err
            # never enroll a photo, nor a blurred picture (it would be a poor sample)
            if len(faces) == 1 and faces[0].get("live", True) and faces[0].get("sharp", True):
                shots.append(faces[0]["feature"])
                if len(shots) >= samples:
                    break
        if len(shots) < max(2, samples // 2):
            raise ValueError(
                "je n'ai pas réussi à bien voir ton visage (seul, de face, bien éclairé, "
                "et pas une photo)"
            )
        count = self.faces.enroll(name, shots)
        self.db.log_event("face_enrolled", "user", f"visage de {name} enregistré ({count} prises)")
        return count

    def forget_face(self, name: str) -> int:
        count = self.faces.forget(name)
        self.presence.last_seen.pop(name, None)
        self.liveness.trusted.pop(name, None)
        self.phone_liveness.trusted.pop(name, None)
        self.db.log_event("human_correction", "user", f"visage de {name} oublié")
        return count
