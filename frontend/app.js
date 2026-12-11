/* FacilityAtlas frontend. No build step and no dependencies. All state is in `scenario`. */
"use strict";

const TABS = [["verdict", "Verdict"], ["visual", "Visual"], ["process", "Process"], ["facility", "Building"], ["inputs", "Inputs"], ["uncertainty", "Uncertainty"], ["rules", "Rules"], ["data", "Save and API"]];
const MODE_LABEL = { human: "Human", hybrid: "Assisted", robot: "Robot" };
const VERDICT_TAG = { workable: ["t-good", "✓"], risky: ["t-warn", "!"], unproven: ["t-serious", "?"], blocked: ["t-bad", "✕"] };
const TIER = { proven: ["t-good", "Proven"], pilot: ["t-warn", "Pilot"], research: ["t-serious", "Research"] };
const EVIDENCE = { sourced: ["t-good", "Sourced"], estimate: ["t-warn", "Estimate"], unknown: ["t-bad", "Unknown"] };
const RULE = { verified: ["t-good", "Verified"], excerpt: ["t-warn", "Excerpt only"], varies: ["t-warn", "Varies"], needs_check: ["t-serious", "Needs check"] };
const COST_COLORS = ["--s1", "--s2", "--s3", "--s4", "--s5", "--s6", "--s7"];
const STORE_KEY = "facilityatlas.scenario.v1";

let catalog = null, scenario = null, result = null, activeTab = "verdict", processPlan = null;
let ledgerQuery = "", ledgerEvidence = "all", ledgerEdited = false, ledgerLimit = 80;
let timer = null, controller = null;

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const safeUrl = (u) => (/^https?:\/\//i.test(u || "") ? u : "");
const tag = (pair, text) => `<span class="tag ${pair[0]}">${esc(text ?? pair[1])}</span>`;
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 32);
const unit = () => result?.pack.unit || "unit";
function money(v, digits) {
  if (v == null || !isFinite(v)) return "n/a";
  const abs = Math.abs(v);
  if (digits != null) return "$" + v.toFixed(digits);
  if (abs >= 1e6) return "$" + (v / 1e6).toFixed(abs >= 1e7 ? 1 : 2) + "M";
  if (abs >= 1e3) return "$" + Math.round(v / 1e3) + "k";
  return "$" + v.toFixed(2);
}
const num = (v, d = 0) => (v == null || !isFinite(v) ? "n/a" : Number(v).toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d }));
const band = (b, f) => `${f(b.p10)} to ${f(b.p90)}`;
const packDef = () => catalog.packs.find((p) => p.id === scenario.pack);

const SPACE_PROFILE_LABELS = {
  warehouse: "Warehouse (pallets, racks & docks)",
  commercial: "Commercial (kitchen, bar or shop)",
  service: "Human-contact service (care, clinic or salon)",
  domestic: "Domestic (home room or small studio)",
};
function blankScenario(packId) {
  const pack = catalog.packs.find((p) => p.id === packId) || catalog.packs[0];
  return { pack: pack.id, pack_meta: {}, facility: { ...pack.defaults.facility }, demand: { ...pack.defaults.demand }, disabled_steps: [], assignments: {}, overrides: {}, extra_products: [], extra_steps: [], settings: { trials: 200, seed: 42, rho: 0.5, min_trl: 7, design_utilisation: 0.75 } };
}
function saveLocal() { try { localStorage.setItem(STORE_KEY, JSON.stringify(scenario)); } catch (e) { /* Storage can be blocked. The page still works. */ } }
function loadInitial() {
  try {
    const match = location.hash.match(/^#s=(.+)$/);
    if (match) return JSON.parse(decodeURIComponent(escape(atob(match[1]))));
  } catch (e) { showError("That share link could not be read, so the default scenario was loaded."); }
  try { const raw = localStorage.getItem(STORE_KEY); if (raw) return JSON.parse(raw); } catch (e) { /* Use defaults. */ }
  return null;
}
function normalise(s) {
  const base = blankScenario(s && s.pack);
  if (!s || !catalog.packs.some((p) => p.id === s.pack)) return base;
  return { ...base, ...s, pack_meta: { ...(s.pack_meta || {}) }, facility: { ...base.facility, ...s.facility }, demand: { ...base.demand, ...s.demand }, settings: { ...base.settings, ...s.settings } };
}
function showError(msg) { const el = $("error"); el.hidden = !msg; el.textContent = msg || ""; }

function queueRun(delay = 450) { saveLocal(); clearTimeout(timer); $("status").textContent = "Updating"; timer = setTimeout(run, delay); }
async function run() {
  if (controller) controller.abort();
  const mine = (controller = new AbortController());
  $("status").textContent = "Simulating";
  try {
    const res = await fetch("api/simulate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(scenario), signal: mine.signal });
    const data = await res.json();
    if (mine !== controller) return;
    if (!res.ok && !result) { scenario = blankScenario(scenario.pack); syncHeader(); saveLocal(); showError("The saved scenario was invalid, so the defaults were loaded."); return run(); }
    if (!res.ok) { showError(data.error || "The simulation failed."); $("status").textContent = "Needs a fix"; return; }
    if (!/defaults were loaded|share link/.test($("error").textContent)) showError("");
    result = data;
    if (!result.plans.some((p) => p.id === processPlan)) processPlan = result.plans.some((p) => p.id === "custom") ? "custom" : result.recommended || "hybrid";
    $("status").textContent = `${num(result.settings.trials)} runs done`;
    render();
  } catch (e) {
    if (e.name !== "AbortError") { showError("Could not reach the simulator. Check the connection and try again."); $("status").textContent = "Offline"; }
  }
}

function render() { renderVerdict(); renderVisual(); renderProcess(); renderFacility(); renderInputs(); renderUncertainty(); renderRules(); renderData(); }

function renderVisual() {
  const plan = result.plans.find((p) => p.id === processPlan) || result.plans[0];
  if (window.FacilityVisuals) {
    window.FacilityVisuals.renderVisualView($("view-visual"), result, plan, {
      onSelectPlan: (id) => { processPlan = id; renderVisual(); renderProcess(); renderFacility(); },
      onAssign: (key, mode) => { scenario.assignments[key] = mode; processPlan = "custom"; queueRun(150); },
    });
  }
}

function headline() {
  const best = result.plans.find((p) => p.id === result.recommended);
  if (!best) return ["No plan works as configured", "Every plan is blocked or unproven with these inputs. Open Inputs to change the building, hours or demand."];
  const c = best.metrics.cost_per_unit;
  const u = unit();
  const human = result.plans.find((p) => p.id === "human");
  let detail = `Estimated ${money(c.p10)} to ${money(c.p90)} per ${u} in 8 of 10 simulated worlds.`;
  if (best.id !== "human" && best.prob_cheaper_than_humans != null) detail += ` It costs less than the humans-only plan in ${Math.round(best.prob_cheaper_than_humans * 100)}% of runs.`;
  if (best.id === "human") detail += " Automation does not pay at these wages and prices.";
  if (best.verdict.code === "risky") detail += " At least one step needs a pilot before you commit.";
  const same = best.id === "hybrid" && Math.abs(best.central.annual_cost - human.central.annual_cost) < 1;
  return [`${same ? "Humans only" : best.label} is the lowest-cost plan that can work, at about ${money(c.p50)} per ${u}`, detail];
}

function renderVerdict() {
  const [title, detail] = headline();
  const ev = result.evidence;
  const unsourced = ev.total - (ev.counts.sourced || 0);
  const cards = result.plans.map((p) => {
    const m = p.metrics;
    const t = VERDICT_TAG[p.verdict.code];
    return `<article class="card plan ${p.id === result.recommended ? "best" : ""}">
      <div class="plan-head"><h2>${esc(p.label)}</h2>${tag(t, `${t[1]} ${p.verdict.label}`)}</div>
      <div><div class="cost">${money(m.cost_per_unit.p50)} <small>per ${esc(unit())}</small></div><div class="range">Likely range ${band(m.cost_per_unit, money)}</div></div>
      <dl class="kv">
        <dt>Upfront investment</dt><dd>${band(m.capex, money)}</dd>
        <dt>Annual cost</dt><dd>${band(m.annual_cost, money)}</dd>
        <dt>Full-time staff</dt><dd>${band(m.fte, (x) => num(x))}</dd>
        <dt>Day's work finishes in</dt><dd>${band(m.makespan_h, (x) => num(x, 1))} h</dd>
        <dt>Finishes on time</dt><dd>${Math.round(p.on_time_prob * 100)}% of runs</dd>
        <dt>Product lost</dt><dd>${band(m.loss_pct, (x) => num(x, 1))}%</dd>
        <dt>Payback vs humans</dt><dd>${p.id === "human" ? "baseline" : p.payback_years == null ? "none" : num(p.payback_years, 1) + " years"}</dd>
        <dt>Bottleneck</dt><dd>${esc(p.bottleneck.name)}</dd>
      </dl>
      <ul class="reasons">${p.verdict.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
    </article>`;
  }).join("");
  const limits = result.pack.limits || [];
  const limitsHtml = limits.length ? `<div class="limits-box">
    <div class="limits-head"><strong>Process scope &amp; limits</strong>${result.pack.environment_type ? tag(["t-plain"], result.pack.environment_type) : ""}${result.pack.space_profile ? tag(["t-plain"], SPACE_PROFILE_LABELS[result.pack.space_profile] || result.pack.space_profile) : ""}${result.pack.source ? `<span class="meta">${esc(result.pack.source)}</span>` : ""}</div>
    <ul class="reasons">${limits.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
  </div>` : "";
  $("view-verdict").innerHTML = `
    <div class="bar-row"><div class="lede"><h1>${esc(title)}</h1><p>${esc(detail)}</p></div><button type="button" id="open-visual-btn">Explore 3D facility view →</button></div>
    <div class="notice"><strong>Treat this as a hypothesis.</strong> ${unsourced} of the ${ev.total} inputs are engineering estimates, not site measurements or vendor quotes. Replace the ones that matter most in Uncertainty.</div>
    ${limitsHtml}
    <div class="grid ${result.plans.length === 4 ? "g2" : "g3"}">${cards}</div>
    <div class="grid g2">
      <div class="card"><h2>Cost per ${esc(unit())}, with uncertainty</h2><p class="sub">Line spans P10 to P90. The dot is the median.</p>${rangeChart()}</div>
      <div class="card"><h2>Cost vs. schedule uncertainty frontier</h2><p class="sub">Paired P10 to P90 cost and makespan bands against the daily shift limit.</p>${window.FacilityVisuals ? window.FacilityVisuals.renderFrontierChart(result) : ""}</div>
    </div>
    <div class="card"><h2>Where the annual money goes</h2><p class="sub">At likely input values, so totals can differ from the medians.</p>${stackChart()}</div>
    <div class="card"><h2>What would change this answer most</h2><p class="sub">${esc(result.tornado.label)}: cost per ${esc(unit())} when one input group moves to its low or high value.</p>${tornadoChart()}</div>`;
  $("open-visual-btn").onclick = () => setTab("visual");
}

const isNarrow = () => innerWidth < 700;
function rangeChart() {
  const W = isNarrow() ? 340 : 560, rowH = 46, L = isNarrow() ? 112 : 124, R = 22, T = 8, plans = result.plans, H = T + rowH * plans.length + 26;
  const vals = plans.flatMap((p) => [p.metrics.cost_per_unit.p10, p.metrics.cost_per_unit.p90]);
  const max = Math.max(...vals) * 1.08, x = (v) => L + (v / max) * (W - L - R);
  const ticks = niceTicks(max, 4);
  let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Cost range by plan">`;
  ticks.forEach((t) => { s += `<line class="gridline" x1="${x(t)}" x2="${x(t)}" y1="${T}" y2="${H - 24}"/><text x="${x(t)}" y="${H - 6}" text-anchor="middle">${money(t)}</text>`; });
  plans.forEach((p, i) => {
    const b = p.metrics.cost_per_unit, y = T + rowH * i + rowH / 2;
    s += `<text class="strong" x="0" y="${y + 4}">${esc(p.label)}</text><line class="range-line" x1="${x(b.p10)}" x2="${x(b.p90)}" y1="${y}" y2="${y}"/><circle class="mid" cx="${x(b.p50)}" cy="${y}" r="6"/>`;
    s += `<rect class="hit" x="${L}" y="${y - rowH / 2}" width="${W - L - R}" height="${rowH}" data-tip="${esc(`${p.label}\nP10 ${money(b.p10)}\nMedian ${money(b.p50)}\nP90 ${money(b.p90)}`)}"/>`;
  });
  return s + "</svg>";
}
function niceTicks(max, count) {
  const raw = max / count, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((m) => m >= raw) || raw;
  const out = []; for (let v = 0; v <= max + 1e-9; v += step) out.push(+v.toFixed(6)); return out;
}
function stackChart() {
  const names = Object.keys(result.plans[0].breakdown), max = Math.max(...result.plans.map((p) => p.central.annual_cost));
  const rows = result.plans.map((p) => {
    const parts = names.map((n, i) => { const v = p.breakdown[n]; return v > 0 ? `<i style="width:${(100 * v) / max}%;background:var(${COST_COLORS[i]})" data-tip="${esc(`${p.label}\n${n}: ${money(v)} (${Math.round((100 * v) / p.central.annual_cost)}%)`)}"></i>` : ""; }).join("");
    return `<div class="stack-row"><span>${esc(p.label)}</span><div class="stack">${parts}</div><b>${money(p.central.annual_cost)}</b></div>`;
  }).join("");
  return rows + `<div class="legend">${names.map((n, i) => `<span><i style="background:var(${COST_COLORS[i]})"></i>${esc(n)}</span>`).join("")}</div>`;
}
function tornadoChart() {
  const narrow = isNarrow(), rows = result.tornado.rows.slice(0, 8), W = narrow ? 340 : 900, rowH = narrow ? 46 : 28, L = narrow ? 0 : 270, R = narrow ? 0 : 74, barY = narrow ? 23 : 5, textY = narrow ? 15 : 18, T = 6, H = T + rowH * rows.length + 22, c = rows[0].central;
  const lo = Math.min(...rows.flatMap((r) => [r.at_low, r.at_high])), hi = Math.max(...rows.flatMap((r) => [r.at_low, r.at_high]));
  const span = Math.max(hi - c, c - lo) * 1.05 || 1, x = (v) => L + ((v - (c - span)) / (2 * span)) * (W - L - R);
  let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Sensitivity of cost to input groups">`;
  rows.forEach((r, i) => {
    const y = T + rowH * i, a = Math.min(r.at_low, r.at_high), b = Math.max(r.at_low, r.at_high);
    s += `<text class="strong" x="0" y="${y + textY}">${esc(r.label)}</text>`;
    if (a < c) s += `<rect class="down" x="${x(a)}" y="${y + barY}" width="${Math.max(1, x(c) - x(a) - 1)}" height="16" rx="3"/>`;
    if (b > c) s += `<rect class="up" x="${x(c) + 1}" y="${y + barY}" width="${Math.max(1, x(b) - x(c) - 1)}" height="16" rx="3"/>`;
    s += `<text x="${W}" y="${y + textY}" text-anchor="end">±${money(r.swing / 2)}</text><rect class="hit" x="0" y="${y}" width="${W}" height="${rowH}" data-tip="${esc(`${r.label}\nInputs at low: ${money(r.at_low)}\nInputs at high: ${money(r.at_high)}`)}"/>`;
  });
  s += `<line class="centre" x1="${x(c)}" x2="${x(c)}" y1="${T}" y2="${H - 20}"/><text x="${x(c)}" y="${H - 4}" text-anchor="middle">At likely values ${money(c)}</text></svg>`;
  return s + `<div class="legend"><span><i style="background:var(--s1)"></i>Lowers cost</span><span><i style="background:var(--s2)"></i>Raises cost</span></div>`;
}

function renderProcess() {
  const plan = result.plans.find((p) => p.id === processPlan) || result.plans[0];
  const byKey = {}; plan.rows.forEach((r) => { byKey[`${r.step}:${r.product}`] = r; });
  const products = result.products;
  let phase = "", body = "";
  result.steps.forEach((step) => {
    if (step.phase !== phase) { phase = step.phase; body += `<tr class="phase"><td colspan="${products.length + 3}">${esc(phase)}</td></tr>`; }
    const rows = plan.rows.filter((r) => r.step === step.id);
    const cells = step.kind === "daily"
      ? `<td colspan="${products.length}">${cell(byKey[`${step.id}:*`], `${step.id}:*`)}</td>`
      : products.map((p) => `<td>${byKey[`${step.id}:${p.id}`] ? cell(byKey[`${step.id}:${p.id}`], `${step.id}:${p.id}`) : '<span class="meta">Not needed</span>'}</td>`).join("");
    const stations = [...new Map(rows.map((r) => [r.mode, r.stations])).values()].reduce((a, b) => a + b, 0);
    const util = Math.max(...rows.map((r) => r.utilisation));
    body += `<tr data-step-row="${esc(step.id)}"><td><strong>${esc(step.name)}</strong></td>${cells}<td class="num">${stations}</td><td class="num">${step.kind === "daily" ? "daily" : num(util) + "%"}</td></tr>`;
  });
  const buttons = result.plans.map((p) => `<button data-plan="${p.id}" aria-pressed="${p.id === plan.id}">${esc(p.label)}</button>`).join("");
  const notes = plan.rows.filter((r) => r.tier !== "proven");
  const ribbon = window.FacilityVisuals ? window.FacilityVisuals.renderProcessRibbon(result, plan) : "";
  $("view-process").innerHTML = `
    <div class="lede"><h1>Who does each step</h1><p>Choose any cell to reassign that step for that product. Your changes become a fourth plan, compared against the other three.</p></div>
    <div class="bar-row"><div class="seg" role="group" aria-label="Plan shown">${buttons}</div><button id="reset-plan" ${Object.keys(scenario.assignments).length ? "" : "disabled"}>Clear my changes</button></div>
    ${ribbon}
    <div class="table-wrap"><table><thead><tr><th>Step</th>${products.map((p) => `<th>${esc(p.name)}</th>`).join("")}<th class="num">Stations</th><th class="num">Busy</th></tr></thead><tbody>${body}</tbody></table></div>
    <div class="card"><h2>Process uncertainty in this plan</h2><p class="sub">Steps that are not yet proven at commercial scale.</p>${notes.length ? `<ul class="reasons">${notes.map((r) => `<li><strong>${esc(r.step_name)}${r.product !== "*" ? ", " + esc(r.product_name) : ""}:</strong> ${TIER[r.tier][1]} stage, TRL ${r.trl[0]} to ${r.trl[2]}. ${esc(r.note || "No specific note yet. Readiness is an estimate.")}</li>`).join("")}</ul>` : '<p class="meta">None flagged for this plan.</p>'}</div>`;
  $("view-process").querySelectorAll("[data-plan]").forEach((b) => b.onclick = () => { processPlan = b.dataset.plan; renderVisual(); renderProcess(); renderFacility(); });
  $("view-process").querySelectorAll("[data-jump-step]").forEach((b) => b.onclick = () => {
    const tr = $("view-process").querySelector(`tr[data-step-row="${b.dataset.jumpStep}"]`);
    if (tr) { tr.scrollIntoView({ behavior: "smooth", block: "center" }); tr.classList.remove("flash-row"); void tr.offsetWidth; tr.classList.add("flash-row"); }
  });
  $("view-process").querySelectorAll("select[data-key]").forEach((sel) => sel.onchange = () => { scenario.assignments[sel.dataset.key] = sel.value; processPlan = "custom"; queueRun(150); });
  $("reset-plan").onclick = () => { scenario.assignments = {}; processPlan = result.recommended || "hybrid"; queueRun(0); };
}
function cell(row, key) {
  const t = TIER[row.tier];
  const options = Object.entries(MODE_LABEL).map(([m, label]) => `<option value="${m}" ${m === row.mode ? "selected" : ""}>${label}</option>`).join("");
  return `<div class="cell"><select data-key="${esc(key)}" aria-label="${esc(row.step_name)} ${esc(row.product)}">${options}</select><span class="tag ${t[0]}" data-tip="${esc(`Readiness TRL ${row.trl[0]} to ${row.trl[2]}, central ${row.trl[1]}\n${row.evidence === "estimate" ? "Estimated, not measured" : row.evidence}`)}">${t[1]}</span></div>`;
}

function renderFacility() {
  const plan = result.plans.find((p) => p.id === processPlan) || result.plans[0], sp = plan.space, f = result.facility;
  const items = sp.zones.map((z, i) => ({ name: `${z.names.join(", ")} room`, area: z.area_m2, color: ["--s1", "--s7", "--s3", "--s6"][i % 4] }));
  items.push({ name: "Process floor", area: sp.process_m2, color: "--s2" }, { name: "Docks and staging", area: sp.dock_m2, color: "--s4", dark: true });
  const used = items.reduce((a, b) => a + b.area, 0);
  if (sp.floor_m2 > used) items.push({ name: "Free space", area: sp.floor_m2 - used, color: "--surface-2", dark: true });
  const W = isNarrow() ? 340 : 760, H = Math.max(170, Math.min(260, (W * f.width_m) / f.length_m)), scale = Math.max(used, sp.floor_m2);
  let x = 0, rects = "";
  items.forEach((it) => {
    const w = (it.area / scale) * W;
    rects += `<rect x="${x}" y="0" width="${w}" height="${H}" style="fill:var(${it.color})" data-tip="${esc(`${it.name}\n${num(it.area)} m²`)}"/>`;
    if (w > 22 && `${it.name} · ${num(it.area)} m²`.length * 6.6 < H) rects += `<text class="${it.dark ? "dark" : ""}" transform="translate(${x + w / 2 + 4},${H / 2}) rotate(-90)" text-anchor="middle">${esc(it.name)} · ${num(it.area)} m²</text>`;
    x += w;
  });
  const conflicts = sp.conflicts.map((c) => `<li>${esc(c.reason)}.</li>`).join("");
  const zoneCards = sp.zones.map((z) => `<tr><td><strong>${esc(z.names.join(", "))}</strong></td><td>${z.temp_c[0]} to ${z.temp_c[1]} °C</td><td class="num">${num(z.pallets, 1)}</td><td class="num">${num(z.positions)}</td><td class="num">${num(z.area_m2)} m²</td><td>${tag(RULE[z.status])}</td></tr>`).join("");
  const sources = result.products.map((p) => { const st = p.storage, url = safeUrl(st.source); return `<li><strong>${esc(p.name)}:</strong> ${esc(st.note)} ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Source</a>` : ""}</li>`; }).join("");
  const blueprint = window.FacilityVisuals ? window.FacilityVisuals.renderBuildingBlueprintSVG(result, plan) : `<svg class="plan-svg chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Floor area by use">${rects}</svg>`;
  const elevation = window.FacilityVisuals ? window.FacilityVisuals.renderElevationSVG(result, plan) : "";
  const storageHeading = sp.storage_label || "Storage rooms required";
  const storageBody = sp.zones.length
    ? `<div class="table-wrap"><table><thead><tr><th>Holds</th><th>Temperature</th><th class="num">Units/Pallets</th><th class="num">Positions</th><th class="num">Area</th><th>Status</th></tr></thead><tbody>${zoneCards}</tbody></table></div>`
    : `<p class="meta">No dedicated storage rooms allocated (storage buffer is 0 days for this ${esc(sp.profile || "space")} profile).</p>`;
  $("view-facility").innerHTML = `
    <div class="bar-row"><div class="lede"><h1>${sp.fits ? `Fits the ${num(f.length_m)} × ${num(f.width_m)} × ${num(f.height_m)} m space, using ${num(sp.use_pct)}% of the floor` : `Does not fit: needs ${num(sp.required_m2)} m² of ${num(sp.floor_m2)} m²`}</h1><p>Space for ${esc(plan.label)} (${esc(SPACE_PROFILE_LABELS[sp.profile] || sp.profile || "warehouse")}). Change the plan in Visual or Process and dimensions or profile in Inputs.</p></div><button type="button" id="fac-open-visual">Open in 3D Visual →</button></div>
    <div class="grid g2">
      <div class="card"><h2>Schematic floor blueprint</h2><p class="sub">True-to-scale zones and pooled station bays (travel and conveyor layout are not modelled).</p>${blueprint}</div>
      <div class="card"><h2>Clear height &amp; vertical envelope</h2><p class="sub">${num(f.height_m, 1)} m clear height${sp.zones.length ? ` with ${sp.rack_levels} storage level${sp.rack_levels === 1 ? "" : "s"}` : " (open floor, no pallet racking)"}.</p>${elevation}</div>
    </div>
    <div class="grid g2">
      <div class="card"><h2>${esc(storageHeading)}</h2><p class="sub">${sp.zones.length} separate zone${sp.zones.length === 1 ? "" : "s"}${sp.zones.length ? ` at ${sp.rack_levels} level${sp.rack_levels === 1 ? "" : "s"}` : ""}.</p>${storageBody}</div>
      <div class="card"><h2>Why items are separated</h2><p class="sub">Hard constraints from temperature and ethylene.</p>${conflicts ? `<ul class="reasons">${conflicts}</ul>` : '<p class="meta">No conflicts between these streams.</p>'}</div>
    </div>
    <div class="card"><h2>Storage evidence</h2><ul class="reasons">${sources}</ul></div>`;
  $("fac-open-visual").onclick = () => setTab("visual");
}

function field(label, attr, value, extra = "") { return `<label>${esc(label)}<input ${attr} value="${esc(value)}" ${extra}></label>`; }
function renderInputs() {
  const f = scenario.facility, st = scenario.settings, products = allProducts(), steps = allSteps(), def = packDef();
  const meta = scenario.pack_meta || {};
  const curName = meta.name || def.name;
  const curUnit = meta.unit || def.unit;
  const curProfile = meta.space_profile || def.space_profile || "warehouse";
  const productRows = products.map((p) => `<tr><td><strong>${esc(p.name)}</strong>${p.custom ? ` ${tag(EVIDENCE.unknown, "Added")}` : ""}</td><td class="num"><input class="mini" type="number" min="0" step="any" data-demand="${esc(p.id)}" aria-label="Daily ${esc(p.name)}" value="${esc(scenario.demand[p.id] ?? 0)}"></td><td>${p.storage.temp_c[0]} to ${p.storage.temp_c[1]} °C</td><td>${p.custom ? `<button data-remove-product="${esc(p.id)}">Remove</button>` : ""}</td></tr>`).join("");
  const routing = steps.filter((s) => s.kind !== "daily").map((s) => `<tr><td>${esc(s.name)}</td>${products.map((p) => `<td><input type="checkbox" aria-label="${esc(s.name)} for ${esc(p.name)}" data-route="${esc(s.id)}|${esc(p.id)}" ${routeHas(s, p.id) ? "checked" : ""}></td>`).join("")}<td><input type="checkbox" aria-label="Enable ${esc(s.name)}" data-enable="${esc(s.id)}" ${scenario.disabled_steps.includes(s.id) ? "" : "checked"}></td><td>${s.custom ? `<button data-remove-step="${esc(s.id)}">Remove</button>` : ""}</td></tr>`).join("");
  const stepOptions = steps.filter((s) => s.kind !== "daily").map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("");
  const raTasks = catalog.robotatlas_tasks || [];
  const raByWf = new Map();
  raTasks.forEach((t) => { if (!raByWf.has(t.workflow_name)) raByWf.set(t.workflow_name, []); raByWf.get(t.workflow_name).push(t); });
  const raOptions = [...raByWf.entries()].map(([wf, list]) => `<optgroup label="${esc(wf)}">${list.map((t) => `<option value="${esc(t.id)}">${esc(t.name)} (tech ${t.ra_scores.tech} · risk ${t.ra_scores.risk})</option>`).join("")}</optgroup>`).join("");
  const keepFocus = document.activeElement?.closest?.("#view-inputs") ? document.activeElement.getAttribute("data-f") || document.activeElement.getAttribute("data-s") || document.activeElement.getAttribute("data-demand") || document.activeElement.getAttribute("data-meta") : null;
  $("view-inputs").innerHTML = `
    <div class="bar-row"><div class="lede"><h1>Define any operation</h1><p>Shape any physical process inside a bounded space. Rename the operation, change its unit or space profile, or import steps directly from the 58-task RobotAtlas library.</p></div>${scenario.pack !== "custom_process" && catalog.packs.some((p) => p.id === "custom_process") ? `<button type="button" id="start-custom">Start blank custom process</button>` : ""}</div>
    <div class="card"><h2>Process identity &amp; space profile</h2><p class="sub">Controls how floor space, storage, and the 3D schematic behave for this process.</p><div class="form">
      ${field("Operation name", 'type="text" maxlength="80" data-meta="name"', curName)}
      ${field("Output unit", 'type="text" maxlength="24" data-meta="unit"', curUnit)}
      <label>Space profile<select data-meta="space_profile">${Object.entries(SPACE_PROFILE_LABELS).map(([k, v]) => `<option value="${k}" ${k === curProfile ? "selected" : ""}>${esc(v)}</option>`).join("")}</select></label>
    </div></div>
    <div class="grid g2">
      <div class="card"><h2>Building and schedule</h2><p class="sub">The volume and operating hours all plans must fit inside.</p><div class="form">
        ${field("Length (m)", 'type="number" min="1" step="any" data-f="length_m"', f.length_m)}${field("Width (m)", 'type="number" min="1" step="any" data-f="width_m"', f.width_m)}${field("Clear height (m)", 'type="number" min="2" step="any" data-f="height_m"', f.height_m)}
        ${field("Shifts per day", 'type="number" min="1" max="3" step="1" data-f="shifts"', f.shifts)}${field("Hours per shift", 'type="number" min="0.5" max="12" step="0.5" data-f="hours_per_shift"', f.hours_per_shift)}${field("Days per year", 'type="number" min="1" max="366" step="1" data-f="days_per_year"', f.days_per_year)}
        ${field("Arrival window (h)", 'type="number" min="0" step="0.5" data-f="arrival_window_h"', f.arrival_window_h)}${field("Storage buffer (days)", 'type="number" min="0" step="0.5" data-f="buffer_days"', f.buffer_days)}
      </div></div>
      <div class="card"><h2>Model settings</h2><p class="sub">How strictly plans are designed and judged.</p><div class="form">
        ${field("Monte Carlo runs", 'type="number" min="20" max="1000" step="10" data-s="trials"', st.trials)}${field("Random seed", 'type="number" step="1" data-s="seed"', st.seed)}
        ${field("Lowest readiness for mix (TRL)", 'type="number" min="1" max="9" step="1" data-s="min_trl"', st.min_trl)}${field("Design utilisation (0.4 to 0.98)", 'type="number" min="0.4" max="0.98" step="0.01" data-s="design_utilisation"', st.design_utilisation)}
        ${field("Shared uncertainty (0 to 0.95)", 'type="number" min="0" max="0.95" step="0.05" data-s="rho"', st.rho)}
      </div></div>
    </div>
    <div class="card"><h2>Work-streams / products and daily volume</h2><p class="sub">Set volume to 0 to leave a stream out. Temperature bands only apply when storage buffer &gt; 0.</p><div class="table-wrap"><table><thead><tr><th>Stream / Product</th><th class="num">${esc(curUnit)} per day</th><th>Holding band</th><th></th></tr></thead><tbody>${productRows}</tbody></table></div>
      <h3 style="margin:14px 0 8px">Add a work-stream or product</h3><form id="add-product" class="form">
        <label>Name<input name="name" required maxlength="40" placeholder="Custom order"></label><label>Per day<input name="qty" type="number" min="1" step="any" required value="200"></label><label>Value low<input name="v0" type="number" min="0" step="any" required value="5"></label><label>Value likely<input name="v1" type="number" min="0" step="any" required value="12"></label><label>Value high<input name="v2" type="number" min="0" step="any" required value="25"></label><label>Min °C<input name="t0" type="number" step="any" required value="10"></label><label>Max °C<input name="t1" type="number" step="any" required value="25"></label>
        <label class="check"><input name="prod" type="checkbox"> Produces ethylene</label><label class="check"><input name="sens" type="checkbox"> Ethylene sensitive</label><button class="primary">Add stream</button></form></div>
    <div class="card"><h2>Process steps and routing</h2><p class="sub">Tick which streams pass through each step. Untick Enabled to remove a step.</p><div class="table-wrap"><table><thead><tr><th>Step</th>${products.map((p) => `<th>${esc(p.name)}</th>`).join("")}<th>Enabled</th><th></th></tr></thead><tbody>${routing}</tbody></table></div>
      ${raTasks.length ? `<h3 style="margin:14px 0 8px">Import a step from RobotAtlas (${raTasks.length} tasks)</h3>
      <form id="add-ra-step" class="form">
        <label style="grid-column:span 2">RobotAtlas task<select name="task_id" id="ra-task-select">${raOptions}</select></label>
        <label>Insert after<select name="after">${stepOptions}</select></label>
        <label>Phase override (optional)<input name="phase" maxlength="20" placeholder="Keep default"></label>
        <button class="primary">Import RobotAtlas step</button>
      </form><div id="ra-task-preview" class="ra-preview"></div>` : ""}
      <h3 style="margin:14px 0 8px">Add a custom step</h3><form id="add-step" class="form"><label>Name<input name="name" required maxlength="50" placeholder="Inspect"></label><label>Phase<input name="phase" required maxlength="20" value="Process"></label><label>Insert after<select name="after">${stepOptions}</select></label><label>Copy estimates from<select name="from">${stepOptions}</select></label><button class="primary">Add step</button></form></div>`;
  const root = $("view-inputs");
  if ($("start-custom")) $("start-custom").onclick = () => { scenario = blankScenario("custom_process"); syncHeader(); processPlan = null; queueRun(0); };
  root.querySelectorAll("[data-meta]").forEach((el) => el.onchange = () => {
    scenario.pack_meta = scenario.pack_meta || {};
    const v = el.value.trim();
    if (v) scenario.pack_meta[el.dataset.meta] = v; else delete scenario.pack_meta[el.dataset.meta];
    queueRun();
  });
  root.querySelectorAll("[data-f]").forEach((el) => el.onchange = () => { const v = Number(el.value); if (el.value !== "" && isFinite(v)) { scenario.facility[el.dataset.f] = v; queueRun(); } });
  root.querySelectorAll("[data-s]").forEach((el) => el.onchange = () => { const v = Number(el.value); if (el.value !== "" && isFinite(v)) { scenario.settings[el.dataset.s] = v; queueRun(); } });
  root.querySelectorAll("[data-demand]").forEach((el) => el.onchange = () => { const v = Number(el.value); if (el.value !== "" && v >= 0) { scenario.demand[el.dataset.demand] = v; queueRun(); } });
  root.querySelectorAll("[data-route]").forEach((el) => el.onchange = () => setRoute(...el.dataset.route.split("|"), el.checked));
  root.querySelectorAll("[data-enable]").forEach((el) => el.onchange = () => { const id = el.dataset.enable; scenario.disabled_steps = scenario.disabled_steps.filter((x) => x !== id); if (!el.checked) scenario.disabled_steps.push(id); clearAssignments(id); queueRun(); });
  root.querySelectorAll("[data-remove-product]").forEach((b) => b.onclick = () => removeProduct(b.dataset.removeProduct));
  root.querySelectorAll("[data-remove-step]").forEach((b) => b.onclick = () => removeStep(b.dataset.removeStep));
  $("add-product").onsubmit = addProduct;
  $("add-step").onsubmit = addStep;
  if ($("add-ra-step")) {
    const updatePreview = () => {
      const t = raTasks.find((x) => x.id === $("ra-task-select").value);
      if (t) $("ra-task-preview").textContent = `${t.workflow_name} · Tech ${t.ra_scores.tech}/100, Risk ${t.ra_scores.risk}/100, RAI ${t.ra_scores.rai}/100 (${t.ra_scores.liability}) · Robot TRL ${t.options.robot.trl[0]}–${t.options.robot.trl[2]} · ${t.ra_scores.best_approach}`;
    };
    $("ra-task-select").onchange = updatePreview;
    updatePreview();
    $("add-ra-step").onsubmit = addRobotAtlasStep;
  }
  if (keepFocus) root.querySelector(`[data-f="${keepFocus}"],[data-s="${keepFocus}"],[data-demand="${keepFocus}"],[data-meta="${keepFocus}"]`)?.focus();
}
function allProducts() { const def = packDef(); return [...def.products, ...scenario.extra_products.map((p) => ({ ...p, custom: true }))]; }
function allSteps() {
  const out = packDef().steps.map((s) => ({ ...s }));
  scenario.extra_steps.forEach((s) => { const i = out.findIndex((x) => x.id === s.after); out.splice(i >= 0 ? i + 1 : out.length, 0, { ...s, custom: true }); });
  return out.map((s) => { const o = scenario.overrides[`steps.${s.id}.products`]; return o ? { ...s, products: o } : s; });
}
const routeHas = (step, pid) => step.products === "*" || step.products.includes(pid);
function setRoute(stepId, pid, on) {
  const step = allSteps().find((s) => s.id === stepId), ids = allProducts().map((p) => p.id);
  let list = step.products === "*" ? [...ids] : [...step.products];
  list = on ? [...new Set([...list, pid])] : list.filter((x) => x !== pid);
  if (!list.length) { showError("A step needs at least one product. Untick Enabled to remove the step instead."); renderInputs(); return; }
  const key = `steps.${stepId}.products`;
  if (step.custom) { scenario.extra_steps.find((s) => s.id === stepId).products = list; delete scenario.overrides[key]; }
  else scenario.overrides[key] = list;
  delete scenario.assignments[`${stepId}:${pid}`];
  queueRun();
}
function clearAssignments(stepId) { Object.keys(scenario.assignments).forEach((k) => { if (k.startsWith(stepId + ":")) delete scenario.assignments[k]; }); }
function uniqueId(base, taken) { let id = base || "item", n = 2; while (taken.includes(id)) id = `${base}_${n++}`; return id; }
function addProduct(ev) {
  ev.preventDefault();
  const d = new FormData(ev.target), v = ["v0", "v1", "v2"].map((k) => Number(d.get(k))), t = [Number(d.get("t0")), Number(d.get("t1"))];
  if (!(v[0] <= v[1] && v[1] <= v[2])) return showError("Product value needs low ≤ likely ≤ high.");
  if (t[0] > t[1]) return showError("Minimum temperature must not exceed maximum.");
  const name = String(d.get("name")).trim(), id = uniqueId(slug(name), allProducts().map((p) => p.id));
  scenario.extra_products.push({ id, name, value_per_unit: v, ev: "unknown", storage: { temp_c: t, ethylene_producer: d.has("prod"), ethylene_sensitive: d.has("sens"), status: "needs_check", note: "Added by you. Confirm storage conditions before relying on them." } });
  scenario.demand[id] = Number(d.get("qty"));
  showError(""); queueRun(0);
}
function addStep(ev) {
  ev.preventDefault();
  const d = new FormData(ev.target), name = String(d.get("name")).trim(), id = uniqueId(slug(name), allSteps().map((s) => s.id));
  const from = allSteps().find((s) => s.id === d.get("from"));
  const copy = JSON.parse(JSON.stringify({ options: from.options, changeover_min: from.changeover_min || 0 }));
  Object.values(copy.options).forEach((o) => { o.ev = "unknown"; o.note = `Copied from "${from.name}". Replace with real estimates.`; });
  scenario.extra_steps.push({ id, name, phase: String(d.get("phase")).trim() || "Process", products: "*", after: d.get("after"), ...copy });
  showError(""); queueRun(0);
}
function addRobotAtlasStep(ev) {
  ev.preventDefault();
  const d = new FormData(ev.target);
  const task = (catalog.robotatlas_tasks || []).find((t) => t.id === d.get("task_id"));
  if (!task) return;
  const id = uniqueId(slug(task.name), allSteps().map((s) => s.id));
  const opts = JSON.parse(JSON.stringify(task.options));
  scenario.extra_steps.push({
    id,
    name: task.name,
    phase: String(d.get("phase") || "").trim() || task.phase || "Process",
    products: "*",
    after: d.get("after"),
    changeover_min: task.changeover_min || 3,
    options: opts,
  });
  showError(""); queueRun(0);
}
function removeProduct(id) {
  scenario.extra_products = scenario.extra_products.filter((p) => p.id !== id); delete scenario.demand[id];
  Object.keys(scenario.assignments).forEach((k) => { if (k.endsWith(":" + id)) delete scenario.assignments[k]; });
  Object.keys(scenario.overrides).forEach((k) => { if (k.startsWith(`products.${id}.`)) delete scenario.overrides[k]; else if (Array.isArray(scenario.overrides[k]) && k.endsWith(".products")) scenario.overrides[k] = scenario.overrides[k].filter((x) => x !== id); });
  scenario.extra_steps.forEach((s) => { if (Array.isArray(s.products)) s.products = s.products.filter((x) => x !== id); });
  queueRun(0);
}
function removeStep(id) {
  scenario.extra_steps = scenario.extra_steps.filter((s) => s.id !== id); scenario.disabled_steps = scenario.disabled_steps.filter((x) => x !== id); clearAssignments(id);
  Object.keys(scenario.overrides).forEach((k) => { if (k.startsWith(`steps.${id}.`)) delete scenario.overrides[k]; });
  scenario.extra_steps.forEach((s) => { if (s.after === id) s.after = null; });
  queueRun(0);
}

function renderUncertainty() {
  const ev = result.evidence, root = $("view-uncertainty"), hadSearch = document.activeElement?.id === "ledger-search";
  const cursor = hadSearch ? document.activeElement.selectionStart : 0;
  const segs = Object.entries(EVIDENCE).map(([k, t]) => [k, ev.counts[k] || 0, t]);
  const colors = { sourced: "--good", estimate: "--s4", unknown: "--bad" };
  const q = ledgerQuery.toLowerCase();
  const filtered = result.ledger.filter((r) => (ledgerEvidence === "all" || r.evidence === ledgerEvidence) && (!ledgerEdited || r.path in scenario.overrides || (r.path.endsWith(".v") && r.path in scenario.overrides)) && (!q || `${r.path} ${r.label}`.toLowerCase().includes(q)));
  const shown = filtered.slice(0, ledgerLimit);
  const rows = shown.map((r) => {
    const edited = r.path in scenario.overrides, url = safeUrl(r.source);
    return `<tr class="${edited ? "edited" : ""}"><td><strong>${esc(friendly(r))}</strong><div class="path">${esc(r.path)}</div>${r.note ? `<div class="meta">${esc(r.note)}</div>` : ""}</td>
      ${[0, 1, 2].map((i) => `<td class="num"><input class="mini" type="number" step="any" data-path="${esc(r.path)}" data-i="${i}" aria-label="${["Low", "Likely", "High"][i]} ${esc(r.path)}" value="${esc([r.low, r.mode, r.high][i])}"></td>`).join("")}
      <td>${tag(EVIDENCE[r.evidence] || EVIDENCE.unknown)}${url ? ` <a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Source</a>` : ""}</td><td>${edited ? `<button data-reset="${esc(r.path)}">Reset</button>` : ""}</td></tr>`;
  }).join("");
  root.innerHTML = `
    <div class="lede"><h1>${ev.counts.sourced || 0} of ${ev.total} inputs are sourced</h1><p>Every number is a low, likely and high range. Editing one reruns all plans. Start with the input groups at the top of the Verdict sensitivity chart.</p></div>
    <div class="card"><h2>Evidence behind the model</h2><div class="evbar">${segs.map(([k, n]) => n ? `<i style="flex:${n};background:var(${colors[k]})" data-tip="${EVIDENCE[k][1]}: ${n}"></i>` : "").join("")}</div>
      <div class="legend">${segs.map(([k, n]) => `<span><i style="background:var(${colors[k]})"></i>${EVIDENCE[k][1]} ${n}: ${esc(catalog.evidence_classes[k])}</span>`).join("")}</div></div>
    <div class="filters"><input id="ledger-search" type="search" placeholder="Search, for example robot rate or wage" aria-label="Search inputs" value="${esc(ledgerQuery)}">
      <select id="ledger-ev" aria-label="Filter by evidence"><option value="all">All evidence</option>${Object.entries(EVIDENCE).map(([k, t]) => `<option value="${k}" ${ledgerEvidence === k ? "selected" : ""}>${t[1]}</option>`).join("")}</select>
      <label class="check" style="display:flex;gap:6px;align-items:center"><input id="ledger-edited" type="checkbox" ${ledgerEdited ? "checked" : ""}> Edited only</label><span class="meta">${filtered.length} inputs</span></div>
    <div class="table-wrap"><table><thead><tr><th>Input</th><th class="num">Low</th><th class="num">Likely</th><th class="num">High</th><th>Evidence</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="6">No inputs match.</td></tr>'}</tbody></table></div>
    ${filtered.length > shown.length ? `<div><button id="ledger-more">Show ${Math.min(80, filtered.length - shown.length)} more</button></div>` : ""}`;
  $("ledger-search").oninput = (e) => { ledgerQuery = e.target.value; ledgerLimit = 80; renderUncertainty(); };
  $("ledger-ev").onchange = (e) => { ledgerEvidence = e.target.value; ledgerLimit = 80; renderUncertainty(); };
  $("ledger-edited").onchange = (e) => { ledgerEdited = e.target.checked; ledgerLimit = 80; renderUncertainty(); };
  if ($("ledger-more")) $("ledger-more").onclick = () => { ledgerLimit += 80; renderUncertainty(); };
  root.querySelectorAll("input[data-path]").forEach((el) => el.onchange = () => editLedger(el));
  root.querySelectorAll("[data-reset]").forEach((b) => b.onclick = () => { delete scenario.overrides[b.dataset.reset]; queueRun(0); });
  if (hadSearch) { const s = $("ledger-search"); s.focus(); s.setSelectionRange(cursor, cursor); }
}
function friendly(r) {
  const p = r.path.split("."), field = { rate: "Work rate per station", capex: "Equipment price", damage_pct: "Damage %", trl: "Readiness (TRL)", hours: "Hours per day", value_per_unit: "Value per unit" }[p[p.length - 1]];
  if (p[0] === "steps") {
    const step = allSteps().find((s) => s.id === p[1]), byProduct = p[2] === "overrides";
    const mode = MODE_LABEL[byProduct ? p[4] : p[3]] || "";
    return `${step?.name || p[1]}${byProduct ? ` (${p[3]})` : ""}, ${mode}: ${field || p[p.length - 1]}`;
  }
  if (p[0] === "products") return `${r.label}: ${field || p[p.length - 1]}`;
  return r.label || r.path;
}
function editLedger(el) {
  const row = result.ledger.find((r) => r.path === el.dataset.path);
  const current = el.closest("tr").querySelectorAll("input[data-path]"), value = [...current].map((x) => Number(x.value));
  if (value.some((x) => !isFinite(x))) return showError("Enter numbers for low, likely and high.");
  if (!(value[0] <= value[1] && value[1] <= value[2])) return showError(`${friendly(row)}: needs low ≤ likely ≤ high.`);
  showError(""); scenario.overrides[el.dataset.path] = value; queueRun();
}

function renderRules() {
  const planName = (id) => result.plans.find((p) => p.id === id)?.label || id;
  const counts = result.rules.reduce((a, r) => { a[r.status] = (a[r.status] || 0) + 1; return a; }, {});
  const items = result.rules.map((r) => { const url = safeUrl(r.source); return `<article class="card rule"><div class="rule-head"><h2>${esc(r.title)}</h2>${tag(RULE[r.status])}</div><p>${esc(r.effect)}</p><p class="meta">Applies to: ${r.applies_to.map(planName).map(esc).join(", ")}.${r.checked ? ` Checked ${esc(r.checked)}.` : " Not yet checked against a primary source."} ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Source</a>` : ""}</p></article>`; }).join("");
  $("view-rules").innerHTML = `<div class="lede"><h1>${result.rules.length} rules may apply here</h1><p>${counts.verified || 0} fully checked, ${counts.excerpt || 0} seen only as a source excerpt, ${counts.varies || 0} that vary by site or state, ${counts.needs_check || 0} still to confirm. This is a checklist for your advisers, not legal advice.</p></div><div class="grid g2">${items}</div>`;
}

function renderData() {
  const compact = JSON.stringify(scenario, null, 1);
  $("view-data").innerHTML = `
    <div class="lede"><h1>Save, share or drive this by API</h1><p>Your scenario stays in this browser. The server keeps nothing.</p></div>
    <div class="grid g2">
      <div class="card"><h2>This scenario</h2><p class="sub">Copy the link or download the JSON. Anyone with the link can see these inputs.</p><div class="actions"><button id="copy-link">Copy share link</button><button id="download">Download JSON</button><button id="reset-all">Reset to pack defaults</button></div><p id="data-msg" class="meta" style="margin-top:8px" role="status"></p></div>
      <div class="card"><h2>Import a scenario</h2><p class="sub">Paste scenario JSON.</p><textarea id="import-text" aria-label="Scenario JSON">${esc(compact)}</textarea><div class="actions" style="margin-top:8px"><button class="primary" id="import">Apply JSON</button></div></div>
    </div>
    <div class="card"><h2>API</h2><p class="sub">POST any scenario. Omitted fields use the pack defaults.</p><pre>curl -X POST ${esc(location.origin)}/api/simulate \\
  -H 'Content-Type: application/json' \\
  -d '{"pack":"${esc(scenario.pack)}","facility":{"region":"${esc(scenario.facility.region)}"},"settings":{"trials":200}}'</pre></div>`;
  $("copy-link").onclick = async () => {
    const link = `${location.origin}${location.pathname}#s=${btoa(unescape(encodeURIComponent(JSON.stringify(scenario))))}`;
    try { await navigator.clipboard.writeText(link); $("data-msg").textContent = "Link copied."; } catch (e) { $("import-text").value = link; $("data-msg").textContent = "Copying was blocked. The link is in the box on the right."; }
  };
  $("download").onclick = () => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([JSON.stringify(scenario, null, 2)], { type: "application/json" })); a.download = `facilityatlas-${scenario.pack}.json`; a.click(); URL.revokeObjectURL(a.href); };
  $("reset-all").onclick = () => { if (confirm("Reset all inputs for this operation?")) { scenario = blankScenario(scenario.pack); syncHeader(); processPlan = null; queueRun(0); } };
  $("import").onclick = () => {
    try { const parsed = JSON.parse($("import-text").value); if (!catalog.packs.some((p) => p.id === parsed.pack)) throw new Error("unknown pack"); scenario = normalise(parsed); syncHeader(); processPlan = null; showError(""); queueRun(0); }
    catch (e) { showError("That JSON could not be applied: " + e.message); }
  };
}

function syncHeader() { $("pack").value = scenario.pack; $("region").value = scenario.facility.region; }
function setTab(id) {
  activeTab = id;
  TABS.forEach(([t]) => { $(`view-${t}`).hidden = t !== id; $(`tab-${t}`).setAttribute("aria-selected", t === id); $(`tab-${t}`).tabIndex = t === id ? 0 : -1; });
  try { localStorage.setItem("facilityatlas.tab", id); } catch (e) { /* Optional convenience. */ }
  if (id === "visual") requestAnimationFrame(() => window.FacilityVisuals?.onTabVisible?.());
}
function initTooltips() {
  const tip = $("tip");
  document.addEventListener("pointermove", (e) => {
    const t = e.target.closest?.("[data-tip]");
    if (!t) { tip.hidden = true; return; }
    tip.textContent = t.dataset.tip; tip.hidden = false;
    const r = tip.getBoundingClientRect();
    tip.style.left = Math.max(6, Math.min(innerWidth - r.width - 6, e.clientX + 12)) + "px";
    tip.style.top = Math.max(6, e.clientY - r.height - 10) + "px";
  });
  document.addEventListener("pointerleave", () => { tip.hidden = true; });
}

async function init() {
  $("tabs").innerHTML = TABS.map(([id, label]) => `<button role="tab" id="tab-${id}" aria-controls="view-${id}">${label}</button>`).join("");
  TABS.forEach(([id]) => { $(`tab-${id}`).onclick = () => setTab(id); });
  $("tabs").addEventListener("keydown", (e) => {
    if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
    const i = TABS.findIndex(([t]) => t === activeTab), next = TABS[(i + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length][0];
    setTab(next); $(`tab-${next}`).focus();
  });
  initTooltips();
  let wasNarrow = isNarrow();
  addEventListener("resize", () => {
    if (isNarrow() !== wasNarrow) { wasNarrow = isNarrow(); if (result) { renderVerdict(); renderFacility(); } }
    if (activeTab === "visual") window.FacilityVisuals?.onTabVisible?.();
  });
  try {
    catalog = await (await fetch("api/packs")).json();
  } catch (e) { showError("Could not load the catalog."); $("status").textContent = "Offline"; return; }
  const packGroups = new Map();
  catalog.packs.forEach((p) => {
    const cat = p.category || "Logistics & Warehouse";
    if (!packGroups.has(cat)) packGroups.set(cat, []);
    packGroups.get(cat).push(p);
  });
  const orderedCats = [...packGroups.keys()].sort((a, b) => {
    const rank = (c) => (c.startsWith("Logistics") ? 0 : c.startsWith("RobotAtlas") ? 1 : 2);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  $("pack").innerHTML = orderedCats.map((cat) => `<optgroup label="${esc(cat)}">${packGroups.get(cat).map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")}</optgroup>`).join("");
  $("region").innerHTML = Object.entries(catalog.regions).map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`).join("");
  scenario = normalise(loadInitial());
  syncHeader();
  $("pack").onchange = (e) => { scenario = blankScenario(e.target.value); syncHeader(); processPlan = null; queueRun(0); };
  $("region").onchange = (e) => { scenario.facility.region = e.target.value; queueRun(0); };
  let saved = "verdict"; try { saved = localStorage.getItem("facilityatlas.tab") || saved; } catch (e) { /* Use default tab. */ }
  setTab(TABS.some(([t]) => t === saved) ? saved : "verdict");
  run();
}
init();
