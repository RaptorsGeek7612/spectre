// Spectre assistant UI. Plain ES module: live events over SSE, everything else over JSON.

import { Orb } from "./orb.js";
import { closeCall, openCall } from "./call.js";
import { loadTeam } from "./team.js";
import { createAvatar } from "./avatars.js";
import { openLookEditor } from "./looks.js";
import { codeBlock, viewTask, vscodeLink } from "./codeview.js";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue;
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}
async function api(method, path, body) {
  const opts = { method, credentials: "same-origin", headers: {} };
  if (method !== "GET") opts.headers["X-Spectre"] = "1";
  if (body !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
  const res = await fetch(`/api/assistant/${path}`, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
function toast(msg, kind = "ok", ms = 4200) {
  const n = h("div", { class: "toast", "data-kind": kind, role: kind === "error" ? "alert" : "status" }, msg);
  $("#toasts").append(n); setTimeout(() => n.remove(), ms);
}
const time = (iso) => { try { return new Date(iso).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }); } catch { return ""; } };
const date = (iso) => { try { return new Date(iso).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" }); } catch { return iso; } };

const STATES = {
  off: ["Voix coupée", "Écris ci-dessous, ou relance Spectre avec la voix activée pour lui parler."],
  sleeping: ["En veille", ""],
  listening: ["J'écoute…", ""],
  thinking: ["Je réfléchis…", ""],
  speaking: ["Je parle", ""],
};
let voiceAvailable = false;
// The phone listening for « Spectre » (see wakeStart): its microphone, while the page is open.
const wake = { ok: false, stream: null, node: null, source: null, sending: false, queue: [], pre: [], last: 0, startedAt: 0, inflight: false, denied: false };
// Opened from another device (the phone, through Tailscale): the microphone button records on
// this device instead of making the PC listen, and Spectre's answer is played here.
const REMOTE = !["127.0.0.1", "localhost", "::1", "[::1]"].includes(location.hostname);
const SLEEP_HINT = REMOTE ? "Touche le micro pour me parler." : "Dis « Spectre » pour me parler.";

const orb = new Orb($("#orb"));
const fadeTimers = {};
// A caption fades, then takes no room at all, so the dock and the say field go back down. A long
// answer (a mission report) stays longer, scrolls in place, never fades while it is touched, and
// « Lire en entier » opens it in the history.
function caption(id, text, ms) {
  const el = $(id);
  clearTimeout(fadeTimers[id]);
  el.classList.remove("fading", "gone");
  el.textContent = text;
  el.scrollTop = 0;
  const long = text.length > 280;
  el.classList.toggle("long", long);
  if (id === "#said") $("#read-all").hidden = !long;
  if (!ms) return;
  const wait = long ? Math.min(120000, Math.max(ms, text.length * 50)) : ms;
  const fade = () => {
    if (el.matches(":hover, :focus-within") || el.dataset.touched) { fadeTimers[id] = setTimeout(fade, 3000); return; }
    el.classList.add("fading");
    fadeTimers[id] = setTimeout(() => { el.classList.add("gone"); if (id === "#said") $("#read-all").hidden = true; }, 700);
  };
  fadeTimers[id] = setTimeout(fade, wait);
}
for (const id of ["#said", "#heard"]) {
  const el = $(id);
  el.addEventListener("touchstart", () => { el.dataset.touched = "1"; }, { passive: true });
  el.addEventListener("touchend", () => { setTimeout(() => { delete el.dataset.touched; }, 4000); }, { passive: true });
}
function setLevel(v) {
  orb.setLevel(v);
  $("#signal-fill").style.transform = `scaleX(${v.toFixed(3)})`;
  $("#signal-value").textContent = `${(v * 100).toFixed(1).replace(".", ",")} %`;
}

function setState(state, detail = "") {
  if (state === "heard") { $("#presence-detail").textContent = `« ${detail} »`; caption("#heard", detail, 9000); return; }
  document.body.dataset.voice = state;
  orb.setState(state);
  const [label, base] = STATES[state] || [state, ""];
  const hint = state === "sleeping" ? SLEEP_HINT : base;
  $("#presence-state").textContent = label;
  $("#orb-state").textContent = state === "sleeping" && voiceAvailable ? (REMOTE && !wake.stream ? "En veille — touche le micro" : "En veille — dis « Spectre »") : label;
  if (state === "listening") caption("#heard", "", 0);
  if (state !== "listening" && state !== "speaking") setLevel(0);
  $("#presence-detail").textContent = state === "speaking" ? detail : (detail || (state === "sleeping" && !voiceAvailable ? STATES.off[1] : hint));
  document.title = state === "thinking" ? "● Spectre réfléchit" : "Spectre · Assistant";
}

/* ---- transcript ---- */
function addLine(role, text, error = false) {
  const list = $("#transcript");
  $(".empty-note", list)?.remove();
  list.append(h("li", { "data-role": role, "data-error": error ? "true" : null },
    h("span", { class: "who" }, role === "spectre" ? "Spectre" : "Toi"),
    h("span", { class: "what" }, text)));
  list.lastElementChild.scrollIntoView({ block: "nearest", behavior: "smooth" });
}
async function loadHistory() {
  const rows = await api("GET", "history");
  const list = $("#transcript");
  list.replaceChildren();
  if (!rows.length) list.append(h("li", { class: "empty-note" }, "Aucune conversation pour l'instant. Essaie : « Quelle heure est-il ? », « Retiens que je fais du vélo le dimanche », « Ouvre YouTube sur l'écran 2 »."));
  rows.forEach((r) => addLine(r.role, r.text));
}

/* ---- approvals ---- */
const LEVELS = ["lecture", "ouverture", "écriture", "destructif", "extérieur", "critique"];
function approvalCard(a) {
  let args = {};
  try { args = JSON.parse(a.args); } catch { /* raw */ }
  return h("article", { class: "card", "data-level": String(a.level) },
    h("h3", {}, a.tool.replaceAll("_", " ")),
    h("span", { class: "meta" }, `#${a.id} · ${LEVELS[a.level] || a.level} · ${a.category} · ${time(a.ts)}`),
    h("p", {}, a.reason),
    h("pre", {}, JSON.stringify(args, null, 2)),
    h("div", { class: "row" },
      h("button", { class: "btn btn-primary", type: "button", onclick: () => decide(a.id, true) }, h("span", {}, "Valider")),
      h("button", { class: "btn btn-danger", type: "button", onclick: () => decide(a.id, false) }, h("span", {}, "Refuser"))));
}
async function decide(id, ok) {
  try {
    const r = await api("POST", `approvals/${id}/${ok ? "approve" : "deny"}`, {});
    toast(ok ? `Fait : ${r.result}` : `Action #${id} refusée.`, ok ? "ok" : "warn");
  } catch (e) { toast(e.message, "error"); }
  loadApprovals(); loadStatus();
}
async function loadApprovals() {
  const rows = await api("GET", "approvals");
  const fill = (el) => el.replaceChildren(...(rows.length ? rows.map(approvalCard) : [h("p", { class: "empty-cards" }, "Rien à valider.")]));
  fill($("#approvals")); fill($("#approvals-full"));
  $("#count-approvals").textContent = rows.length || "";
}

/* ---- missions ---- */
const MSTATUS = { queued: "en file", running: "en cours", done: "terminée", failed: "échouée", cancelled: "arrêtée" };
async function loadMissions() {
  const rows = await api("GET", "missions");
  $("#count-missions").textContent = rows.filter((m) => m.status === "running" || m.status === "queued").length || "";
  $("#missions").replaceChildren(...(rows.length ? rows.map((m) => {
    let steps = []; try { steps = JSON.parse(m.steps); } catch { /* none */ }
    return h("article", { class: "card", "data-status": m.status },
      h("h3", {}, m.goal),
      h("span", { class: "meta" }, `#${m.id} · ${MSTATUS[m.status] || m.status} · ${date(m.updated_at)}`),
      steps.length ? h("p", {}, steps.map((s, i) => `${s.ok ? "✓" : "✗"} ${i + 1}. ${s.step}${s.name ? ` — ${s.name}` : ""}`).join("\n")) : null,
      m.error ? h("p", {}, `Erreur : ${m.error}`) : null,
      m.report ? h("details", {}, h("summary", {}, "Rapport"), h("pre", {}, m.report)) : null,
      m.status === "running" || m.status === "queued" ? missionControls(m) : null,
      m.changes && m.status !== "running" && m.status !== "queued" ? h("div", { class: "row" },
        h("button", { class: "btn btn-ghost", type: "button", onclick: () => rollback(m) }, h("span", {}, `Annuler ses ${m.changes} changement${m.changes > 1 ? "s" : ""} de fichiers`))) : null);
  }) : [h("p", { class: "empty-cards" }, "Aucune mission. Demande-en une à Spectre ou lance-la ici.")]));
}

function missionControls(m) {
  const input = h("input", { type: "text", maxlength: "2000", placeholder: "Une consigne en cours de route, ex. « concentre-toi sur la France »", "aria-label": "Consigne pour la mission" });
  const steer = async (e) => {
    e.preventDefault();
    if (!input.value.trim()) return;
    try { await api("POST", `missions/${m.id}/steer`, { message: input.value }); toast("Consigne transmise : la mission la lira avant sa prochaine étape.", "ok"); input.value = ""; }
    catch (err) { toast(err.message, "error"); }
  };
  const stop = async () => {
    try { toast((await api("POST", `missions/${m.id}/stop`, {})).result, "ok"); }
    catch (err) { toast(err.message, "error"); }
    loadMissions();
  };
  return h("form", { class: "mi-steer", onsubmit: steer }, input,
    h("button", { class: "btn", type: "submit" }, "Orienter"),
    h("button", { class: "btn btn-ghost", type: "button", onclick: stop }, h("span", {}, "Arrêter")));
}

async function rollback(m) {
  if (!confirm(`Ramener les fichiers de la mission #${m.id} à leur état d'avant ? Les versions remplacées restent dans la corbeille de Spectre.`)) return;
  try { toast((await api("POST", `missions/${m.id}/rollback`, {})).result, "ok", 8000); }
  catch (err) { toast(err.message, "error"); }
  loadMissions();
}

/* ---- learning: proposed skills, learned skills, search over past conversations ---- */
async function loadLearning() {
  const data = await api("GET", "learning");
  $("#count-learning").textContent = data.proposals.length || "";
  const decide = (p, decision) => async () => {
    try { await api("POST", `learning/proposals/${p.id}/${decision}`, {}); toast(decision === "approve" ? `Compétence « ${p.name} » apprise.` : "Proposition écartée.", "ok"); }
    catch (err) { toast(err.message, "error"); }
    loadLearning();
  };
  $("#proposals").replaceChildren(...(data.proposals.length ? data.proposals.map((p) => h("article", { class: "card", "data-status": "running" },
    h("h3", {}, p.name),
    h("span", { class: "meta" }, `${p.previous ? "mise à jour · " : ""}${p.source || "conversation"} · ${date(p.ts)}`),
    h("p", {}, p.description),
    h("details", {}, h("summary", {}, "Le guide proposé"), h("pre", {}, p.content)),
    p.previous ? h("details", {}, h("summary", {}, "La version actuelle"), h("pre", {}, p.previous)) : null,
    h("div", { class: "row" },
      h("button", { class: "btn btn-primary", type: "button", onclick: decide(p, "approve") }, h("span", {}, "Apprendre")),
      h("button", { class: "btn btn-ghost", type: "button", onclick: decide(p, "reject") }, h("span", {}, "Écarter"))))) : [h("p", { class: "empty-cards" }, "Rien à valider.")]));
  const act = (s, action) => async () => {
    try { await api("POST", `learning/skills/${encodeURIComponent(s.name)}/${action}`, {}); }
    catch (err) { toast(err.message, "error"); }
    loadLearning();
  };
  const skillCard = (s, archived) => h("article", { class: "card", "data-status": archived ? "done" : s.state === "obsolète" ? "failed" : "running" },
    h("h3", {}, s.name),
    h("span", { class: "meta" }, `${s.state}${s.pinned ? " · épinglée" : ""} · ${s.uses} usage${s.uses > 1 ? "s" : ""}${s.last_used ? ` · dernier : ${date(s.last_used)}` : ""}`),
    h("p", {}, s.description),
    h("div", { class: "row" }, ...(archived
      ? [h("button", { class: "btn", type: "button", onclick: act(s, "restore") }, h("span", {}, "Restaurer"))]
      : [h("button", { class: "btn", type: "button", onclick: act(s, s.pinned ? "unpin" : "pin") }, h("span", {}, s.pinned ? "Désépingler" : "Épingler")),
         h("button", { class: "btn btn-ghost", type: "button", onclick: act(s, "archive") }, h("span", {}, "Archiver"))])));
  $("#skills").replaceChildren(...(data.skills.length ? data.skills.map((s) => skillCard(s, false)) : [h("p", { class: "empty-cards" }, "Aucune compétence apprise pour l'instant.")]));
  $("#skills-archived").replaceChildren(...(data.archived.length ? data.archived.map((s) => skillCard(s, true)) : [h("p", { class: "empty-cards" }, "Aucune.")]));
}
$("#search-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const q = e.target.elements.q.value.trim();
  if (!q) return;
  const rows = await api("GET", `search?q=${encodeURIComponent(q)}`);
  const who = { user: "toi", spectre: "Spectre", mission: "mission" };
  $("#search-results").replaceChildren(...(rows.length ? rows.map((r) => h("article", { class: "card" },
    h("span", { class: "meta" }, `${date(r.ts)} · ${who[r.source] || r.source}${r.kind === "mission" ? ` #${r.id}` : ""}`),
    h("p", {}, r.excerpt))) : [h("p", { class: "empty-cards" }, "Rien trouvé.")]));
});

/* ---- companies: org chart and task board ---- */
const TSTATUS = { todo: "À faire", doing: "En cours", blocked: "Bloquées", review: "À valider", done: "Faites", cancelled: "Annulées" };
let companyId = null;
try { companyId = Number(localStorage.getItem("spectre-company")) || null; } catch { /* private mode */ }
async function loadCompany() {
  const list = await api("GET", "company");
  const select = $("#company-select");
  if (list.length && !list.some((c) => c.id === companyId)) companyId = list[0].id;
  select.replaceChildren(...(list.length ? list.map((c) => h("option", { value: c.id, selected: c.id === companyId }, c.name)) : [h("option", { value: "" }, "Aucune entreprise")]));
  $("#company-body").hidden = !list.length;
  $("#company-autopilot-row").hidden = !list.length;
  if (!list.length) { $("#count-company").textContent = ""; return; }
  const data = await api("GET", `company/${companyId}`);
  $("#company-autopilot").checked = !!data.company.autopilot;
  const open = data.tasks.filter((t) => t.status === "review" || t.status === "blocked").length;
  $("#count-company").textContent = open || "";
  const options = (current) => [h("option", { value: "", selected: !current }, "Selon les réglages"),
    ...data.agents.map((a) => h("option", { value: a.key, selected: a.key === current }, a.name))];
  $("#company-posts").replaceChildren(...data.departments.map((d) => {
    const select = h("select", { "aria-label": `Agent du poste ${d.label}`, onchange: async (e) => {
      try { await api("POST", `company/${companyId}/post`, { department: d.key, agent: e.target.value }); toast(`${d.label} : ${e.target.selectedOptions[0].textContent}`, "ok"); }
      catch (err) { toast(err.message, "error"); loadCompany(); }
    } }, ...options(d.agent));
    return h("label", { class: "co-post", "data-dept": d.key }, h("span", { class: "label" }, d.label), select);
  }));
  const dept = $("#company-task-dept");
  if (!dept.options.length) dept.append(h("option", { value: "" }, "Département"), ...data.departments.map((d) => h("option", { value: d.key }, d.label)));
  $("#company-capacity").textContent = `${data.ready.length} prête${data.ready.length > 1 ? "s" : ""} · ${data.active.length}/${data.parallel} mission${data.parallel > 1 ? "s" : ""} en parallèle`;
  $("#company-start").disabled = !data.ready.length;
  const label = Object.fromEntries(data.departments.map((d) => [d.key, d.label]));
  boardData = data;
  const byId = Object.fromEntries(data.tasks.map((t) => [t.id, t]));
  // who blocks whom, both ways, shown on the cards like Claude's task boards
  blocks = {};
  for (const t of data.tasks) for (const d of t.depends_on) (blocks[d] ||= []).push(t.id);
  const owners = [...new Set(data.tasks.map((t) => t.agent).filter(Boolean))];
  if (boardOwner && !owners.includes(boardOwner)) boardOwner = "";
  const agentName = (k) => (data.agents.find((a) => a.key === k) || {}).name || k;
  $("#company-board-bar").replaceChildren(
    h("label", { class: "co-filter" }, h("span", { class: "label" }, "Agent"),
      h("select", { "aria-label": "Filtrer le tableau par agent", onchange: (e) => { boardOwner = e.target.value; loadCompany().catch(() => {}); } },
        h("option", { value: "", selected: !boardOwner }, "Tous"),
        ...owners.map((k) => h("option", { value: k, selected: k === boardOwner }, agentName(k))))),
    h("span", { class: "co-live", title: "Le tableau se met à jour tout seul" }, h("i", { "aria-hidden": "true" }), "en direct"),
    ...(data.waiting.length ? [h("span", { class: "co-badge co-badge-you" }, `● ${data.waiting.length} attend${data.waiting.length > 1 ? "ent" : ""} ton oui`)] : []));
  const columns = ["todo", "doing", "review", "blocked", "done"].map((status) => {
    const tasks = data.tasks.filter((t) => t.status === status && (!boardOwner || t.agent === boardOwner));
    return h("section", { class: "co-col", "data-status": status,
      ondragover: (e) => { if (dragged && canDrop(dragged, status)) { e.preventDefault(); e.currentTarget.classList.add("co-drop"); } },
      ondragleave: (e) => e.currentTarget.classList.remove("co-drop"),
      ondrop: (e) => { e.preventDefault(); e.currentTarget.classList.remove("co-drop"); const t = dragged; dragged = null; if (t) moveTask(t, status); } },
      h("h4", {}, h("i", { class: "co-dot", "aria-hidden": "true" }), h("span", {}, TSTATUS[status]), h("b", { class: "co-count" }, tasks.length)),
      ...(status === "done" ? doneList(tasks) : tasks.map((t) => taskCard(t, label, data.ready.includes(t.id), data.waiting.includes(t.id), byId))));
  });
  $("#company-board").replaceChildren(...columns);
  scheduleBoard();
  loadSaas().catch((err) => toast(err.message, "error"));
  loadDecisions().catch((err) => toast(err.message, "error"));
  delete $("#dev-config").dataset.filled;
  loadDev().catch((err) => toast(err.message, "error"));
  api("GET", `costs?company=${companyId}`).then((c) => {
    const parts = c.calls ? [`Coût de l'IA sur 30 jours : ${c.cost_usd.toFixed(2).replace(".", ",")} $ (équivalent API), ${c.calls} appels`] : [];
    if (c.calls && c.mrr) parts.push(`soit ${String(c.cost_per_mrr).replace(".", ",")} % du MRR`);
    if (c.by_department && c.by_department.length) parts.push(`dont ${c.by_department.slice(0, 3).map((d) => `${d.key} ${d.cost.toFixed(2).replace(".", ",")} $`).join(", ")}`);
    $("#company-costs").textContent = parts.join(" · ");
  }).catch(() => {});
}
/* ---- SaaS dashboard: stat tiles (value, signed change over 7 days, 12-point trend) ---- */
const compact = (v) => Math.abs(v) >= 1e6 ? `${(v / 1e6).toFixed(1).replace(".", ",")} M` : Math.abs(v) >= 1e4 ? `${(v / 1e3).toFixed(1).replace(".", ",")} k` : Number.isInteger(v) ? String(v) : v.toFixed(2).replace(".", ",");
function sparkline(values, label) {
  if (values.length < 2) return null;
  const w = 120, hgt = 32, pad = 4;
  const lo = Math.min(...values), hi = Math.max(...values), span = hi - lo || 1;
  const pts = values.map((v, i) => [pad + (i * (w - 2 * pad)) / (values.length - 1), hgt - pad - ((v - lo) * (hgt - 2 * pad)) / span]);
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${w} ${hgt}`); svg.setAttribute("preserveAspectRatio", "xMinYMid meet"); svg.setAttribute("class", "sa-spark"); svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `${label} : tendance, de ${compact(values[0])} à ${compact(values[values.length - 1])}`);
  const line = document.createElementNS(ns, "polyline");
  line.setAttribute("points", pts.map((p) => p.join(",")).join(" ")); line.setAttribute("class", "sa-line");
  const dot = document.createElementNS(ns, "circle");
  const [x, y] = pts[pts.length - 1];
  dot.setAttribute("cx", x); dot.setAttribute("cy", y); dot.setAttribute("r", "3"); dot.setAttribute("class", "sa-dot");
  const tip = document.createElementNS(ns, "title");
  tip.textContent = values.map(compact).join(" → ");
  svg.append(tip, line, dot);
  return svg;
}
function statTile(t) {
  let delta = null;
  if (t.delta !== null && t.delta !== 0) {
    const better = t.good === null || t.good === undefined ? "flat" : (t.delta > 0) === t.good ? "good" : "bad";
    delta = h("span", { class: `sa-delta ${better}` }, `${t.delta > 0 ? "▲ +" : "▼ −"}${compact(Math.abs(t.delta))} sur 7 j`);
  } else if (t.delta === 0) delta = h("span", { class: "sa-delta flat" }, "= sur 7 j");
  return h("article", { class: "sa-tile", title: t.metric },
    h("span", { class: "sa-label" }, t.label),
    h("span", { class: "sa-value" }, compact(t.value)),
    delta, sparkline(t.trend, t.label));
}
async function loadSaas() {
  const data = await api("GET", `company/${companyId}/saas`);
  const chips = [];
  if ("up" in data.status) chips.push(h("span", { class: `sa-chip ${data.status.up ? "good" : "bad"}` }, data.status.up ? "✓ Site en ligne" : "✗ Site hors ligne"));
  if ("ci_ok" in data.status) chips.push(h("span", { class: `sa-chip ${data.status.ci_ok ? "good" : "bad"}` }, data.status.ci_ok ? "✓ CI au vert" : "✗ CI en échec"));
  const broken = data.sources.filter((s) => s.last_error);
  if (broken.length) chips.push(h("span", { class: "sa-chip bad" }, `! ${broken.length} source${broken.length > 1 ? "s" : ""} en erreur`));
  $("#saas-status").replaceChildren(...chips);
  $("#saas-tiles").replaceChildren(...(data.tiles.length ? data.tiles.map(statTile) : [h("p", { class: "empty-cards" }, data.sources.length ? "Les premiers chiffres arrivent : la collecte est en cours." : "Aucun chiffre encore. Ouvre « Sources, alertes et rapport » pour brancher Stripe, Supabase ou ton site.")]));
  if (!data.sources.length) $("#saas-setup").open = true;
  const KIND = { uptime: "site", stripe: "Stripe", supabase: "Supabase", github: "GitHub", http_json: "API JSON", btc_wallet: "adresse BTC", eth_wallet: "adresse ETH", crypto_price: "cours crypto", manual: "saisie" };
  $("#saas-sources").replaceChildren(...data.sources.map((s) => h("article", { class: "card", "data-status": s.last_error ? "failed" : "done" },
    h("h3", {}, s.name),
    h("span", { class: "meta" }, `${KIND[s.kind] || s.kind}${s.config.url ? ` · ${s.config.url}` : ""}${s.config.repo ? ` · ${s.config.repo}` : ""}${s.config.table ? ` · table ${s.config.table}` : ""} · ${s.last_check ? `relevé ${date(s.last_check)}` : "pas encore relevé"}${s.has_key ? " · clé enregistrée" : ""}`),
    s.last_error ? h("p", {}, `Erreur : ${s.last_error}`) : null,
    h("div", { class: "row" },
      h("button", { class: "btn", type: "button", onclick: async () => { try { const r = await api("POST", `saas/sources/${s.id}/check`, {}); toast(r.error ? `Erreur : ${r.error}` : `Relevé : ${Object.keys(r.metrics).length} chiffre(s).`, r.error ? "error" : "ok"); } catch (err) { toast(err.message, "error"); } loadSaas(); } }, h("span", {}, "Relever maintenant")),
      h("button", { class: "btn btn-ghost", type: "button", onclick: async () => { await api("POST", `saas/sources/${s.id}/delete`, {}); loadSaas(); } }, h("span", {}, "Supprimer"))))));
  $("#saas-alerts").replaceChildren(...data.alerts.map((a) => h("span", { class: `sa-rule${a.active ? " on" : ""}` },
    `${a.active ? "! " : ""}${a.label || a.metric} : ${a.metric} ${a.op} ${a.threshold}`,
    h("button", { class: "btn btn-ghost", type: "button", "aria-label": `Supprimer l'alerte ${a.label || a.metric}`, onclick: async () => { await api("POST", `saas/alerts/${a.id}/delete`, {}); loadSaas(); } }, "×"))));
}
function saasKindFields() {
  const kind = $("#saas-kind").value;
  document.querySelectorAll("#saas-source-form [data-for]").forEach((el) => { el.hidden = !el.dataset.for.split(" ").includes(kind); });
}
$("#saas-kind").addEventListener("change", saasKindFields);
saasKindFields();
$("#saas-source-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const kind = $("#saas-kind").value;
  const data = Object.fromEntries([...new FormData(e.target)].filter(([k]) => { const el = e.target.elements[k]; return !el.closest("[data-for]") || !el.closest("[data-for]").hidden; }));
  data.kind = kind;
  if (data.coins) data.coins = data.coins.split(",").map((c) => c.trim()).filter(Boolean);
  try { await api("POST", `company/${companyId}/saas/sources`, data); toast("Source ajoutée : premier relevé en cours.", "ok"); e.target.reset(); saasKindFields(); }
  catch (err) { toast(err.message, "error", 8000); }
  setTimeout(loadSaas, 2500);
});
$("#saas-alert-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  try { toast((await api("POST", `company/${companyId}/saas/alerts`, { ...data, threshold: Number(data.threshold) })).result, "ok"); e.target.reset(); }
  catch (err) { toast(err.message, "error"); }
  loadSaas();
});
$("#saas-metric-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  try { toast((await api("POST", `company/${companyId}/saas/metric`, { metric: data.metric, value: Number(data.value) })).result, "ok"); e.target.elements.value.value = ""; }
  catch (err) { toast(err.message, "error"); }
  loadSaas();
});
$("#saas-report").addEventListener("click", async () => {
  try { toast((await api("POST", `company/${companyId}/saas/report`, {})).result, "ok", 7000); }
  catch (err) { toast(err.message, "error", 7000); }
});

/* ---- board decisions and measured experiments ---- */
const DSTATUS = { deliberating: "en délibération", decided: "décidée", reviewing: "en réévaluation", reviewed: "réévaluée", failed: "échec" };
async function loadDecisions() {
  const data = await api("GET", `company/${companyId}/decisions`);
  $("#decisions").replaceChildren(...(data.decisions.length ? data.decisions.map((d) => h("article", { class: "card", "data-status": d.outcome === "ratée" ? "failed" : d.status === "reviewed" ? "done" : "running" },
    h("h3", {}, d.question),
    h("span", { class: "meta" }, `#${d.id} · ${DSTATUS[d.status] || d.status}${d.outcome ? ` · ${d.outcome}` : ""}${d.review_at && d.status === "decided" ? ` · réévaluation le ${date(d.review_at)}` : ""}`),
    d.decision ? h("p", {}, d.decision) : null,
    d.lesson ? h("p", { class: "meta" }, `${d.status === "failed" ? "Erreur" : "Leçon"} : ${d.lesson}`) : null,
    d.memo ? h("details", {}, h("summary", {}, "Note de décision"), h("pre", {}, d.memo)) : null,
    d.status === "decided" ? h("div", { class: "row" }, h("button", { class: "btn", type: "button", onclick: async () => { try { toast((await api("POST", `decisions/${d.id}/review`, {})).result, "ok"); } catch (err) { toast(err.message, "error"); } loadDecisions(); } }, h("span", {}, "Réévaluer maintenant"))) : null)) : [h("p", { class: "empty-cards" }, "Aucune décision au journal.")]));
  const metric = $("#experiment-metric");
  metric.replaceChildren(...(data.metrics.length ? data.metrics.map((m) => h("option", { value: m }, m)) : [h("option", { value: "" }, "aucun indicateur : branche une source")]));
  $("#experiments").replaceChildren(...data.experiments.map((e) => h("article", { class: "card", "data-status": e.verdict === "infirmée" ? "failed" : e.status === "done" ? "done" : "running" },
    h("span", { class: "meta" }, `Expérience #${e.id} · ${e.status === "running" ? "en cours" : e.status === "cancelled" ? "arrêtée" : e.verdict}`),
    h("p", {}, e.text),
    e.status === "running" ? h("div", { class: "row" }, h("button", { class: "btn btn-ghost", type: "button", onclick: async () => { await api("POST", `experiments/${e.id}/stop`, {}); loadDecisions(); } }, h("span", {}, "Arrêter"))) : null)));
}
$("#board-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try { toast((await api("POST", `company/${companyId}/decisions`, { question: e.target.elements.question.value })).result, "ok", 8000); e.target.reset(); }
  catch (err) { toast(err.message, "error"); }
  loadDecisions();
});
$("#experiment-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  try { toast((await api("POST", `company/${companyId}/experiments`, { ...data, min_change: Number(data.min_change), days: Number(data.days) })).result, "ok", 8000); e.target.elements.hypothesis.value = ""; }
  catch (err) { toast(err.message, "error", 8000); }
  loadDecisions();
});

/* ---- technical department: isolated branch, tests, PR you open ---- */
const DEVSTATUS = { queued: "en file", working: "en cours", ready: "prêt (tests au vert)", tests_failed: "tests en échec", no_change: "aucun changement", pr: "PR ouverte", discarded: "abandonné", failed: "échec" };
async function loadDev() {
  const data = await api("GET", `company/${companyId}/dev`);
  const form = $("#dev-config");
  if (data.config && !form.dataset.filled) {
    form.elements.path.value = data.config.repo_path; form.elements.test_command.value = data.config.test_command; form.elements.base_branch.value = data.config.base_branch;
    form.elements.sandbox.value = data.config.sandbox || "local"; form.elements.docker_image.value = data.config.docker_image || ""; form.elements.env_allow.value = data.config.env_allow || "";
    form.dataset.filled = "1";
  }
  const where = (c) => c.sandbox === "docker" ? `conteneur ${c.docker_image} sans réseau` : "sur ce PC, sans secrets";
  $("#dev-config-state").textContent = data.config ? `Dépôt : ${data.config.repo_path} · base ${data.config.base_branch} · tests : ${data.config.test_command} (${where(data.config)})` : "Aucun dépôt configuré pour cette entreprise.";
  $("#dev-form").hidden = !data.config;
  const act = (j, action, question) => async () => {
    if (question && !confirm(question)) return;
    try { toast((await api("POST", `dev/${j.id}/${action}`, {})).result, "ok", 9000); } catch (err) { toast(err.message, "error", 9000); }
    loadDev();
  };
  $("#dev-jobs").replaceChildren(...data.jobs.map((j) => h("article", { class: "card", "data-status": j.status === "ready" || j.status === "pr" ? "done" : ["tests_failed", "failed"].includes(j.status) ? "failed" : "running" },
    h("h3", {}, j.request),
    h("span", { class: "meta" }, `#${j.id} · ${DEVSTATUS[j.status] || j.status}${j.branch ? ` · ${j.branch}` : ""}`),
    j.diffstat ? h("pre", {}, j.diffstat) : null,
    j.pr_url ? h("p", {}, h("a", { href: j.pr_url, target: "_blank", rel: "noopener" }, j.pr_url)) : null,
    j.notes ? h("details", {}, h("summary", {}, "Compte rendu de l'agent"), h("pre", {}, j.notes)) : null,
    j.test_output ? h("details", {}, h("summary", {}, "Sortie des tests"), h("pre", {}, j.test_output)) : null,
    ["ready", "tests_failed"].includes(j.status) ? h("div", { class: "row" },
      h("button", { class: "btn btn-primary", type: "button", onclick: act(j, "pr", `Pousser la branche ${j.branch} et ouvrir la PR sur GitHub ?${j.tests_ok ? "" : " Attention : les tests échouent."}`) }, h("span", {}, "Ouvrir la PR")),
      h("button", { class: "btn btn-ghost", type: "button", onclick: act(j, "discard", "Abandonner ce travail (branche et copie supprimées) ?") }, h("span", {}, "Abandonner"))) : null)));
}
$("#dev-config").addEventListener("submit", async (e) => {
  e.preventDefault();
  try { await api("POST", `company/${companyId}/dev/config`, Object.fromEntries(new FormData(e.target))); toast("Dépôt enregistré.", "ok"); }
  catch (err) { toast(err.message, "error", 8000); }
  loadDev();
});
$("#dev-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try { toast((await api("POST", `company/${companyId}/dev`, { request: e.target.elements.request.value })).result, "ok", 8000); e.target.reset(); }
  catch (err) { toast(err.message, "error", 8000); }
  loadDev();
});

/* the board: drag a card to another column (like moving it by hand), live every 5 s */
let boardData = null, dragged = null, boardTimer = null, boardOwner = "", blocks = {};
// each agent keeps its colour on the board (owner badges), taken from the interface's spectrum
const AGENT_HUES = ["--l486", "--l405", "--l546", "--l615", "--l436", "--l589", "--l656"];
function agentHue(key) {
  let n = 0;
  for (const c of String(key)) n = (n * 31 + c.charCodeAt(0)) >>> 0;
  return `var(${AGENT_HUES[n % AGENT_HUES.length]})`;
}
const DROPS = { todo: ["blocked", "review", "done", "cancelled"], blocked: ["todo"], done: ["todo", "review", "blocked"] };
function canDrop(t, status) {
  if (status === t.status) return false;
  if (status === "doing") return t.status === "todo" && boardData && boardData.ready.includes(t.id);
  return (DROPS[status] || []).includes(t.status);
}
async function moveTask(t, status) {
  try {
    if (status === "doing") toast((await api("POST", `tasks/${t.id}/start`, {})).result, "ok", 7000);
    else if (t.status === "review" && status === "todo") { openTask(t, "changes"); return; }
    else await api("POST", `tasks/${t.id}`, { status });
  } catch (err) { toast(err.message, "error", 7000); }
  loadCompany();
}
function scheduleBoard() {
  clearTimeout(boardTimer);
  boardTimer = setTimeout(() => {
    const view = document.querySelector('.as-view[data-view="company"]');
    const busy = dragged || $("#task-detail").open || document.activeElement?.closest?.("#company-board");
    if (view && !view.hidden && !document.hidden && !busy) loadCompany().catch(() => {});
    else if (view && !view.hidden) scheduleBoard();
  }, 5000);
}

/* finished tasks take little room: one line each, the most recent first, the rest on demand */
const DONE_SHOWN = 5;
let doneAll = false;
function doneList(tasks) {
  if (!tasks.length) return [];
  const recent = [...tasks].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  const shown = doneAll ? recent : recent.slice(0, DONE_SHOWN);
  const rows = shown.map((t) => h("li", {}, h("button", { class: "co-done-row", type: "button", draggable: "true", title: t.title,
    ondragstart: (e) => { dragged = t; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", String(t.id)); },
    ondragend: () => { dragged = null; }, onclick: () => openTask(t) },
  h("span", { class: "co-done-check", "aria-hidden": "true" }, "✓"), h("span", { class: "co-done-title" }, t.title),
  h("span", { class: "meta" }, `#${t.id}${t.updated_at ? ` · ${new Date(t.updated_at).toLocaleDateString("fr-FR", { day: "numeric", month: "short" })}` : ""}`))));
  const more = recent.length > DONE_SHOWN ? h("button", { class: "btn btn-ghost co-done-more", type: "button",
    onclick: () => { doneAll = !doneAll; loadCompany().catch(() => {}); } },
  h("span", {}, doneAll ? "Replier" : `Voir les ${recent.length - DONE_SHOWN} plus anciennes`)) : null;
  return [h("ul", { class: "co-done" }, ...rows), more];
}

/* on a phone there is no drag and drop: the same moves from a menu on the card */
const COARSE = matchMedia("(pointer: coarse)");
function moveMenu(t) {
  const targets = ["todo", "doing", "review", "blocked", "done"].filter((s) => canDrop(t, s));
  if (!targets.length) return null;
  return h("select", { class: "co-move", "aria-label": `Déplacer la tâche #${t.id}`,
    onchange: (e) => { const to = e.target.value; e.target.value = ""; if (to) moveTask(t, to); } },
  h("option", { value: "" }, "Déplacer…"), ...targets.map((s) => h("option", { value: s }, `→ ${TSTATUS[s]}`)));
}

function taskCard(t, label, ready, waiting, byId) {
  const act = (status) => async () => {
    try { await api("POST", `tasks/${t.id}`, { status }); } catch (err) { toast(err.message, "error"); }
    loadCompany();
  };
  const start = async () => {
    try { toast((await api("POST", `tasks/${t.id}/start`, {})).result, "ok"); } catch (err) { toast(err.message, "error", 7000); }
    loadCompany();
  };
  const buttons = [];
  if (t.status === "todo" && ready) buttons.push(["Lancer", start, "btn-primary"]);
  if (t.status === "review") buttons.push(["Valider", act("done"), "btn-primary"], ["Demander des changements", () => openTask(t, "changes"), ""]);
  if (t.status === "blocked") buttons.push(["Débloquer", act("todo"), ""]);
  buttons.push(["Détails", () => openTask(t), "btn-ghost"]);
  if (t.mission_id) buttons.push(["Voir le code", () => viewTask(t, $("#task-detail")), "btn-ghost"]);
  if (t.status === "todo" || t.status === "doing" || t.status === "review" || t.status === "blocked") buttons.push(["Annuler", act("cancelled"), "btn-ghost"]);
  const meta = [`#${t.id}`, label[t.department] || "sans département", ["", "urgent", "", "plus tard"][t.priority] || ""];
  const waitsFor = t.depends_on.filter((d) => !byId[d] || byId[d].status !== "done");
  if (t.depends_on.length) meta.push(waitsFor.length && t.status === "todo" ? `attend ${waitsFor.map((d) => `#${d}`).join(", ")}` : `après ${t.depends_on.map((d) => `#${d}`).join(", ")}`);
  if (t.mission_id) meta.push(`mission #${t.mission_id}`);
  const badges = [];
  if (waiting) badges.push(h("span", { class: "co-badge co-badge-you" }, "● attend ton oui"));
  if (t.status === "todo" && ready) badges.push(h("span", { class: "co-badge" }, "prête"));
  if (t.agent) badges.push(h("span", { class: "co-badge co-badge-agent", style: `--agent: ${agentHue(t.agent)}` }, (boardData.agents.find((a) => a.key === t.agent) || {}).name || t.agent));
  if (blocks[t.id] && t.status !== "done") badges.push(h("span", { class: "co-badge co-badge-blocks" }, `bloque ${blocks[t.id].map((d) => `#${d}`).join(", ")}`));
  return h("article", { class: "card co-task", "data-status": t.status, "data-waiting": waiting ? "true" : null, "data-priority": String(t.priority), draggable: t.status !== "doing" && t.status !== "cancelled" ? "true" : "false",
    ondragstart: (e) => { dragged = t; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", String(t.id)); },
    ondragend: () => { dragged = null; },
    onclick: (e) => { if (!e.target.closest("button, select, a")) openTask(t); } },
    h("h3", {}, t.title),
    h("span", { class: "meta" }, meta.filter(Boolean).join(" · ")),
    badges.length ? h("div", { class: "co-badges" }, ...badges) : null,
    t.note ? h("p", {}, t.note) : null,
    h("div", { class: "row" }, ...buttons.map(([text, fn, cls]) => h("button", { class: `btn ${cls}`, type: "button", onclick: fn }, h("span", {}, text))),
      COARSE.matches ? moveMenu(t) : null));
}

/* the task's card in full: detail, history and comments, its mission's steps, files, review */
const EVENT = { created: "créée", status: "statut", comment: "commentaire", changes: "changements demandés", agent: "confiée à" };
async function openTask(t, focus = "") {
  const dialog = $("#task-detail");
  let card;
  try { card = await api("GET", `tasks/${t.id}`); } catch (err) { toast(err.message, "error"); return; }
  const task = card.task;
  const reload = () => { openTask(task, ""); loadCompany(); };
  const post = (path, payload, done) => async (e) => {
    e.preventDefault();
    try { toast((await api("POST", `tasks/${task.id}/${path}`, payload(e.target))).result, "ok", 6000); if (done) done(); else reload(); }
    catch (err) { toast(err.message, "error", 7000); }
  };
  const agents = boardData ? boardData.agents : [];
  const assign = h("select", { name: "agent", "aria-label": "Agent de la tâche", disabled: task.status === "doing",
    onchange: async (e) => { try { toast((await api("POST", `tasks/${task.id}/assign`, { agent: e.target.value })).result, "ok"); } catch (err) { toast(err.message, "error"); } reload(); } },
    h("option", { value: "", selected: !task.agent }, "L'agent du poste"), ...agents.map((a) => h("option", { value: a.key, selected: a.key === task.agent }, a.name)));
  const changes = ["review", "done"].includes(task.status) ? h("form", { class: "co-form", onsubmit: post("changes", (f) => ({ text: f.elements.text.value }), () => { dialog.close(); loadCompany(); }) },
    h("label", {}, h("span", { class: "label" }, "Demander des changements (la tâche repart à son agent)"),
      h("textarea", { name: "text", rows: 3, required: true, maxlength: 2000, placeholder: "Ce qu'il faut corriger ou ajouter" })),
    h("button", { class: "btn btn-primary", type: "submit" }, h("span", {}, "Renvoyer avec ces changements"))) : null;
  const m = card.mission;
  const steps = m && m.steps && m.steps.length ? h("ol", { class: "co-steps" }, ...m.steps.map((s) =>
    h("li", { "data-ok": String(s.ok) }, h("strong", {}, `${s.ok ? "✓" : "✗"} ${s.title}`), h("span", { class: "meta" }, ` — ${s.agent}${s.note ? ` · ${s.note}` : ""}`)))) : null;
  const files = card.files.length ? h("ul", { class: "co-files" }, ...card.files.map((f) => h("li", {},
    h("button", { class: "btn btn-ghost", type: "button", onclick: async () => {
      const box = dialog.querySelector(".co-file-view");
      try { const data = await api("GET", `tasks/${task.id}/file?path=${encodeURIComponent(f.path)}`); box.replaceChildren(h("p", { class: "meta" }, f.path), codeBlock(data.text, data.lang)); }
      catch (err) { toast(err.message, "error"); }
    } }, h("span", {}, f.name)),
    h("a", { class: "meta", href: vscodeLink(f.path) }, " ouvrir dans VS Code")))) : null;
  dialog.replaceChildren(h("div", { class: "tm-detail co-detail" },
    h("header", { class: "cv-top" }, h("div", {}, h("h3", { class: "tm-name" }, `#${task.id} ${task.title}`),
      h("p", { class: "tm-dept" }, `${TSTATUS[task.status] || task.status} · priorité ${["", "urgente", "normale", "plus tard"][task.priority]}${card.blocked_by.length ? ` · attend ${card.blocked_by.map((d) => `#${d}`).join(", ")}` : ""}${card.waiting ? " · ● attend ton oui (onglet Validations)" : ""}`)),
      h("button", { class: "icon-btn", type: "button", "aria-label": "Fermer", onclick: () => dialog.close() }, "✕")),
    task.detail ? h("pre", { class: "tm-prompt" }, task.detail) : null,
    h("label", { class: "co-assign" }, h("span", { class: "label" }, "Agent"), assign),
    changes,
    steps ? h("h4", {}, `Mission #${m.id} · ${m.status}`) : null, steps,
    m && m.error ? h("p", { class: "tm-warn" }, m.error) : null,
    m && m.report ? h("details", {}, h("summary", {}, "Rapport de la mission"), h("pre", { class: "tm-prompt" }, m.report)) : null,
    files ? h("h4", {}, "Fichiers produits") : null, files, h("div", { class: "co-file-view" }),
    task.mission_id ? h("button", { class: "btn", type: "button", onclick: () => viewTask(task, dialog) }, h("span", {}, "Voir le code en direct")) : null,
    h("h4", {}, "Historique et commentaires"),
    h("ol", { class: "co-events" }, ...card.events.map((ev) => h("li", { "data-kind": ev.kind },
      h("span", { class: "meta" }, `${new Date(ev.ts).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })} · ${EVENT[ev.kind] || ev.kind}${ev.actor ? ` · ${ev.actor}` : ""}`),
      ev.text ? h("p", {}, ev.text) : null))),
    h("form", { class: "inline-form", onsubmit: post("comment", (f) => ({ text: f.elements.text.value })) },
      h("input", { type: "text", name: "text", required: true, maxlength: 2000, placeholder: "Un commentaire (l'agent le lit s'il travaille dessus)", "aria-label": "Commentaire" }),
      h("button", { class: "btn", type: "submit" }, h("span", {}, "Commenter")))));
  if (!dialog.open) dialog.showModal();
  if (focus === "changes") dialog.querySelector("textarea")?.focus();
}
$("#company-select").addEventListener("change", (e) => {
  companyId = Number(e.target.value) || null;
  try { localStorage.setItem("spectre-company", String(companyId)); } catch { /* private mode */ }
  loadCompany();
});
$("#company-autopilot").addEventListener("change", async (e) => {
  try { toast((await api("POST", `company/${companyId}/autopilot`, { on: e.target.checked })).result, "ok"); }
  catch (err) { toast(err.message, "error"); }
  loadCompany();
});
$("#company-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  try {
    toast((await api("POST", "company", data)).result, "ok", 6000);
    const list = await api("GET", "company");
    companyId = list[list.length - 1].id;
    try { localStorage.setItem("spectre-company", String(companyId)); } catch { /* private mode */ }
    e.target.reset();
  } catch (err) { toast(err.message, "error"); }
  loadCompany();
});
$("#company-plan").addEventListener("submit", async (e) => {
  e.preventDefault();
  const objective = e.target.elements.objective.value.trim();
  if (!objective) return;
  try { toast((await api("POST", `company/${companyId}/plan`, { objective })).result, "ok", 7000); e.target.reset(); }
  catch (err) { toast(err.message, "error"); }
});
$("#company-task").addEventListener("submit", async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  try { await api("POST", `company/${companyId}/tasks`, { ...data, priority: Number(data.priority) }); e.target.elements.title.value = ""; }
  catch (err) { toast(err.message, "error"); }
  loadCompany();
});
$("#company-start").addEventListener("click", async () => {
  try { toast((await api("POST", `company/${companyId}/start`, {})).result, "ok", 7000); }
  catch (err) { toast(err.message, "error"); }
  loadCompany();
});

/* ---- meetings: local listening, transcript, report ---- */
const MTSTATUS = { recording: "écoute en cours", transcribing: "transcription", summarizing: "compte rendu en cours", done: "terminée", failed: "échec" };
let meetingTimer = null;
async function loadMeetings() {
  const [data, companies] = await Promise.all([api("GET", "meetings"), api("GET", "company")]);
  const select = $("#meeting-company");
  const chosen = select.value;
  select.replaceChildren(h("option", { value: "" }, "Sans entreprise"), ...companies.map((c) => h("option", { value: c.id, selected: String(c.id) === chosen }, c.name)));
  const live = data.meetings.find((m) => m.status === "recording");
  $("#meeting-toggle").textContent = data.recording ? "Arrêter et faire le compte rendu" : "Démarrer l'écoute";
  $("#meeting-toggle").classList.toggle("btn-danger", data.recording);
  $("#count-meetings").textContent = data.recording ? "●" : "";
  const liveBox = $("#meeting-live");
  liveBox.hidden = !(data.recording && live);
  if (data.recording && live) {
    liveBox.textContent = `● J'écoute « ${live.title} » depuis ${Math.max(1, Math.round((Date.now() - new Date(live.started_at)) / 60000))} min · ${live.chars || 0} caractères transcrits`;
  }
  clearTimeout(meetingTimer);
  if (data.recording) meetingTimer = setTimeout(() => { if (!document.querySelector('.as-view[data-view="meetings"]').hidden) loadMeetings(); }, 5000);
  $("#meetings").replaceChildren(...(data.meetings.length ? data.meetings.map(meetingCard) : [h("p", { class: "empty-cards" }, "Aucune réunion.")]));
}
function meetingCard(m) {
  const transcript = h("pre", {}, "…");
  const details = h("details", { ontoggle: async () => { if (details.open && transcript.textContent === "…") transcript.textContent = (await api("GET", `meetings/${m.id}`)).transcript || "(vide)"; } }, h("summary", {}, "Transcription"), transcript);
  return h("article", { class: "card", "data-status": m.status === "failed" ? "failed" : m.status === "done" ? "done" : "running" },
    h("h3", {}, m.title),
    h("span", { class: "meta" }, `#${m.id} · ${MTSTATUS[m.status] || m.status} · ${m.source} · ${Math.round((m.seconds || 0) / 60)} min · ${date(m.started_at)}${m.mission_id ? ` · mission #${m.mission_id}` : ""}`),
    m.summary ? h("p", {}, m.summary) : null,
    m.chars ? details : null,
    m.status !== "recording" ? h("div", { class: "row" }, h("button", { class: "btn btn-ghost", type: "button", onclick: async () => {
      if (!confirm("Supprimer cette réunion et sa transcription ?")) return;
      await api("POST", `meetings/${m.id}/delete`, {}); loadMeetings();
    } }, h("span", {}, "Supprimer"))) : null);
}
$("#meeting-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  const recording = $("#meeting-toggle").textContent.startsWith("Arrêter");
  try {
    if (recording) { await api("POST", "meetings/stop", {}); toast("Réunion arrêtée : le compte rendu arrive.", "ok"); }
    else { await api("POST", "meetings/start", data); toast("J'écoute. Pense à prévenir les participants.", "ok", 7000); }
  } catch (err) { toast(err.message, "error", 8000); }
  loadMeetings();
});
$("#meeting-upload").addEventListener("submit", async (e) => {
  e.preventDefault();
  const file = e.target.elements.file.files[0];
  if (!file) return;
  const params = new URLSearchParams({ title: $("#meeting-form").elements.title.value || file.name, company: $("#meeting-company").value });
  toast("Transcription en cours… (environ le dixième de la durée de l'enregistrement)", "ok", 8000);
  try {
    const res = await fetch(`/api/assistant/meetings/upload?${params}`, { method: "POST", credentials: "same-origin", headers: { "X-Spectre": "1", "Content-Type": "audio/wav" }, body: file });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    toast("Transcrit : le compte rendu arrive.", "ok");
    e.target.reset();
  } catch (err) { toast(err.message, "error", 8000); }
  loadMeetings();
});

/* ---- native notifications (Web Push) ---- */
async function pushRegistration() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return null;
  return navigator.serviceWorker.ready;
}
async function loadPush() {
  const reg = await pushRegistration();
  const state = $("#push-state");
  if (!reg) { state.textContent = "Ce navigateur ne gère pas les notifications natives (ou la page n'est pas en HTTPS)."; return; }
  const [info, sub] = await Promise.all([api("GET", "push"), reg.pushManager.getSubscription()]);
  state.textContent = `${sub ? "Activées sur cet appareil" : "Pas activées sur cet appareil"} · ${info.devices} appareil${info.devices > 1 ? "s" : ""} abonné${info.devices > 1 ? "s" : ""}.`;
  $("#push-on").hidden = !!sub; $("#push-off").hidden = !sub;
}
$("#push-on").addEventListener("click", async () => {
  try {
    const reg = await pushRegistration();
    if (!reg) throw new Error("notifications non disponibles ici");
    if ((await Notification.requestPermission()) !== "granted") throw new Error("autorisation refusée par le navigateur");
    const { key } = await api("GET", "push");
    const raw = atob(key.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - key.length % 4) % 4));
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, (c) => c.charCodeAt(0)) });
    await api("POST", "push/subscribe", { subscription: sub.toJSON(), label: navigator.userAgent.slice(0, 80) });
    toast("Notifications activées sur cet appareil.", "ok");
  } catch (err) { toast(err.message, "error", 8000); }
  loadPush();
});
$("#push-off").addEventListener("click", async () => {
  const reg = await pushRegistration();
  const sub = reg && await reg.pushManager.getSubscription();
  if (sub) { await api("POST", "push/unsubscribe", { endpoint: sub.endpoint }); await sub.unsubscribe(); }
  loadPush();
});
$("#push-test").addEventListener("click", async () => {
  try { const r = await api("POST", "push/test", {}); toast(r.sent ? `Test envoyé à ${r.sent} appareil(s).` : "Aucun appareil abonné n'a accepté le test.", r.sent ? "ok" : "error"); }
  catch (err) { toast(err.message, "error"); }
});

/* ---- automation: routines, webhooks, Telegram ---- */
const RKIND = { mission: "mission", question: "question", rappel: "rappel" };
async function loadAutomation() {
  const [routines, hooks, tg, agents] = await Promise.all([api("GET", "routines"), api("GET", "webhooks"), api("GET", "telegram"), fetchAgents()]);
  const failing = routines.filter((r) => r.failures > 0).length;
  $("#count-automation").textContent = failing || "";
  const agentSel = $("#routine-agent");
  if (agentSel.options.length < 2) agentSel.append(...[...agents.assistant.filter((a) => a.key !== "opus"), ...agents.created].map((a) => h("option", { value: a.name }, a.name)));
  $("#routines").replaceChildren(...(routines.length ? routines.map(routineCard) : [h("p", { class: "empty-cards" }, "Aucune routine. Programme-en une ici ou demande-la à Spectre.")]));
  $("#webhooks").replaceChildren(...(hooks.length ? hooks.map(webhookCard) : [h("p", { class: "empty-cards" }, "Aucun webhook.")]));
  renderTelegram(tg);
  try { renderMessengers(await api("GET", "messengers")); } catch { /* older server */ }
  loadPush().catch(() => {});
}
function routineCard(r) {
  const call = (path, body, done) => async () => {
    try { const res = await api("POST", `routines/${r.id}${path}`, body); toast(res.result || done, "ok"); }
    catch (err) { toast(err.message, "error"); }
    loadAutomation();
  };
  const next = r.enabled && r.next_run ? `prochaine : ${date(r.next_run)}` : "en pause";
  return h("article", { class: "card", "data-status": r.enabled ? (r.failures ? "failed" : "running") : "done" },
    h("h3", {}, r.name),
    h("span", { class: "meta" }, `#${r.id} · ${RKIND[r.kind] || r.kind} · ${r.when} · ${next}${r.agent ? ` · ${r.agent}` : ""}`),
    h("p", {}, r.prompt),
    r.last_status ? h("p", { class: "meta" }, `Dernière exécution : ${r.last_status}${r.failures ? ` (${r.failures} échec${r.failures > 1 ? "s" : ""} d'affilée)` : ""}`) : null,
    h("div", { class: "row" },
      h("button", { class: "btn", type: "button", onclick: call("/run", {}, "Lancée.") }, h("span", {}, "Lancer maintenant")),
      h("button", { class: "btn", type: "button", onclick: call("", { enabled: r.enabled ? "non" : "oui" }) }, h("span", {}, r.enabled ? "Mettre en pause" : "Reprendre")),
      h("button", { class: "btn btn-ghost", type: "button", onclick: call("/delete", {}) }, h("span", {}, "Supprimer"))));
}
function webhookCard(w) {
  const remove = async () => {
    try { await api("POST", `webhooks/${encodeURIComponent(w.name)}/delete`, {}); toast(`Webhook ${w.name} supprimé.`, "ok"); }
    catch (err) { toast(err.message, "error"); }
    loadAutomation();
  };
  return h("article", { class: "card" },
    h("h3", {}, w.name),
    h("span", { class: "meta" }, `${w.source} · ${w.action === "mission" ? "lance une mission" : "prévient"} · ${w.received} reçu${w.received > 1 ? "s" : ""}${w.last_at ? ` · dernier : ${date(w.last_at)}` : ""}`),
    h("p", {}, h("code", {}, w.url)),
    w.events.length ? h("p", { class: "meta" }, `Événements : ${w.events.join(", ")}`) : null,
    h("div", { class: "row" }, h("button", { class: "btn btn-ghost", type: "button", onclick: remove }, h("span", {}, "Supprimer"))));
}
function renderMessengers(list) {
  $("#messengers").replaceChildren(...list.map(messengerCard));
}
function messengerCard(m) {
  const card = h("div", { class: "card tg-card", id: `msg-${m.name}` });
  const redraw = (next) => card.replaceWith(messengerCard(next));
  const act = async (path, payload) => {
    try { redraw(await api("POST", `messengers/${m.name}/${path}`, payload || {})); }
    catch (err) { toast(err.message, "error", 7000); }
  };
  const rows = [h("h4", {}, m.label), h("p", { class: "meta" }, m.guide)];
  if (m.configured) {
    rows.push(h("p", {}, m.running ? "Actif." : "Arrêté.", m.error ? ` Erreur : ${m.error}` : ""));
    rows.push(h("p", { class: "meta" }, m.contacts.length ? `Reconnu : ${m.contacts.map((c) => c.name || c.id).join(", ")}` : "Aucune conversation jumelée."));
  } else if (m.name === "signal") {
    rows.push(h("p", { class: "meta" }, m.cli ? "signal-cli est prêt." : "signal-cli n'est pas encore installé sur ce PC."));
  }
  if (m.webhook) rows.push(h("p", { class: "tg-code" }, "Webhook : ", h("code", {}, `https://<adresse publique>${m.webhook}`), " · jeton de vérification : ", h("code", {}, m.verify_token)));
  if (m.qr) {
    const qr = h("div", { class: "tg-qr", role: "img", "aria-label": `QR code de jumelage ${m.label}` });
    qr.innerHTML = m.qr;  // SVG drawn by Spectre itself
    rows.push(qr);
  }
  if (m.link) rows.push(h("p", { class: "tg-code" }, m.name === "signal" ? "Scanne ce QR dans Signal (Appareils liés)." : h("a", { href: m.link, target: "_blank", rel: "noopener" }, "Ouvrir le lien de jumelage")));
  if (m.code) rows.push(h("p", { class: "tg-code" }, "Code à envoyer : ", h("code", {}, `Spectre ${m.code}`), " (valable 10 minutes)"));
  const buttons = [];
  if (m.configured || m.name === "signal") buttons.push(h("button", { class: "btn btn-primary", type: "button", onclick: () => act("pair") }, h("span", {}, m.name === "signal" ? (m.configured ? "Relier à nouveau" : "Lier Signal") : "Jumeler")));
  for (const c of m.contacts) buttons.push(h("button", { class: "btn btn-ghost", type: "button", onclick: () => act("unlink", { id: c.id }) }, h("span", {}, `Oublier ${c.name || c.id}`)));
  if (buttons.length) rows.push(h("div", { class: "row" }, ...buttons));
  if (m.fields.length) {
    const form = h("form", { class: "inline-form msg-form", autocomplete: "off", onsubmit: (e) => {
      e.preventDefault();
      const values = {};
      for (const f of m.fields) values[f.env] = e.target.elements[f.env].value;
      act("setup", { values });
    } }, ...m.fields.map((f) => h("input", { type: f.secret ? "password" : "text", name: f.env, autocomplete: "off", "aria-label": f.label, placeholder: f.set ? `${f.label} (déjà réglé)` : f.label })),
    h("button", { class: "btn", type: "submit" }, m.configured ? "Remplacer" : "Enregistrer"));
    rows.push(form);
  }
  card.replaceChildren(...rows);
  return card;
}
function renderTelegram(tg) {
  const box = $("#telegram");
  const rows = [];
  if (!tg.configured) {
    rows.push(h("p", {}, "Crée un bot avec @BotFather dans Telegram (commande /newbot), puis colle ici le jeton qu'il te donne. Il reste sur ce PC, dans ~/.spectre/assistant/.env."));
  } else {
    rows.push(h("p", {}, tg.running ? `Bot actif${tg.username ? ` : @${tg.username}` : ""}.` : "Bot arrêté.", tg.error ? ` Erreur : ${tg.error}` : ""));
    rows.push(h("p", { class: "meta" }, tg.chats.length ? `Conversations reconnues : ${tg.chats.map((c) => c.name || c.id).join(", ")}` : "Aucune conversation jumelée."));
    if (tg.code) {
      if (tg.qr) {
        const qr = h("div", { class: "tg-qr", role: "img", "aria-label": "QR code de jumelage Telegram" });
        qr.innerHTML = tg.qr;  // SVG drawn by Spectre itself from the bot's link
        rows.push(qr, h("p", { class: "tg-code" }, "Scanne avec ton téléphone (ou ", h("a", { href: tg.link, target: "_blank", rel: "noopener" }, "ouvre le lien"), "), puis touche « Démarrer » dans Telegram."));
      }
      rows.push(h("p", { class: "tg-code" }, tg.qr ? "Sinon, envoie au bot : " : "Envoie au bot : ", h("code", {}, `/start ${tg.code}`), " (valable 10 minutes)"));
    }
    rows.push(h("div", { class: "row" },
      h("button", { class: "btn btn-primary", type: "button", onclick: async () => { try { renderTelegram(await api("POST", "telegram/pair", {})); } catch (err) { toast(err.message, "error"); } } }, h("span", {}, "Jumeler une conversation")),
      ...tg.chats.map((c) => h("button", { class: "btn btn-ghost", type: "button", onclick: async () => { renderTelegram(await api("POST", "telegram/unlink", { chat_id: c.id })); } }, h("span", {}, `Oublier ${c.name || c.id}`)))));
  }
  const form = h("form", { class: "inline-form", autocomplete: "off", onsubmit: async (e) => {
    e.preventDefault();
    try { renderTelegram(await api("POST", "telegram/token", { token: e.target.elements.token.value })); toast("Bot Telegram connecté.", "ok"); }
    catch (err) { toast(err.message, "error", 7000); }
  } }, h("input", { type: "password", name: "token", placeholder: tg.configured ? "Remplacer le jeton du bot" : "Jeton du bot, ex. 123456789:ABC…", autocomplete: "off", "aria-label": "Jeton du bot Telegram" }),
    h("button", { class: "btn", type: "submit" }, tg.configured ? "Remplacer" : "Connecter"));
  box.replaceChildren(...rows, form);
}
$("#routine-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  try { toast((await api("POST", "routines", data)).result, "ok", 7000); e.target.reset(); }
  catch (err) { toast(err.message, "error", 9000); }
  loadAutomation();
});
$("#webhook-form").addEventListener("change", (e) => { if (e.target.name === "source") $("#webhook-secret-row").hidden = e.target.value !== "stripe"; });
$("#webhook-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  try {
    const w = await api("POST", "webhooks", data);
    const box = $("#webhook-created");
    box.hidden = false;
    box.replaceChildren(h("h3", {}, `Webhook ${w.name} créé`),
      h("p", {}, "Adresse à donner au service : ", h("code", {}, w.url)),
      w.source === "stripe" ? h("p", {}, "Signature : le secret Stripe que tu as collé.") : h("p", {}, "Secret de signature (affiché une seule fois) : ", h("code", {}, w.secret)),
      h("p", { class: "meta" }, w.source === "github" ? "Dans GitHub : Settings › Webhooks › Add webhook, Content type application/json, Secret ci-dessus." : w.source === "generic" ? "Le service doit envoyer l'en-tête X-Spectre-Signature: sha256=<HMAC-SHA256 du corps avec ce secret>." : "Dans Stripe : Développeurs › Webhooks, cette adresse comme point de terminaison."));
    e.target.reset();
    $("#webhook-secret-row").hidden = true;
  } catch (err) { toast(err.message, "error", 9000); }
  loadAutomation();
});

/* ---- agents ---- */
let agentsCache = null;
async function fetchAgents() {
  agentsCache = agentsCache || await api("GET", "agents");
  return agentsCache;
}
function agentCard(a) {
  const tags = [];
  if (a.key === "opus") tags.push(h("span", {}, "chef"));
  if (a.default) tags.push(h("span", {}, "exécute par défaut"));
  if (a.available === false) tags.push(h("span", { class: "off" }, "outil introuvable"));
  if (a.id) tags.push(h("button", { class: "btn btn-ghost", type: "button", onclick: () => deleteAgent(a) }, h("span", {}, "Supprimer")));
  return h("article", { class: "ag-card", "data-agent": a.key },
    h("h3", { class: "ag-name" }, a.name),
    h("p", { class: "ag-engine" }, a.engine),
    a.role ? h("p", { class: "ag-role" }, a.role) : null,
    tags.length ? h("div", { class: "ag-tags" }, tags) : null);
}
async function loadAgents() {
  agentsCache = null;
  const data = await fetchAgents();
  $("#count-agents").textContent = data.assistant.length + data.created.length + data.redaction.length;
  $("#agents").replaceChildren(...data.assistant.map(agentCard));
  $("#agents-created").replaceChildren(...(data.created.length ? data.created.map(agentCard) : [h("p", { class: "empty-cards" }, "Aucun agent créé pour l'instant.")]));
  const engine = $("#agent-engine");
  if (!engine.options.length) engine.append(...data.assistant.map((a) => h("option", { value: a.key, selected: a.key === "sonnet" }, `${a.name} · ${a.engine}`)));
  $("#agents-redaction").replaceChildren(...data.redaction.map(agentCard));
  loadEngines().catch((err) => toast(err.message, "error"));
  loadTrust().catch((err) => toast(err.message, "error"));
  loadMcp().catch((err) => toast(err.message, "error"));
}
/* ---- external MCP servers ---- */
const MCP_LEVEL = { lecture: "lecture seule", ecriture: "écriture locale", action: "action (validation)" };
async function loadMcp() {
  const rows = await api("GET", "mcp");
  $("#mcp-servers").replaceChildren(...(rows.length ? rows.map(mcpCard) : [h("p", { class: "empty-cards" }, "Aucun serveur MCP branché.")]));
}
function mcpCard(s) {
  const out = h("p", { class: "meta" });
  const call = (path, body, done) => async () => {
    try { const r = await api("POST", `mcp/${encodeURIComponent(s.name)}${path}`, body); if (done) toast(done, "ok"); return r; }
    catch (err) { toast(err.message, "error", 7000); }
    finally { if (path !== "/test") loadMcp(); }
  };
  const test = async () => {
    out.textContent = "Connexion…";
    const r = await call("/test", {})();
    if (!r) { out.textContent = ""; return; }
    out.textContent = r.ok ? `${r.tools.length} outil${r.tools.length > 1 ? "s" : ""} : ${r.tools.map((t) => t.name).join(", ") || "aucun"}` : `Échec : ${r.error}`;
  };
  return h("article", { class: "card", "data-status": s.enabled ? "running" : "done" },
    h("h3", {}, s.label !== s.name ? `${s.label} (${s.name})` : s.name),
    h("span", { class: "meta" }, `${s.transport} · ${MCP_LEVEL[s.level] || s.level} · ${s.agents.length ? s.agents.join(", ") : "tous les agents"}${s.enabled ? "" : " · désactivé"}`),
    h("p", {}, h("code", {}, s.target)),
    s.description ? h("p", {}, s.description) : null,
    s.auto.length ? h("p", { class: "meta" }, `Sans validation : ${s.auto.join(", ")}`) : null,
    s.secrets.length ? h("p", { class: "meta" }, `Secrets (dans .env) : ${s.secrets.map((v) => `${v} ${s.missing.includes(v) ? "(à saisir)" : "✓"}`).join(", ")}`) : null,
    ...s.secrets.map((v) => h("form", { class: "inline-form", autocomplete: "off", onsubmit: async (e) => {
      e.preventDefault();
      try { await api("POST", `mcp/${encodeURIComponent(s.name)}/secret`, { var: v, value: e.target.elements.value.value }); toast(`Secret ${v} enregistré. Clique sur « Tester ».`, "ok", 7000); }
      catch (err) { toast(err.message, "error", 7000); }
      loadMcp();
    } }, h("input", { type: "password", name: "value", required: true, autocomplete: "off", placeholder: s.missing.includes(v) ? `Valeur de ${v} (clé, jeton…)` : `Remplacer ${v} (nouvelle valeur)`, "aria-label": `Valeur du secret ${v}` }),
      h("button", { class: s.missing.includes(v) ? "btn btn-primary" : "btn", type: "submit" }, s.missing.includes(v) ? "Enregistrer le secret" : "Remplacer"))),
    out,
    h("form", { class: "inline-form", autocomplete: "off", onsubmit: async (e) => {
      e.preventDefault();
      try { await api("POST", `mcp/${encodeURIComponent(s.name)}/agents`, { agents: e.target.elements.agents.value }); toast(`Agents de ${s.name} mis à jour.`, "ok"); }
      catch (err) { toast(err.message, "error", 7000); }
      loadMcp();
    } }, h("input", { type: "text", name: "agents", value: s.agents.join(", "), placeholder: "tous, ou ex. Kyra, Syfer", "aria-label": `Agents qui utilisent ${s.name}` }),
      h("button", { class: "btn", type: "submit" }, "Changer les agents")),
    h("div", { class: "row" },
      h("button", { class: "btn", type: "button", onclick: test }, h("span", {}, "Tester")),
      h("button", { class: "btn", type: "button", onclick: call("/toggle", { enabled: s.enabled ? "non" : "oui" }) }, h("span", {}, s.enabled ? "Désactiver" : "Activer")),
      h("button", { class: "btn btn-ghost", type: "button", onclick: call("/delete", {}, `Serveur ${s.name} débranché.`) }, h("span", {}, "Débrancher"))));
}
$("#mcp-form").addEventListener("change", (e) => {
  if (e.target.name !== "transport") return;
  const http = e.target.value === "http";
  e.currentTarget.querySelectorAll(".mcp-http").forEach((el) => { el.hidden = !http; });
  e.currentTarget.querySelectorAll(".mcp-stdio").forEach((el) => { el.hidden = http; });
});
$("#mcp-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  try {
    const s = await api("POST", "mcp", data);
    toast(`Serveur ${s.name} branché. Clique sur « Tester » pour voir ses outils.`, "ok", 7000);
    e.target.reset();
    e.target.querySelectorAll(".mcp-http").forEach((el) => { el.hidden = true; });
    e.target.querySelectorAll(".mcp-stdio").forEach((el) => { el.hidden = false; });
  } catch (err) { toast(err.message, "error", 9000); }
  loadMcp();
});
/* ---- earned autonomy and what the AI costs ---- */
const LEVEL_MARK = { apprenti: "○ apprenti", "confirmé": "◐ confirmé", expert: "● expert" };
async function loadTrust() {
  const [rows, costs] = await Promise.all([api("GET", "trust"), api("GET", "costs")]);
  const spent = Object.fromEntries(costs.by_agent.map((r) => [r.key, r]));
  $("#trust").replaceChildren(...(rows.length ? rows.map((d) => {
    const c = spent[d.agent];
    const counts = Object.entries(d.counts).map(([k, n]) => `${TRUST_KIND[k] || k} ${n}`).join(" · ");
    return h("article", { class: "ag-card", "data-agent": d.agent.startsWith("agent:") ? "created" : d.agent, "data-level": d.level },
      h("h3", { class: "ag-name" }, d.name),
      h("p", { class: "ag-engine" }, `${LEVEL_MARK[d.level] || d.level} · fiabilité ${String(d.reliability).replace(".", ",")} %`),
      h("p", { class: "ag-role" }, counts || "rien encore"),
      c ? h("p", { class: "meta" }, `30 j : ${c.calls} appels · ${(c.cost || 0).toFixed(2).replace(".", ",")} $ · ${Math.round(c.seconds || 0)} s`) : null);
  }) : [h("p", { class: "empty-cards" }, "Aucun dossier encore : les agents en gagnent un en menant des missions.")]));
  $("#costs-global").textContent = costs.calls ? `Sur 30 jours : ${costs.calls} appels au modèle, ${costs.cost_usd.toFixed(2).replace(".", ",")} $ en équivalent API (l'abonnement Claude est ce que tu paies vraiment), ${Math.round(costs.seconds / 60)} min de calcul.` : "";
}
const TRUST_KIND = { step_ok: "étapes ✓", step_fail: "étapes ✗", task_validated: "tâches validées", task_redo: "à refaire", approval_granted: "accords", approval_denied: "refus", rollback: "annulations" };

/* ---- engines: which LLM serves each role, and the fallback chain ---- */
const CLI_LABELS = { opus: "Opus 5.5 · Claude", sonnet: "Sonnet 5.5 · Claude", haiku: "Haiku 4.5 · Claude", chatgpt: "Kyra · Codex (ton compte ChatGPT)", mistral: "Syfer · Vibe (ton compte Le Chat)", cursor: "Octavya · Cursor (ton compte)", antigravity: "Clarke · Antigravity (ton compte Google)" };
let engineGroups = [];
function engineSelect(name, value, { empty = "" } = {}) {
  const known = engineGroups.some((g) => g.items.some((i) => i.value === value));
  return h("select", { name },
    empty ? h("option", { value: "", selected: value === "" }, empty) : null,
    value && !known ? h("option", { value, selected: true }, `${value} (actuel, indisponible)`) : null,
    ...engineGroups.map((g) => h("optgroup", { label: g.label },
      ...g.items.map((i) => h("option", { value: i.value, selected: i.value === value }, i.text)))));
}
function fallbackRow(value) {
  const row = h("div", { class: "fb-row" }, engineSelect("fallback", value),
    h("button", { class: "btn btn-ghost", type: "button", onclick: () => row.remove() }, h("span", {}, "Retirer")));
  return row;
}
async function loadEngines() {
  const data = await api("GET", "models");
  const ready = data.providers.filter((p) => p.ready);
  const lists = await Promise.all(ready.map((p) => api("GET", `models/${encodeURIComponent(p.id)}`).catch(() => ({ models: [] }))));
  const chat = (m) => !/embed/i.test(m);  // embedding models cannot chat
  engineGroups = [
    { label: "Claude, sur ton abonnement", items: ["opus", "sonnet", "haiku"].map((v) => ({ value: v, text: CLI_LABELS[v] })) },
    { label: "Tes autres comptes", items: ["chatgpt", "mistral", "cursor", "antigravity"].map((v) => ({ value: v, text: CLI_LABELS[v] })) },
    ...ready.map((p, i) => ({ label: p.label, items: lists[i].models.filter(chat).map((m) => ({ value: `${p.id}:${m}`, text: m })) }))
      .filter((g) => g.items.length),
  ];
  const label = (text) => h("span", { class: "label" }, text.charAt(0).toUpperCase() + text.slice(1));
  const fallbacks = h("div", { class: "fb-list", id: "fallback-list" }, ...data.fallbacks.map(fallbackRow));
  $("#engine-form").replaceChildren(
    ...data.roles.map((r) => h("label", {}, label(r.label),
      engineSelect(r.role, r.engine, r.role === "planner_model" ? { empty: "Le moteur du cerveau" } : {}))),
    h("div", { class: "ag-wide fb" }, label("Moteurs de secours, dans l'ordre"), fallbacks,
      h("div", {}, h("button", { class: "btn", type: "button", onclick: () => fallbacks.append(fallbackRow("haiku")) }, h("span", {}, "Ajouter un moteur de secours"))),
      h("span", { class: "help" }, "Essayés l'un après l'autre quand un moteur échoue ou atteint sa limite. Aucun = pas de secours.")),
    h("div", { class: "ag-wide" }, h("button", { class: "btn btn-primary", type: "submit" }, "Enregistrer les moteurs")));
  $("#providers").replaceChildren(...data.providers.map((p) => {
    const index = ready.indexOf(p);
    const count = index >= 0 ? lists[index].models.filter(chat).length : 0;
    const off = p.local && !count && !(index >= 0 && lists[index].online);
    const state = p.ready ? (off ? "serveur éteint" : p.local && !count ? "aucun modèle installé" : `${count} modèle${count > 1 ? "s" : ""}`) : `clé ${p.key_env} à ajouter`;
    return h("article", { class: "ag-card", "data-agent": "provider" },
      h("h3", { class: "ag-name" }, p.label),
      h("p", { class: "ag-engine" }, p.id),
      h("div", { class: "ag-tags" }, h("span", { class: p.local && !count ? "off" : "" }, state), p.local ? h("span", {}, "local") : null));
  }));
  const engine = $("#agent-engine");  // creating an agent: the same choices
  const current = engine.value || "sonnet";
  engine.replaceChildren(...engineSelect("engine", current).children);
}
$("#engine-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  try {
    const data = await api("GET", "models");
    for (const r of data.roles) {
      const value = form.elements[r.role].value;
      if (value !== r.engine) await api("POST", "models", { role: r.role, engine: value });
    }
    const chain = [...form.querySelectorAll('select[name="fallback"]')].map((s) => s.value);
    if (chain.join(",") !== data.fallbacks.join(",")) await api("POST", "models", { fallbacks: chain });
    toast("Moteurs enregistrés : ils servent dès le prochain message.", "ok");
    loadStatus();
  } catch (err) { toast(err.message, "error", 7000); }
  loadEngines();
});

async function fillAgentSelect() {
  const select = $("#mission-agent");
  const data = await fetchAgents();
  select.replaceChildren(h("option", { value: "" }, "Agent : selon les réglages"),
    ...[...data.assistant.filter((a) => a.key !== "opus"), ...data.created].map((a) => h("option", { value: a.name }, a.name)));
}
async function deleteAgent(a) {
  try { await api("POST", `agents/${a.id}/delete`, {}); toast(`Agent ${a.name} supprimé.`); }
  catch (err) { toast(err.message, "error"); }
  agentsCache = null; loadAgents();
}
/* the new agent's appearance: a drawn portrait made in the editor, or a picture */
const newAgent = { look: null, photo: null };
function newAgentPreview() {
  const name = $("#agent-form").elements.name.value.trim() || "nouvel-agent";
  const box = $("#agent-look-preview");
  if (newAgent.photo) box.replaceChildren(h("img", { class: "avatar avatar-photo", src: URL.createObjectURL(newAgent.photo), alt: "" }));
  else box.replaceChildren(createAvatar(`agent:${name}`, newAgent.look?.g || "m", { look: newAgent.look }).el);
}
$("#agent-look-edit").addEventListener("click", () => openLookEditor($("#agent-look"), {
  key: "agent:new", gender: newAgent.look?.g || "m", name: $("#agent-form").elements.name.value.trim(), look: newAgent.look,
  onSave: (look) => { newAgent.look = Object.keys(look).length ? look : null; newAgentPreview(); },
}));
$("#agent-photo-pick").addEventListener("click", () => $("#agent-photo").click());
$("#agent-photo").addEventListener("change", (e) => { newAgent.photo = e.target.files[0] || null; $("#agent-photo-name").textContent = newAgent.photo ? newAgent.photo.name : ""; newAgentPreview(); });
$("#agent-form").elements.name.addEventListener("input", () => { if (!newAgent.look && !newAgent.photo) newAgentPreview(); });
newAgentPreview();
$("#agent-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  try {
    await api("POST", "agents", data);
    const { agents } = await api("GET", "team");
    const made = agents.find((a) => a.created && a.name.toLowerCase() === data.name.trim().toLowerCase());
    if (made && newAgent.look) await api("POST", `team/${encodeURIComponent(made.key)}`, { look: newAgent.look });
    if (made && newAgent.photo) {
      await fetch(`/api/assistant/team/${encodeURIComponent(made.key)}/portrait`, { method: "POST", credentials: "same-origin", headers: { "X-Spectre": "1", "Content-Type": newAgent.photo.type }, body: newAgent.photo });
    }
    toast(`Agent ${data.name.trim()} créé : Spectre peut lui confier des missions.`, "ok", 6000);
    e.target.reset();
    newAgent.look = null; newAgent.photo = null; $("#agent-photo-name").textContent = ""; newAgentPreview();
  }
  catch (err) { toast(err.message, "error", 7000); }
  agentsCache = null; loadAgents();
});

/* ---- remote access: Spectre on the phone through Tailscale ---- */
async function loadRemote() {
  const r = await api("GET", "remote");
  // on the phone itself: it is already connected, the QR code serves to open Spectre elsewhere
  $("#remote-hint").textContent = REMOTE && r.serving ? "Tu es connecté à Spectre à distance depuis cet appareil. Le QR code ouvre Spectre sur un autre appareil." : (r.hint || "");
  $("#remote-qr").innerHTML = r.qr || "";  // SVG drawn by Spectre itself, from Tailscale's name
  const check = (label, ok, yes, no) => [h("dt", {}, label), h("dd", { class: ok ? "ok" : "ko" }, ok ? yes : no)];
  $("#remote-checks").replaceChildren(
    ...check("Tailscale", r.installed && r.running, "connecté", r.installed ? "arrêté ou déconnecté" : "pas installé"),
    ...check("Mot de passe", r.password, "défini", "absent"),
    ...check("Accès à distance", r.serving, "actif", "inactif"));
  $("#remote-url-row").hidden = !r.url;
  $("#remote-url").textContent = r.url; $("#remote-url").href = r.url || "#";
  $("#remote-enable").hidden = !(r.running && r.password && !r.serving);
  $("#remote-launcher").hidden = !r.launcher_url;
  $("#remote-launcher-url").textContent = r.launcher_url || ""; $("#remote-launcher-url").href = r.launcher_url || "#";
}
function openRemote() {
  closeDrawers();
  $("#remote").showModal();
  loadRemote().catch((e) => { $("#remote-hint").textContent = e.message; });
}
$("#remote-enable").addEventListener("click", async () => {
  const btn = $("#remote-enable"); btn.disabled = true;
  try { await api("POST", "remote", {}); toast("Accès à distance activé : scanne le QR code avec ton téléphone."); }
  catch (err) { toast(err.message, "error", 8000); }
  finally { btn.disabled = false; loadRemote().catch(() => {}); }
});
$("#remote-copy").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText($("#remote-url").textContent); toast("Lien copié."); }
  catch { toast("Copie impossible : sélectionne le lien à la main.", "warn"); }
});

/* ---- initiatives ---- */
async function loadInitiatives() {
  const rows = await api("GET", "initiatives");
  $("#count-initiatives").textContent = rows.length || "";
  const card = (i) => h("article", { class: "card", "data-status": "done" },
    h("h3", {}, i.title), h("span", { class: "meta" }, `${i.kind} · ${date(i.ts)}`), i.body ? h("p", {}, i.body) : null,
    h("div", { class: "row" },
      h("button", { class: "btn", type: "button", onclick: async () => { await api("POST", `initiatives/${i.id}`, { status: "done" }); loadInitiatives(); } }, h("span", {}, "Vu")),
      h("button", { class: "btn btn-ghost", type: "button", onclick: async () => { await api("POST", `initiatives/${i.id}`, { status: "dismissed" }); loadInitiatives(); } }, h("span", {}, "Écarter"))));
  const empty = () => [h("p", { class: "empty-cards" }, "Rien de neuf.")];
  $("#initiatives").replaceChildren(...(rows.length ? rows.map(card) : empty()));
  $("#initiatives-side").replaceChildren(...(rows.length ? rows.slice(0, 4).map(card) : empty()));
}

/* ---- memory ---- */
async function loadFacts() {
  const q = $("#memory-q").value.trim();
  const rows = await api("GET", `memory${q ? `?q=${encodeURIComponent(q)}` : ""}`);
  if (!q) $("#count-facts").textContent = rows.length || "";
  $("#facts").replaceChildren(...(rows.length ? rows.map((f) => h("div", { class: "fact" },
    h("span", { class: "cat" }, f.category),
    h("span", { class: "claim" }, `${f.subject} `, h("b", {}, f.predicate), ` ${f.value}`),
    h("span", { class: "acts" },
      h("button", { class: "btn btn-ghost", type: "button", onclick: () => correctFact(f) }, h("span", {}, "Corriger")),
      h("button", { class: "btn btn-ghost", type: "button", onclick: async () => { await api("POST", `memory/${f.id}/forget`, {}); toast("Oublié."); loadFacts(); } }, h("span", {}, "Oublier"))),
    h("span", { class: "sub" }, `#${f.id} · confiance ${Number(f.confidence).toFixed(2)} · vu ${f.observations}× · ${date(f.last_seen_at)}`))) : [h("p", { class: "empty-cards" }, q ? "Rien ne correspond." : "Spectre ne sait encore rien de toi. Parle-lui de tes goûts, tes projets, tes habitudes.")]));
}
function correctFact(f) {
  const row = [...$("#facts").children].find((n) => n.textContent.includes(`#${f.id} `));
  if (!row) return;
  const input = h("input", { type: "text", value: f.value, "aria-label": "Nouvelle valeur", style: "min-height:36px;padding:0 8px" });
  const form = h("form", { class: "inline-form", style: "grid-column:1/-1;margin:6px 0 0", onsubmit: async (e) => {
    e.preventDefault();
    try { await api("POST", `memory/${f.id}/correct`, { value: input.value }); toast("Corrigé."); } catch (err) { toast(err.message, "error"); }
    loadFacts();
  } }, input, h("button", { class: "btn btn-primary", type: "submit" }, "Enregistrer"));
  row.append(form); input.focus();
}

/* ---- audit ---- */
async function loadAudit() {
  const rows = await api("GET", "audit");
  $("#audit").replaceChildren(...(rows.length ? rows.map((a) => h("div", { class: "audit-row" },
    h("span", {}, time(a.ts)), h("span", {}, a.tool), h("span", {}, String(a.level)),
    h("span", {}, h("b", { class: `d-${a.decision}` }, a.decision), " — ", a.result))) : [h("p", { class: "empty-cards" }, "Aucune action pour l'instant.")]));
}

/* ---- settings ---- */
const AGENT_NAMES = { sonnet: "Gétro", haiku: "Kaïto", chatgpt: "Kyra", mistral: "Syfer", cursor: "Octavya", antigravity: "Clarke", simon: "Simon", opus: "Spectre" };
const FIELDS = [
  ["user_name", "Ton prénom", "text", "Spectre l'utilise pour s'adresser à toi."],
  ["city", "Ta ville", "text", "Pour la météo du briefing."],
  ["chatgpt_model", "Modèle de Kyra (Codex)", "text", "Vide = le modèle par défaut de Codex pour ton compte ChatGPT. Se choisit aussi dans la liste de la page Équipe."],
  ["mistral_model", "Modèle de Syfer (Vibe)", "text", "Vide = le modèle par défaut de Vibe (mistral-medium-3.5). Vibe utilise ton compte Le Chat, ou une clé MISTRAL_API_KEY dans ~/.spectre/assistant/vibe/.env."],
  ["briefing_hour", "Heure du briefing", "number", "Le briefing du matin apparaît à partir de cette heure."],
  ["auto_max_level", "Autonomie (0 à 2)", "number", "Au-dessus de ce niveau de risque, Spectre demande ta validation. Supprimer, envoyer ou toucher au système demande toujours ton accord."],
  ["actions_per_minute", "Budget d'actions par minute", "number", "Garde-fou contre les boucles : au-delà, Spectre s'arrête un instant. Seules les actions réellement faites comptent."],
  ["actions_per_day", "Budget d'actions par jour", "number", "Plafond quotidien des actions de Spectre et de ses agents (remis à zéro à minuit)."],
  ["memory_facts", "Mémoire : souvenirs par conversation", "number", "Combien de faits sur toi Spectre a en tête à chaque échange (les plus fiables d'abord ; 400 au plus). Les autres restent en mémoire, il les retrouve quand le sujet vient."],
  ["memory_chars", "Mémoire : taille maximale", "number", "Plafond en caractères de ces souvenirs dans ses consignes (45 000 ≈ 11 000 tokens ; 120 000 au plus), pour garder des réponses rapides et un coût raisonnable."],
  ["stt_model", "Compréhension de ta voix", ["small", "medium", "large-v3-turbo"], "small : rapide (environ 2 s par phrase sur ce PC) ; medium et large-v3-turbo : un peu plus précis mais 3 à 4 fois plus lents, et 1,5 Go à télécharger au premier lancement. Au prochain lancement."],
  ["tts_voice", "Voix", ["fr_FR-upmc-medium", "fr_FR-gilles-low", "fr_FR-tom-medium"], "Voix d'homme ; pour fr_FR-upmc-medium, mets le locuteur « pierre »."],
  ["tts_speaker", "Locuteur", "text", ""],
  ["tts_pace", "Débit de la voix", ["naturel", "pose", "vif"], "naturel : comme une conversation ; pose : plus lent ; vif : plus rapide."],
  ["tts_effect", "Timbre", ["futuriste", "androide", "hologramme", "vaisseau", "aucun"], "futuriste : IA de bord grave et métallique ; androide : robot vocodé ; hologramme : chœur scintillant ; vaisseau : discret ; aucun : voix naturelle."],
  ["speak_initiatives", "Annoncer les initiatives à voix haute", "checkbox", ""],
  ["befriend_per_day", "Spectre vient te parler (fois par jour, 0 à 4)", "number", "Pour mieux te connaître : une question sincère, ou une suite à ce que tu lui as confié. 0 = jamais. Il ne vient jamais pendant une conversation, espace ses venues et les espace davantage quand tu ne réponds pas."],
  ["befriend_hours", "Heures où il peut venir", "text", "De telle heure à telle heure, par exemple 10-21."],
  ["camera", "Reconnaissance des visages (webcam)", "checkbox", "Au prochain lancement. Ou lance Spectre avec --camera."],
];
async function loadFaces() {
  const data = await api("GET", "faces");
  $("#face-enroll").disabled = !data.camera;
  $("#face-name").placeholder = data.camera ? "Prénom de la personne devant la caméra" : "Caméra inactive : active-la dans les réglages puis relance Spectre";
  $("#faces").replaceChildren(...(data.people.length ? data.people.map((p) => h("div", { class: "fact" },
    h("span", { class: "cat" }, "visage"),
    h("span", { class: "claim" }, h("b", {}, p.name)),
    h("span", { class: "acts" }, h("button", { class: "btn btn-ghost", type: "button", onclick: async () => {
      await api("POST", `faces/${encodeURIComponent(p.name)}/forget`, {}); toast(`Visage de ${p.name} oublié.`); loadFaces();
    } }, h("span", {}, "Oublier"))),
    h("span", { class: "sub" }, `${p.samples} empreintes · depuis ${date(p.since)}`))) : [h("p", { class: "empty-cards" }, "Aucun visage enregistré.")]));
}
$("#face-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#face-enroll"); btn.disabled = true; btn.textContent = "Regarde la caméra…";
  try { const r = await api("POST", "faces/enroll", { name: $("#face-name").value }); toast(`Visage de ${r.name} enregistré (${r.samples} prises).`); $("#face-name").value = ""; }
  catch (err) { toast(err.message, "error", 7000); }
  finally { btn.textContent = "Enregistrer ce visage"; loadFaces(); }
});
function showPresence(people, unknown, spoof = 0) {
  const parts = [...people];
  if (unknown) parts.push(unknown > 1 ? `${unknown} inconnus` : "1 inconnu");
  if (spoof) parts.push(spoof > 1 ? `${spoof} photos ou écrans` : "1 photo ou écran");
  $("#presence-line").textContent = parts.length ? `Présent : ${parts.join(", ")}` : "";
}

/* ---- VS Code and Chrome links ---- */
async function loadLinks() {
  const [code, browser] = await Promise.all([api("GET", "vscode").catch(() => ({ installed: false })), api("GET", "browser")]);
  const toggle = $("#vscode-toggle");
  toggle.textContent = code.connected ? "Débrancher Spectre de VS Code" : "Brancher Spectre dans VS Code";
  toggle.disabled = !code.installed;
  toggle.dataset.connected = code.connected ? "1" : "";
  $("#vscode-state").textContent = !code.installed ? "VS Code introuvable pour cet utilisateur." : code.connected ? `Branché (${code.file}).` : "";
  $("#browser-folder").textContent = browser.extension;
  $("#browser-pages").replaceChildren(...(browser.pages.length ? browser.pages.slice(0, 12).map((p) => h("p", { class: "meta" },
    `#${p.id} · ${new Date(p.ts).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })} · ${p.title || "(sans titre)"} · ${p.url} (${p.chars} car.)`)) : [h("p", { class: "meta" }, browser.ready ? "Aucune page reçue pour l'instant." : "Extension pas encore reliée : affiche la clé pour la créer.")]));
}
$("#vscode-toggle").addEventListener("click", async (e) => {
  const action = e.currentTarget.dataset.connected ? "disconnect" : "connect";
  try { toast((await api("POST", `vscode/${action}`, {})).result, "ok", 9000); } catch (err) { toast(err.message, "error", 8000); }
  loadLinks();
});
const showKey = async (renew) => {
  try {
    const { token } = await api("POST", "browser/token", { renew });
    const box = $("#browser-token");
    box.textContent = token; box.hidden = false;
    if (renew) toast("Nouvelle clé : colle-la dans les options de l'extension.", "ok", 7000);
  } catch (err) { toast(err.message, "error"); }
  loadLinks();
};
$("#browser-key").addEventListener("click", () => showKey(false));
$("#browser-renew").addEventListener("click", () => { if (confirm("Changer la clé ? L'extension devra recevoir la nouvelle.")) showKey(true); });
$("#browser-forget").addEventListener("click", async () => {
  if (!confirm("Oublier toutes les pages reçues de Chrome ?")) return;
  try { toast(`${(await api("POST", "browser/forget", {})).forgotten} page(s) oubliée(s).`, "ok"); } catch (err) { toast(err.message, "error"); }
  loadLinks();
});

async function loadSettings() {
  const cfg = await api("GET", "config");
  const form = $("#settings-form");
  form.replaceChildren(...FIELDS.map(([key, label, type, help]) => {
    let input;
    if (Array.isArray(type)) input = h("select", { name: key }, ...type.map((o) => h("option", { value: o, selected: cfg[key] === o }, key === "mission_model" && AGENT_NAMES[o] ? `${AGENT_NAMES[o]} (${o})` : o)));
    else if (type === "checkbox") input = h("input", { type: "checkbox", name: key, checked: !!cfg[key] });
    else input = h("input", { type, name: key, value: cfg[key] ?? "" });
    return h("label", {}, h("span", { class: "label" }, label), input, help ? h("span", { class: "help" }, help) : null);
  }), h("div", {}, h("button", { class: "btn btn-primary", type: "submit" }, "Enregistrer")));
}
$("#settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const changes = {};
  for (const [key, , type] of FIELDS) {
    const el = e.target.elements[key];
    changes[key] = type === "checkbox" ? el.checked : type === "number" ? Number(el.value) : el.value;
  }
  try { await api("POST", "config", changes); toast("Réglages enregistrés (la voix change au prochain lancement)."); loadStatus(); }
  catch (err) { toast(err.message, "error"); }
});

/* ---- status + navigation ---- */
async function loadStatus() {
  const s = await api("GET", "status");
  voiceAvailable = s.voice_available;
  wake.ok = !!s.phone_wake;
  wakeStart();
  $("#brain-model").textContent = `cerveau : ${s.brain_label || s.brain_model}`;
  $("#talk-btn").hidden = !voiceAvailable;
  $("#cam-btn").hidden = !(REMOTE && s.camera);  // the PC's own camera already watches the PC
  $("#count-approvals").textContent = s.pending_approvals || "";
  $("#count-initiatives").textContent = s.pending_initiatives || "";
  $("#count-facts").textContent = s.facts || "";
  $("#count-missions").textContent = s.missions_running || "";
  $("#hud-facts").textContent = s.facts;
  $("#hud-approvals").textContent = s.pending_approvals;
  $("#dock-approvals").textContent = s.pending_approvals || "";
  $("#hud-missions").textContent = s.missions_running;
  if (s.camera) showPresence(s.present || [], 0);
  $("#hud-brain").textContent = String(s.brain_label || s.brain_model).toUpperCase();
  const power = s.power || {};
  $("#power-banner").hidden = !power.on_battery;
  if (power.on_battery) $("#power-banner").textContent = `Le PC est sur batterie${power.percent != null ? ` (${power.percent} %)` : ""} : il peut se mettre en veille, et Spectre ne sera plus joignable. Branche-le pour qu'il reste disponible.`;
  if (!document.body.dataset.voice || document.body.dataset.voice === "off") setState(s.voice);
}
function refreshCompany() {  // the board moves when missions finish: refresh it if shown
  const view = document.querySelector('.as-view[data-view="company"]');
  if (view && !view.hidden) loadCompany().catch(() => {});
}
const LOADERS = { talk: loadHistory, approvals: loadApprovals, missions: () => Promise.all([loadMissions(), fillAgentSelect()]), company: loadCompany, meetings: loadMeetings, automation: loadAutomation, learning: loadLearning, agents: loadAgents, team: loadTeam, call: async () => openCall(), memory: loadFacts, initiatives: loadInitiatives, audit: loadAudit, settings: () => Promise.all([loadSettings(), loadFaces(), loadLinks()]) };
function show(view) {
  $$(".as-nav button").forEach((b) => b.setAttribute("aria-current", String(b.dataset.view === view)));
  $$(".as-view").forEach((v) => { v.hidden = v.dataset.view !== view; });
  document.body.dataset.view = view;
  if (view !== "call") closeCall();
  closeDrawers();
  LOADERS[view]?.().catch((e) => toast(e.message, "error"));
  history.replaceState(null, "", `#${view}`);
}
function closeDrawers() { document.body.classList.remove("rail-open", "inspector-open"); $(".scrim").hidden = true; }

/* ---- voice from this device (phone): record here, Spectre transcribes and answers aloud here ---- */
// `before`: a sentence left unfinished ("je voudrais que tu…"), completed by the next recording.
// `playing`: Spectre's voice being played, cut off by a tap on the mic or by speaking over it.
const rec = { ctx: null, stream: null, node: null, chunks: [], active: false, busy: false, before: "", playing: null, cutOff: false, state: "sleeping" };
// One conversation, several devices: `shared` is the last state Spectre announced (the PC's
// voice or the phone's). A device in its own turn shows its own state; the others mirror it.
const shared = { state: "off", device: "pc" };
function localBusy() { return REMOTE && (rec.active || rec.busy || !!rec.playing); }
function tellState(state) {
  fetch("/api/assistant/voice/state", { method: "POST", credentials: "same-origin", headers: { "X-Spectre": "1", "Content-Type": "application/json" }, body: JSON.stringify({ device: "phone", state }) }).catch(() => {});
}
// This device's own voice: shown here, and told to Spectre so the PC shows it and stays quiet.
function localState(state) {
  rec.state = state;
  if (REMOTE) tellState(state);
  // the turn is over while the PC is in a conversation: show the PC's state again
  if (state === "sleeping" && shared.device === "pc" && !["sleeping", "off"].includes(shared.state)) setState(shared.state);
  else setState(state);
}
if (REMOTE) {
  setInterval(() => { if (localBusy() && document.visibilityState === "visible") tellState(rec.state); }, 10000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") { if (!localBusy()) tellState("away"); }
    else if (!localBusy()) tellState("sleeping");
  });
}
const BARGE_LEVEL = 0.06;  // louder than what echo cancellation leaves of Spectre's own voice
const BARGE_MS = 400;      // that loud for this long: the user is speaking over Spectre
async function deviceTalk(more = false) {
  if (rec.playing) { stopPlayback(); return; }  // a tap while Spectre speaks: cut it off, then listen
  if (rec.busy) return;
  if (rec.active) { finishRecording(); return; }  // a second tap stops early
  if (!more) rec.before = "";
  try {
    rec.ctx = rec.ctx || new AudioContext();
    await rec.ctx.resume();  // inside the tap, so the answer may play later
    rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch {
    toast("Autorise le micro dans le navigateur pour parler à Spectre depuis cet appareil.", "error", 7000);
    return;
  }
  const source = rec.ctx.createMediaStreamSource(rec.stream);
  rec.node = rec.ctx.createScriptProcessor(4096, 1, 1);
  rec.chunks = [];
  rec.active = true;
  const started = performance.now();
  let spoke = 0, lastVoice = 0;
  // At each pause, Spectre's Smart Turn says whether the sentence is over (intonation, rhythm):
  // over, it answers at once; a pause to think, it waits up to 2.5 s; unknown, a 1.8 s pause.
  let pause = 0, asked = -1, verdict = null;
  const askTurn = (id) => {
    const rate = rec.ctx.sampleRate, keep = [];
    let n = 0;
    for (let i = rec.chunks.length - 1; i >= 0 && n < 8 * rate; i--) { keep.unshift(rec.chunks[i]); n += rec.chunks[i].length; }
    const pcm = toPcm16(keep, rate);
    fetch("/api/assistant/turn", { method: "POST", credentials: "same-origin", headers: { "X-Spectre": "1", "Content-Type": "application/octet-stream" }, body: pcm.buffer })
      .then((r) => (r.ok ? r.json() : {})).catch(() => ({}))
      .then((d) => {
        if (id !== pause || !rec.active) return;  // the user spoke again meanwhile
        verdict = typeof d.done === "boolean" ? d.done : null;
        if (verdict) finishRecording();
      });
  };
  rec.node.onaudioprocess = (e) => {
    if (!rec.active) return;
    const data = e.inputBuffer.getChannelData(0);
    rec.chunks.push(new Float32Array(data));
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
    const level = Math.sqrt(sum / data.length);
    setLevel(Math.min(1, level * 8));
    const now = performance.now();
    if (level > 0.02) {
      if (spoke && now - lastVoice > 250) { pause++; verdict = null; }  // speaking again
      spoke = spoke || now; lastVoice = now;
    }
    const quiet = spoke ? now - lastVoice : 0;
    if (spoke && quiet > 400 && asked !== pause && now - spoke > 300) { asked = pause; askTurn(pause); }
    // stops after a pause (2.5 s when Smart Turn hears an unfinished sentence), if nothing is
    // said (sooner when only the end of a sentence is awaited), or after 25 s
    const limit = verdict === false ? 2500 : 1800;
    const wait = more ? 4000 : 7000;
    if ((spoke && quiet > limit) || (!spoke && now - started > wait) || now - started > 25000) finishRecording();
  };
  source.connect(rec.node);
  rec.node.connect(rec.ctx.destination);  // outputs silence; needed for the node to run
  localState("listening");
}
function toPcm16(chunks, rate) {
  // downsample to 16 kHz by averaging, then 16-bit: what Spectre's speech recognition expects
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const all = new Float32Array(total);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.length; }
  const ratio = rate / 16000;
  const out = new Int16Array(Math.floor(total / ratio));
  for (let i = 0; i < out.length; i++) {
    const from = Math.floor(i * ratio), to = Math.min(total, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = from; j < to; j++) sum += all[j];
    const v = Math.max(-1, Math.min(1, sum / Math.max(1, to - from)));
    out[i] = v < 0 ? v * 32768 : v * 32767;
  }
  return out;
}
async function finishRecording() {
  if (!rec.active) return;
  rec.active = false;
  rec.node?.disconnect();
  rec.stream?.getTracks().forEach((t) => t.stop());
  const pcm = toPcm16(rec.chunks, rec.ctx.sampleRate);
  const silent = pcm.length < 8000;  // under half a second
  if (silent && !rec.before) { localState("sleeping"); return; }
  rec.busy = true;
  localState("thinking");
  let next = null;  // "more": the rest of the sentence; "new": cut off, a new turn
  try {
    const q = new URLSearchParams();
    if (rec.before) q.set("before", rec.before);
    if (silent) q.set("final", "1");  // nothing more came: Spectre answers what it has
    const url = `/api/assistant/voice${q.toString() ? `?${q}` : ""}`;
    const res = await fetch(url, { method: "POST", credentials: "same-origin", headers: { "X-Spectre": "1", "Content-Type": "application/octet-stream" }, body: silent ? new ArrayBuffer(0) : pcm.buffer });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (data.more) { rec.before = data.heard; next = "more"; }  // not finished: keep listening
    else {
      rec.before = "";
      if (!data.heard) toast("Je n'ai rien entendu. Réessaie en parlant près du téléphone.", "warn");
      else if (data.audio && (await playWav(data.audio))) next = "new";
    }
  } catch (err) {
    rec.before = "";
    toast(err.message, "error", 7000);
  } finally {
    rec.busy = false;
    localState("sleeping");
  }
  if (next) deviceTalk(next === "more");
}
function stopPlayback() {
  if (!rec.playing) return;
  rec.cutOff = true;
  try { rec.playing.stop(); } catch { /* already over */ }
}
// While Spectre speaks, listen for the user speaking over it. Only with echo cancellation:
// without it the microphone would hear Spectre itself. Returns a function that stops listening.
async function watchBargeIn() {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch { return () => {}; }
  if (stream.getAudioTracks()[0]?.getSettings?.().echoCancellation !== true) {
    stream.getTracks().forEach((t) => t.stop());
    return () => {};
  }
  const source = rec.ctx.createMediaStreamSource(stream);
  const node = rec.ctx.createScriptProcessor(2048, 1, 1);
  const grace = performance.now() + 600;  // echo cancellation needs a moment to adapt
  let loud = 0, last = performance.now();
  node.onaudioprocess = (e) => {
    const data = e.inputBuffer.getChannelData(0);
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
    const now = performance.now();
    if (now > grace) {
      loud = Math.sqrt(sum / data.length) > BARGE_LEVEL ? loud + (now - last) : Math.max(0, loud - (now - last));
      if (loud >= BARGE_MS) stopPlayback();
    }
    last = now;
  };
  source.connect(node);
  node.connect(rec.ctx.destination);  // outputs silence; needed for the node to run
  return () => { node.disconnect(); source.disconnect(); stream.getTracks().forEach((t) => t.stop()); };
}
// Cutting Spectre off by speaking over it keeps the microphone open while it speaks: phones
// then switch to "call" audio, much quieter. Off by default: a tap on the mic cuts it off.
const BARGE_KEY = "spectre-phone-barge";
function voiceBarge() { try { return localStorage.getItem(BARGE_KEY) === "1"; } catch { return false; } }
if (REMOTE) {
  $("#phone-panel").hidden = false;
  $("#phone-barge").checked = voiceBarge();
  $("#phone-barge").addEventListener("change", (e) => { try { localStorage.setItem(BARGE_KEY, e.target.checked ? "1" : "0"); } catch { /* private window */ } });
}
// Louder without crackling: the quiet parts raised, the peaks held under full scale.
function loudChain(ctx) {
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -24; comp.knee.value = 12; comp.ratio.value = 4;
  comp.attack.value = 0.003; comp.release.value = 0.15;
  const gain = ctx.createGain();
  gain.gain.value = 3.2;
  const limit = ctx.createDynamicsCompressor();
  limit.threshold.value = -4; limit.knee.value = 0; limit.ratio.value = 20;
  limit.attack.value = 0.001; limit.release.value = 0.05;
  const trim = ctx.createGain();  // what the limiter lets through its first millisecond
  trim.gain.value = 0.9;
  comp.connect(gain); gain.connect(limit); limit.connect(trim); trim.connect(ctx.destination);
  return comp;
}
// Plays Spectre's voice; resolves true when the user cut it off (to listen to them at once).
async function playWav(b64) {
  wakeStop();  // no microphone open while Spectre speaks: the phone keeps its media volume
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const buffer = await rec.ctx.decodeAudioData(bytes.buffer);
  const src = rec.ctx.createBufferSource();
  src.buffer = buffer;
  // the orb follows the voice being played, on the PC's scale (int16 RMS / 6000, ^0.6)
  const meter = rec.ctx.createAnalyser();
  meter.fftSize = 1024;
  src.connect(meter);
  meter.connect(loudChain(rec.ctx));
  localState("speaking");
  rec.playing = src;
  rec.cutOff = false;
  const screen = await keepScreenOn();  // a screen going dark would stop the voice mid-way
  const samples = new Float32Array(meter.fftSize);
  let frame = 0;
  const follow = () => {
    meter.getFloatTimeDomainData(samples);
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    setLevel(Math.min(1, ((Math.sqrt(sum / samples.length) * 32768) / 6000) ** 0.6));
    frame = requestAnimationFrame(follow);
  };
  // the voice starts after 150 ms: the phone leaves its "call" audio once the microphone has
  // closed, and that switch swallowed the first syllables; the microphone watch opens beside it
  const ended = new Promise((resolve) => { src.onended = resolve; src.start(rec.ctx.currentTime + 0.15); });
  frame = requestAnimationFrame(follow);
  const watching = voiceBarge() ? watchBargeIn().catch(() => () => {}) : Promise.resolve(() => {});
  await ended;
  cancelAnimationFrame(frame);
  setLevel(0);
  screen?.release().catch(() => {});
  (await watching)();
  rec.playing = null;
  return rec.cutOff;
}
// Keeps the screen lit while Spectre speaks (Screen Wake Lock); null where it is not offered.
async function keepScreenOn() {
  try { return navigator.wakeLock && document.visibilityState === "visible" ? await navigator.wakeLock.request("screen") : null; } catch { return null; }
}
// Spectre's other words (typed replies, initiatives) are spoken here too. The browser only lets
// a page play sound after a tap: the first tap unlocks it, and what came before waits for it.
let pendingSpeech = null;
async function unlockAudio() {
  rec.ctx = rec.ctx || new AudioContext();
  await rec.ctx.resume();
  if (pendingSpeech) { const p = pendingSpeech; pendingSpeech = null; speakHere(p.text, p.listen); }
}
async function speakHere(text, listen = false) {
  if (!REMOTE || !text || rec.active || rec.busy) return;
  if (rec.ctx?.state !== "running") {
    pendingSpeech = { text, listen };
    toast("Touche l'écran pour entendre Spectre.", "warn", 7000);
    return;
  }
  rec.busy = true;
  let cut = false;
  try {
    const { audio } = await api("POST", "speak", { text });
    if (audio) cut = await playWav(audio);
  } catch (err) {
    toast(err.message, "error");
  } finally {
    rec.busy = false;
    localState("sleeping");
  }
  // then the user can simply answer (at once when they cut Spectre off)
  if ((listen || cut) && document.visibilityState === "visible") deviceTalk();
}
// On a touch screen, the browser allows sound when the finger lifts, not when it presses.
if (REMOTE) for (const type of ["pointerup", "keydown"]) document.addEventListener(type, () => unlockAudio().then(wakeStart).catch(() => {}), true);

/* ---- « Spectre » said to the phone: while the page is open, the phone listens; when someone
   speaks, it sends what it hears to Spectre, which spots its name (Vosk, as on the PC). Only
   speech is sent (with 0.4 s before it), never the silence: little data, nothing stored. ---- */
const WAKE_LEVEL = 0.015;    // louder than a quiet room (echo cancellation and noise suppression on)
const WAKE_HOLD_MS = 900;    // speech ends after this much quiet (Spectre needs the pause to decide)
const WAKE_PIECE_MS = 300;   // what is heard is sent in pieces this long
const WAKE_MAX_MS = 6000;    // a stretch of speech longer than this is closed and a new one begins
function wakePaused() {
  // its own turn, a PC conversation, a hidden page: the phone does not listen for its name
  return localBusy() || document.visibilityState !== "visible" || (shared.device === "pc" && !["sleeping", "off"].includes(shared.state));
}
async function wakeStart() {
  if (!REMOTE || !wake.ok || wake.stream || wake.denied || !voiceAvailable) return;
  if (!rec.ctx || rec.ctx.state !== "running" || wakePaused()) return;  // needs a first tap, a free phone
  if (wake.opening) return;
  wake.opening = true;
  try {
    wake.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch { wake.denied = true; return; } finally { wake.opening = false; }
  if (wakePaused()) { wakeStop(); return; }
  wake.source = rec.ctx.createMediaStreamSource(wake.stream);
  wake.node = rec.ctx.createScriptProcessor(2048, 1, 1);
  wake.sending = false; wake.queue = []; wake.pre = [];
  wake.node.onaudioprocess = (e) => {
    if (!wake.stream) return;
    if (wakePaused()) { wakeStop(); return; }
    const data = new Float32Array(e.inputBuffer.getChannelData(0));
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
    const loud = Math.sqrt(sum / data.length) > WAKE_LEVEL;
    const now = performance.now();
    const rate = rec.ctx.sampleRate;
    if (!wake.sending) {
      wake.pre.push(data);
      while (wake.pre.length * data.length > rate * 0.4) wake.pre.shift();
      if (!loud) return;
      wake.sending = true; wake.startedAt = now; wake.last = now;
      wake.queue = [...wake.pre]; wake.pre = [];
      wakeSend(true, false);
      return;
    }
    wake.queue.push(data);
    if (loud) wake.last = now;
    const over = now - wake.last > WAKE_HOLD_MS || now - wake.startedAt > WAKE_MAX_MS;
    if (over) { wake.sending = false; wakeSend(false, true); return; }
    if (wake.queue.reduce((n, c) => n + c.length, 0) >= rate * WAKE_PIECE_MS / 1000) wakeSend(false, false);
  };
  wake.source.connect(wake.node);
  wake.node.connect(rec.ctx.destination);  // outputs silence; needed for the node to run
  if (document.body.dataset.voice === "sleeping") setState("sleeping");  // « dis « Spectre » »
}
function wakeStop() {
  if (!wake.stream) return;
  wake.node?.disconnect(); wake.source?.disconnect();
  wake.stream.getTracks().forEach((t) => t.stop());
  wake.stream = wake.node = wake.source = null;
  wake.sending = false; wake.queue = []; wake.pre = [];
}
let wakeChain = Promise.resolve();  // pieces go one after the other, in order
function wakeSend(start, end) {
  const pcm = toPcm16(wake.queue, rec.ctx.sampleRate);
  wake.queue = [];
  const q = new URLSearchParams();
  if (start) q.set("start", "1");
  if (end) q.set("end", "1");
  wakeChain = wakeChain.then(() => fetch(`/api/assistant/wake?${q}`, { method: "POST", credentials: "same-origin", headers: { "X-Spectre": "1", "Content-Type": "application/octet-stream" }, body: pcm.buffer })
    .then((r) => (r.ok ? r.json() : (r.status === 400 ? (wake.ok = false, wakeStop(), {}) : {})))
    .then((d) => { if (d.wake) onWake(); })
    .catch(() => {}));
}
function onWake() {
  wakeStop();
  if (localBusy()) return;
  beep();
  deviceTalk();
}
// A short rising tone, as the PC's chime: Spectre is listening.
function beep() {
  try {
    const o = rec.ctx.createOscillator(), g = rec.ctx.createGain(), t = rec.ctx.currentTime;
    o.frequency.setValueAtTime(660, t); o.frequency.linearRampToValueAtTime(990, t + 0.12);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.25, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
    o.connect(g); g.connect(rec.ctx.destination); o.start(t); o.stop(t + 0.2);
  } catch { /* no sound: the orb still shows it */ }
}
// Listening again when the phone is free (its turn over, the PC's conversation over, page shown).
if (REMOTE) {
  setInterval(() => { if (!wake.stream && !wakePaused()) wakeStart(); }, 1000);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState !== "visible") wakeStop(); });
}

/* ---- camera of this device (phone): a picture every 0.7 s (one at a time: a slow network
   only slows the pace), analysed by Spectre like its own ---- */
const cam = { stream: null, timer: null, canvas: document.createElement("canvas"), sending: false };
async function deviceCamera() {
  if (cam.stream) { stopCamera(); return; }
  try {
    cam.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
  } catch {
    toast("Autorise la caméra dans le navigateur pour que Spectre te reconnaisse depuis cet appareil.", "error", 7000);
    return;
  }
  const video = $("#cam-preview");
  video.srcObject = cam.stream;
  video.hidden = false;
  await video.play().catch(() => {});
  $("#cam-btn").setAttribute("aria-pressed", "true");
  cam.timer = setInterval(sendFrame, 700);
  sendFrame();
  toast("Caméra du téléphone active : Spectre regarde qui est là. Retouche le bouton pour l'arrêter.");
}
function stopCamera() {
  clearInterval(cam.timer);
  cam.stream?.getTracks().forEach((t) => t.stop());
  cam.stream = null;
  const video = $("#cam-preview");
  video.srcObject = null;
  video.hidden = true;
  $("#cam-btn").setAttribute("aria-pressed", "false");
}
async function sendFrame() {
  const video = $("#cam-preview");
  if (cam.sending || !video.videoWidth) return;
  cam.sending = true;
  try {
    const scale = Math.min(1, 640 / video.videoWidth);
    cam.canvas.width = Math.round(video.videoWidth * scale);
    cam.canvas.height = Math.round(video.videoHeight * scale);
    cam.canvas.getContext("2d").drawImage(video, 0, 0, cam.canvas.width, cam.canvas.height);
    const blob = await new Promise((resolve) => cam.canvas.toBlob(resolve, "image/jpeg", 0.75));
    const res = await fetch("/api/assistant/frame", { method: "POST", credentials: "same-origin", headers: { "X-Spectre": "1", "Content-Type": "image/jpeg" }, body: blob });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      stopCamera();
      toast(data.error || `HTTP ${res.status}`, "error", 7000);
    }
  } catch { /* a lost picture: the next one follows */ }
  finally { cam.sending = false; }
}
document.addEventListener("visibilitychange", () => { if (document.hidden && cam.stream) stopCamera(); });

/* ---- tools live: each tool opens here while it works (Spectre's and its agents') ---- */
const toolsLive = {
  cards: new Map(), running: 0, closeTimer: 0, KEEP: 60,
  pinned: localStorage.getItem("spectre-tools-pin") === "1",
  muted: localStorage.getItem("spectre-tools-mute") === "1",
};
function toolsLiveCounts() {
  const n = toolsLive.running ? String(toolsLive.running) : "";
  $("#tools-live-count").textContent = n; $("#tools-live-fab-count").textContent = n;
}
function toolsLiveShow(open) {
  const panel = $("#tools-live");
  panel.hidden = !open;
  $("#tools-live-open").hidden = open;
  clearTimeout(toolsLive.closeTimer);
}
function toolsLiveLater() {
  clearTimeout(toolsLive.closeTimer);
  if (toolsLive.pinned || toolsLive.running) return;
  toolsLive.closeTimer = setTimeout(() => toolsLiveShow(false), 12000);
}
function toolCard(d) {
  const state = d.status === "running" ? "en cours…" : d.status === "fail" ? `échec · ${d.seconds} s` : `fini · ${d.seconds} s`;
  const card = h("li", { class: "tool-card", "data-status": d.status },
    h("div", { class: "tool-line" },
      h("span", { class: "tool-who" }, d.who || "Spectre"),
      h("span", { class: "tool-name" }, d.tool),
      h("span", { class: "tool-state" }, (d.mission ? `mission #${d.mission} · ` : "") + state)),
    d.target ? h("div", { class: "tool-target" }, d.target) : null);
  const args = d.args && Object.keys(d.args).length ? JSON.stringify(d.args, null, 1) : "";
  if (args || d.result) {
    const box = h("details", { open: d.status === "fail" || undefined },
      h("summary", {}, d.result ? "Ce qu'il a fait" : "Paramètres"),
      args ? h("pre", {}, args) : null,
      d.result ? h("pre", {}, d.result) : null);
    card.append(box);
  }
  return card;
}
function onTool(d) {
  const old = toolsLive.cards.get(d.id);
  const card = toolCard(d);
  if (old) { if (old.dataset.status === "running" && d.status !== "running") toolsLive.running--; old.replaceWith(card); }
  else {
    if (d.status === "running") toolsLive.running++;
    $("#tools-live-list").prepend(card);
    const all = $("#tools-live-list").children;
    while (all.length > toolsLive.KEEP) { const last = all[all.length - 1]; toolsLive.cards.forEach((v, k) => { if (v === last) toolsLive.cards.delete(k); }); last.remove(); }
  }
  toolsLive.running = Math.max(0, toolsLive.running);
  toolsLive.cards.set(d.id, card);
  toolsLiveCounts();
  if (!toolsLive.muted) toolsLiveShow(true);
  toolsLiveLater();
}
function initToolsLive() {
  const pin = $("#tools-live-pin"), mute = $("#tools-live-mute");
  if (!pin) return;
  pin.setAttribute("aria-pressed", String(toolsLive.pinned));
  mute.setAttribute("aria-pressed", String(toolsLive.muted));
  pin.addEventListener("click", () => {
    toolsLive.pinned = !toolsLive.pinned; localStorage.setItem("spectre-tools-pin", toolsLive.pinned ? "1" : "0");
    pin.setAttribute("aria-pressed", String(toolsLive.pinned)); toolsLiveLater();
  });
  mute.addEventListener("click", () => {
    toolsLive.muted = !toolsLive.muted; localStorage.setItem("spectre-tools-mute", toolsLive.muted ? "1" : "0");
    mute.setAttribute("aria-pressed", String(toolsLive.muted));
  });
  $("#tools-live-close").addEventListener("click", () => toolsLiveShow(false));
  $("#tools-live-open").addEventListener("click", () => { toolsLiveShow(true); toolsLiveLater(); });
}
initToolsLive();

/* ---- live events ---- */
function connect() {
  const es = new EventSource("/api/assistant/events");
  es.addEventListener("state", (e) => {
    const d = JSON.parse(e.data);
    const device = d.device || "pc";
    if (d.state === "heard") { setState(d.state, d.detail); return; }
    shared.state = d.state; shared.device = device;
    if (localBusy()) return;  // this phone is in its own turn: it shows its own state
    if (REMOTE && device === "phone") return;  // this phone's own state, echoed back
    const where = device === "phone" && !REMOTE && d.state !== "sleeping" ? "Sur le téléphone" : "";
    setState(d.state, d.detail || where);
  });
  es.addEventListener("message", (e) => {
    const d = JSON.parse(e.data);
    addLine(d.role, d.text, d.error);
    if (d.role === "spectre") caption("#said", d.text, 14000);
    else caption("#heard", d.text, 14000);
    loadStatus().catch(() => {});
  });
  es.addEventListener("level", (e) => {
    // the PC's microphone: never over this phone's own voice, nor while the phone talks; on a
    // phone, only during a conversation with the PC (not the noise of the PC's room)
    if (localBusy()) return;
    if (shared.device === "phone" && shared.state !== "sleeping") return;
    if (REMOTE && !(shared.device === "pc" && ["listening", "speaking"].includes(shared.state))) return;
    setLevel(JSON.parse(e.data).v);
  });
  es.addEventListener("presence", (e) => { const d = JSON.parse(e.data); showPresence(d.people, d.unknown, d.spoof); });
  es.addEventListener("arrival", (e) => {
    const d = JSON.parse(e.data);
    caption("#said", d.text, 8000);
    if (d.speak) speakHere(d.text, true);
  });
  es.addEventListener("approval", () => { loadApprovals(); toast("Spectre attend ta validation pour une action.", "warn", 6000); });
  es.addEventListener("approval_done", () => loadApprovals());
  es.addEventListener("tool", (e) => onTool(JSON.parse(e.data)));
  es.addEventListener("initiative", (e) => {
    const d = JSON.parse(e.data);
    toast(`${d.title}${d.body ? ` — ${d.body}` : ""}`, "ok", 8000);
    loadInitiatives(); loadMissions();
    if (d.speak) speakHere(d.kind === "lien" ? d.body : `${d.title}. ${d.body}`, d.kind === "lien");
  });
  es.addEventListener("initiative_row", () => { loadInitiatives(); refreshCompany(); });
  es.addEventListener("company", () => refreshCompany());
  es.addEventListener("meeting", () => { const v = document.querySelector('.as-view[data-view="meetings"]'); if (v && !v.hidden) loadMeetings().catch(() => {}); });
  es.onopen = () => { $("#offline-banner").hidden = true; };
  es.onerror = () => {
    setState("off", "Connexion perdue, reconnexion…");
    // Spectre closed on the PC: the launcher can start it again (from the phone). Nothing
    // answers at all: the PC sleeps, is off or offline; say so instead of a frozen page.
    fetch("/api/status", { cache: "no-store" })
      .then((r) => { if (REMOTE && r.status >= 502) location.href = "/lanceur/"; })
      .catch(() => { $("#offline-banner").hidden = false; });
  };
}

/* ---- wiring ---- */
$("#read-all").addEventListener("click", () => {
  const panel = $("#history");
  panel.hidden = false;
  loadHistory().then(() => { const last = $("#transcript").lastElementChild; if (last) last.scrollIntoView({ block: "start" }); }).catch(() => {});
});
$("#as-nav").addEventListener("click", (e) => { const b = e.target.closest("[data-view]"); if (b) show(b.dataset.view); });
document.addEventListener("click", (e) => {
  const a = e.target.closest("[data-action]")?.dataset.action;
  if (a === "close-drawers") closeDrawers();
  if (a === "open-rail") { document.body.classList.add("rail-open"); $(".scrim").hidden = false; }
  if (a === "open-inspector") { document.body.classList.add("inspector-open"); $(".scrim").hidden = false; }
  if (a === "camera") deviceCamera();
  if (a === "remote") openRemote();
  if (a === "talk") {
    if (REMOTE) deviceTalk();
    else api("POST", "talk", {}).catch((err) => toast(err.message, "error"));
  }
  if (a === "history") { const panel = $("#history"); panel.hidden = !panel.hidden; if (!panel.hidden) loadHistory(); }
  const goto = e.target.closest("[data-goto]")?.dataset.goto;
  if (goto) show(goto);
});
/* ---- files joined to a message: paperclip, paste (Ctrl+V), drag and drop ---- */
const MAX_JOIN = 15 * 1024 * 1024;
const joined = []; // { file, id, url, state }
function renderJoined() {
  const list = $("#say-joined");
  list.hidden = !joined.length;
  list.replaceChildren(...joined.map((item) => h("li", { "data-state": item.state, title: item.file.name },
    item.url ? h("img", { src: item.url, alt: "" }) : null,
    h("span", {}, item.file.name || "image collée"),
    h("button", { type: "button", "aria-label": `Retirer ${item.file.name}`, onclick: () => unjoin(item) }, "×"))));
}
function unjoin(item) {
  const i = joined.indexOf(item);
  if (i >= 0) joined.splice(i, 1);
  if (item.url) URL.revokeObjectURL(item.url);
  renderJoined();
}
async function upload(item) {
  const name = item.file.name || `image-${Date.now()}.png`;
  const res = await fetch(`/api/assistant/attachments?name=${encodeURIComponent(name)}`, { method: "POST", credentials: "same-origin", headers: { "X-Spectre": "1", "Content-Type": "application/octet-stream" }, body: item.file });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${name} : ${data.error || `HTTP ${res.status}`}`);
  item.id = data.id;
}
function join(files) {
  for (const file of files) {
    if (!file) continue;
    if (file.size > MAX_JOIN) { toast(`${file.name} : trop gros (15 Mo maximum).`, "error"); continue; }
    if (joined.length >= 10) { toast("10 pièces jointes au plus par message.", "warn"); break; }
    const item = { file, id: null, url: file.type.startsWith("image/") ? URL.createObjectURL(file) : null, state: "sending" };
    joined.push(item);
    item.sending = upload(item).then(() => { item.state = "ready"; renderJoined(); }).catch((err) => { toast(err.message, "error", 7000); unjoin(item); });
  }
  renderJoined();
  $("#say").focus();
}
function clipboardFiles(e) { return [...(e.clipboardData?.items || [])].filter((i) => i.kind === "file").map((i) => i.getAsFile()).filter(Boolean); }
$("#say-file").addEventListener("change", (e) => { join([...e.target.files]); e.target.value = ""; });
$("#say").addEventListener("paste", (e) => { const files = clipboardFiles(e); if (files.length) { e.preventDefault(); join(files); } });
document.addEventListener("click", (e) => { if (e.target.closest('[data-action="say-attach"]')) $("#say-file").click(); });
{
  const zone = $("#view-talk"); const form = $("#say-form");
  zone.addEventListener("dragover", (e) => { if ([...e.dataTransfer.types].includes("Files")) { e.preventDefault(); form.classList.add("dropping"); } });
  zone.addEventListener("dragleave", (e) => { if (!zone.contains(e.relatedTarget)) form.classList.remove("dropping"); });
  zone.addEventListener("drop", (e) => { if (!e.dataTransfer.files.length) return; e.preventDefault(); form.classList.remove("dropping"); join([...e.dataTransfer.files]); });
}

$("#say-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#say"); const text = input.value.trim();
  if (!text && !joined.length) return;
  $("#send").disabled = true;
  try {
    await Promise.all(joined.map((item) => item.sending));
    const attachments = joined.filter((item) => item.id).map((item) => item.id);
    if (!text && !attachments.length) return;
    input.value = "";
    for (const item of joined.splice(0)) if (item.url) URL.revokeObjectURL(item.url);
    renderJoined();
    const { reply } = await api("POST", "chat", { text, attachments });
    speakHere(reply);
  } catch (err) { toast(err.message, "error"); }
  finally { $("#send").disabled = false; input.focus(); loadStatus(); }
});
$("#say").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !matchMedia("(pointer: coarse)").matches) { e.preventDefault(); $("#say-form").requestSubmit(); } });
$("#mission-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const goal = $("#mission-goal").value.trim(); if (!goal) return;
  try { const r = await api("POST", "missions", { goal, kind: $("#mission-kind").value, agent: $("#mission-agent").value }); toast(r.result); $("#mission-goal").value = ""; loadMissions(); }
  catch (err) { toast(err.message, "error"); }
});
let qTimer = 0;
$("#memory-q").addEventListener("input", () => { clearTimeout(qTimer); qTimer = setTimeout(loadFacts, 200); });

function drawContinuum() {
  // Same seeded charcoal continuum as the writing app, behind the presence band.
  const host = $(".continuum");
  let canvas = host.querySelector("canvas");
  if (!canvas) { canvas = h("canvas"); host.append(canvas); }
  const w = host.clientWidth || 1200, hgt = host.clientHeight || 188;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(w * dpr); canvas.height = Math.round(hgt * dpr);
  const ctx = canvas.getContext("2d");
  const light = document.documentElement.dataset.theme === "light";
  let seed = 11;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const base = light ? [226, 221, 208] : [23, 24, 27];
  const step = Math.max(1, Math.round(dpr));
  for (let x = 0; x < canvas.width; x += step) {
    const band = (rnd() - 0.5) * (light ? 10 : 9) + Math.sin(x / (canvas.width / 9)) * 3;
    const centre = 1 - Math.abs(x / canvas.width - 0.2) * 0.9;
    const k = light ? band - centre * 4 : band + centre * 10;
    ctx.fillStyle = `rgb(${base.map((c) => Math.max(0, Math.min(255, Math.round(c + k)))).join(",")})`;
    ctx.fillRect(x, 0, step, canvas.height);
  }
  ctx.globalAlpha = light ? 0.12 : 0.18;
  ctx.fillStyle = light ? "#000" : "#fff";
  for (let i = 0; i < 26; i++) ctx.fillRect(Math.round(rnd() * canvas.width), 0, 1, canvas.height);
  ctx.globalAlpha = 1;
}
let resizeTimer = 0;
addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(drawContinuum, 150); });

(async function boot() {
  drawContinuum();
  orb.spellWord(1.8);
  try {
    await loadStatus();
    await Promise.all([loadApprovals(), loadInitiatives()]);
    show(LOADERS[location.hash.slice(1)] ? location.hash.slice(1) : "talk");
    connect();
  } catch (err) {
    setState("off", `L'assistant n'est pas lancé ici (${err.message}). Démarre-le avec : uv run python -m spectre.assistant`);
  }
})();
setInterval(() => loadStatus().catch(() => {}), 60000);  // battery, counters
addEventListener("hashchange", () => { const v = location.hash.slice(1); if (LOADERS[v]) show(v); });
