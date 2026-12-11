/* FacilityAtlas Visual Engine. Zero dependencies, theme-aware, 100% pack-agnostic.
 * Powers:
 *  - Interactive 3D Isometric / 2D Blueprint / Elevation Facility Twin with live simulated day playback
 *  - Synchronized Day Gantt Timeline (draggable playhead)
 *  - Product Flow, Branching & Readiness Pipeline SVG
 *  - Building Blueprint & Clear-Height Elevation SVG (Building tab)
 *  - Process Phase Ribbon (Process tab)
 *  - Cost vs. Schedule Uncertainty Frontier (Verdict tab)
 */
"use strict";

(function () {
  const MODE_META = {
    human: { label: "Human", color: "#2a78d6", light: "#dbeafe", dark: "#1e3a5f", short: "H" },
    hybrid: { label: "Assisted", color: "#d98a00", light: "#fef3c7", dark: "#4b3510", short: "A" },
    robot: { label: "Robot", color: "#7456e0", light: "#ede9fe", dark: "#2e225c", short: "R" },
  };
  const PROD_PALETTE = ["#e04f3e", "#e3a018", "#239d65", "#2a78d6", "#8b5cf6", "#d9468f", "#0e9aa7", "#d96b27"];
  const TIER_COLORS = { proven: "#18964b", pilot: "#d98a00", research: "#d64538" };

  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const num = (v, d = 0) => (v == null || !isFinite(v) ? "n/a" : Number(v).toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d }));
  function fmtMoney(v) {
    if (v == null || !isFinite(v)) return "n/a";
    const abs = Math.abs(v);
    if (abs >= 1e6) return "$" + (v / 1e6).toFixed(abs >= 1e7 ? 1 : 2) + "M";
    if (abs >= 1e3) return "$" + Math.round(v / 1e3) + "k";
    return "$" + v.toFixed(2);
  }
  function fmtClock(hours) {
    const totalMin = Math.max(0, Math.round(hours * 60));
    const h = Math.floor(totalMin / 60), m = totalMin % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  }

  function getTheme() {
    const cs = getComputedStyle(document.documentElement);
    const g = (k, fb) => (cs.getPropertyValue(k) || "").trim() || fb;
    const dark = matchMedia("(prefers-color-scheme: dark)").matches && document.documentElement.dataset.theme !== "light"
      || document.documentElement.dataset.theme === "dark";
    return {
      dark,
      bg: g("--bg", dark ? "#111110" : "#f6f5f1"),
      surface: g("--surface", dark ? "#1a1a19" : "#fcfcfb"),
      surface2: g("--surface-2", dark ? "#252523" : "#efeee9"),
      line: g("--line", dark ? "#33332f" : "#dcdad2"),
      lineStrong: g("--line-strong", dark ? "#55544e" : "#b9b7ad"),
      text: g("--text", dark ? "#f0efec" : "#171714"),
      text2: g("--text-2", dark ? "#c3c2b7" : "#52514e"),
      text3: g("--text-3", dark ? "#9c9b92" : "#6f6e68"),
      accent: g("--accent", dark ? "#3987e5" : "#2a78d6"),
      good: g("--good", dark ? "#6fd46f" : "#137a13"),
      warn: g("--warn", dark ? "#f0c35c" : "#8a5a00"),
      serious: g("--serious", dark ? "#f49b72" : "#b4471c"),
      bad: g("--bad", dark ? "#f28b8a" : "#b92f2e"),
      floor: dark ? "#1d1e1c" : "#eeede8",
      floorGrid: dark ? "rgba(255,255,255,0.055)" : "rgba(23,23,20,0.065)",
      wallTop: dark ? "#2e2f2b" : "#d9d6cc",
      wallLeft: dark ? "#242522" : "#cbc8be",
      wallRight: dark ? "#1f201d" : "#bfbcb2",
      aisle: dark ? "rgba(255,255,255,0.035)" : "rgba(23,23,20,0.04)",
    };
  }

  function hexToRgb(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec((hex || "").trim());
    if (!m) return [120, 130, 140];
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function shade(hex, factor, alpha = 1) {
    const [r, g, b] = hexToRgb(hex);
    const s = (c) => clamp(Math.round(c * factor), 0, 255);
    return alpha < 1 ? `rgba(${s(r)},${s(g)},${s(b)},${alpha})` : `rgb(${s(r)},${s(g)},${s(b)})`;
  }
  function productColorMap(products) {
    const map = {};
    (products || []).forEach((p, i) => { map[p.id] = PROD_PALETTE[i % PROD_PALETTE.length]; });
    return map;
  }
  function zoneTempColor(tempC) {
    const mid = ((tempC?.[0] ?? 15) + (tempC?.[1] ?? 15)) / 2;
    if (mid <= 4) return { fill: "#2892d7", label: "Chilled 0–4 °C" };
    if (mid <= 12) return { fill: "#1b9e8a", label: "Cool" };
    if (mid <= 18) return { fill: "#c98b1e", label: "Conditioned" };
    return { fill: "#6e7a86", label: "Ambient" };
  }
  function utilColor(pct) {
    if (pct >= 85) return "#d64538";
    if (pct >= 70) return "#e08e1b";
    if (pct >= 45) return "#1f9d68";
    return "#3d82c4";
  }

  /* ============================================================================
   * Spatial Layout Solver (meters, true-to-scale schematic)
   * ========================================================================== */
  function computeFacilityLayout(result, plan) {
    const f = result.facility;
    const sp = plan.space;
    const L = Math.max(4, Number(f.length_m) || 60);
    const W = Math.max(3, Number(f.width_m) || 40);
    const H = Math.max(2.4, Number(f.height_m) || 9);
    const fits = !!sp.fits;
    const hasTrailers = sp.has_trailers !== false;
    const entryLabel = sp.entry_label || "Inbound docks";
    const exitLabel = sp.exit_label || "Outbound docks";
    const overflowM2 = Math.max(0, (sp.required_m2 || 0) - (sp.floor_m2 || L * W));
    // If building overflows, expand schematic length to show overflow cleanly beyond the real building wall
    const extraL = fits ? 0 : Math.min(L * 0.55, Math.max(2.5, overflowM2 / W));
    const totalL = L + extraL;

    const dockW = clamp((sp.dock_m2 / 2) / W, Math.min(1.6, L * 0.08), L * 0.14);
    const margin = Math.min(1.0, L * 0.03);
    const innerX = dockW + margin;
    const innerW = Math.max(2.5, totalL - 2 * dockW - margin * 2);

    // Storage rooms occupy back band along y = 0..storageD
    const zones = sp.zones || [];
    const totalStorageArea = zones.reduce((s, z) => s + (z.area_m2 || 0), 0);
    const storageD = zones.length
      ? clamp(totalStorageArea / innerW, W * 0.17, W * 0.40)
      : 0;

    const storageBoxes = [];
    let sx = innerX;
    const gap = zones.length > 1 ? Math.min(1.0, innerW * 0.015) : 0;
    const availStorageW = Math.max(2, innerW - gap * Math.max(0, zones.length - 1));
    zones.forEach((z, idx) => {
      const share = totalStorageArea > 0 ? z.area_m2 / totalStorageArea : 1 / zones.length;
      const zw = Math.max(2.2, availStorageW * share);
      const tc = zoneTempColor(z.temp_c);
      const maxPallets = Math.max(1, (z.positions || 1) * (sp.rack_levels || 1));
      storageBoxes.push({
        id: `zone_${idx}`,
        index: idx,
        zone: z,
        x: sx,
        y: 0.8,
        w: zw,
        d: Math.max(2.5, storageD - 1.2),
        h: Math.min(H - 0.6, (sp.rack_levels || 1) * 2.0 + 0.9),
        color: tc.fill,
        fillRatio: clamp((z.pallets || 0) / maxPallets, 0.1, 1),
      });
      sx += zw + gap;
    });

    // Identify conflict barriers between adjacent zones
    const conflictPairs = new Set();
    (sp.conflicts || []).forEach((c) => {
      conflictPairs.add(`${c.a}|${c.b}`);
      conflictPairs.add(`${c.b}|${c.a}`);
    });
    const barriers = [];
    for (let i = 0; i < storageBoxes.length - 1; i++) {
      const a = storageBoxes[i], b = storageBoxes[i + 1];
      let hasConflict = false;
      for (const na of a.zone.names || []) {
        for (const nb of b.zone.names || []) {
          if (conflictPairs.has(`${na}|${nb}`)) hasConflict = true;
        }
      }
      if (hasConflict) {
        barriers.push({
          x: a.x + a.w + gap / 2,
          y0: a.y,
          y1: a.y + a.d,
          label: "Thermal / ethylene wall",
        });
      }
    }

    // Group active steps by phase and build station clusters
    const aisleY = storageD > 0 ? storageD + Math.min(1.8, W * 0.055) : Math.min(1.0, W * 0.08);
    const procY = aisleY;
    const procD = Math.max(1.5, W - procY - Math.min(1.0, W * 0.08));

    const rowsByStep = new Map();
    (plan.rows || []).forEach((r) => {
      if (!rowsByStep.has(r.step)) rowsByStep.set(r.step, []);
      rowsByStep.get(r.step).push(r);
    });

    const phases = [];
    const phaseMap = new Map();
    (result.steps || []).forEach((step) => {
      const rows = rowsByStep.get(step.id);
      if (!rows || !rows.length) return;
      const phaseName = step.phase || "Process";
      if (!phaseMap.has(phaseName)) {
        const pObj = { name: phaseName, steps: [] };
        phaseMap.set(phaseName, pObj);
        phases.push(pObj);
      }
      // Collapse rows by mode for pooled stations
      const byMode = new Map();
      rows.forEach((r) => {
        if (!byMode.has(r.mode)) {
          byMode.set(r.mode, {
            mode: r.mode,
            stations: r.stations,
            operators: r.operators,
            footprint_m2: r.footprint_m2 || 10,
            kw: r.kw || 1,
            utilisation: r.utilisation || 0,
            trl: r.trl,
            tier: r.tier,
            evidence: r.evidence,
            products: [r.product],
            productNames: [r.product_name],
            notes: r.note ? [r.note] : [],
            rows: [r],
          });
        } else {
          const g = byMode.get(r.mode);
          g.utilisation = Math.max(g.utilisation, r.utilisation || 0);
          if (r.trl[1] < g.trl[1]) { g.trl = r.trl; g.tier = r.tier; }
          g.products.push(r.product);
          g.productNames.push(r.product_name);
          if (r.note && !g.notes.includes(r.note)) g.notes.push(r.note);
          g.rows.push(r);
        }
      });
      const modeGroups = [...byMode.values()];
      const totalStations = modeGroups.reduce((s, g) => s + g.stations, 0);
      const totalArea = modeGroups.reduce((s, g) => s + g.stations * Math.max(4, g.footprint_m2), 0);
      const maxUtil = Math.max(...modeGroups.map((g) => g.utilisation));
      const worstTrl = Math.min(...modeGroups.map((g) => g.trl[1]));
      const worstTier = worstTrl >= 8 ? "proven" : worstTrl >= 6 ? "pilot" : "research";
      phaseMap.get(phaseName).steps.push({
        id: step.id,
        name: step.name,
        phase: phaseName,
        kind: step.kind || "flow",
        modeGroups,
        totalStations,
        totalArea,
        maxUtil,
        worstTrl,
        worstTier,
        isBottleneck: plan.bottleneck && plan.bottleneck.step === step.id,
        rows,
      });
    });

    // Separate flow phases from Support/daily phases
    const flowPhases = phases.filter((p) => p.steps.some((s) => s.kind !== "daily"));
    const supportSteps = phases.flatMap((p) => p.steps.filter((s) => s.kind === "daily"));

    // Allocate x columns to flow phases strictly within availProcW (scales from 5m home rooms to 100m+ warehouses!)
    const phaseWeights = flowPhases.map((p) => {
      const flowSteps = p.steps.filter((s) => s.kind !== "daily");
      return Math.max(1.0, Math.sqrt(flowSteps.reduce((s, st) => s + Math.max(4, st.totalArea), 0)));
    });
    const totalPW = phaseWeights.reduce((a, b) => a + b, 0) || 1;
    const colGap = Math.min(1.4, innerW * 0.035);
    const usableProcW = Math.max(1.5, innerW - colGap * Math.max(0, flowPhases.length - 1));

    const phaseBays = [];
    const stations = [];
    const stepAnchor = new Map();
    const cellAnchor = new Map();
    let px = innerX;

    flowPhases.forEach((p, pi) => {
      const flowSteps = p.steps.filter((s) => s.kind !== "daily");
      const cw = (phaseWeights[pi] / totalPW) * usableProcW;
      phaseBays.push({ name: p.name, x: px, y: procY, w: cw, d: procD });

      const headerH = Math.min(1.3, procD * 0.14);
      const stepGap = Math.min(0.9, procD * 0.045);
      const stepWeights = flowSteps.map((st) => Math.max(1, Math.pow(Math.max(4, st.totalArea), 0.42)));
      const sumSW = stepWeights.reduce((a, b) => a + b, 0) || 1;
      const availStepD = Math.max(0.8, procD - headerH - Math.min(0.5, procD * 0.05) - stepGap * Math.max(0, flowSteps.length - 1));
      let sy = procY + headerH;

      flowSteps.forEach((st, si) => {
        const sd = (stepWeights[si] / sumSW) * availStepD;
        const padX = Math.min(0.6, cw * 0.08);
        const usableW = Math.max(0.4, cw - padX * 2);
        const subGap = st.modeGroups.length > 1 ? Math.min(0.4, usableW * 0.08) : 0;
        const sumG = st.modeGroups.reduce((a, g) => a + Math.max(1, g.stations), 0);
        let gx = px + padX;

        st.modeGroups.forEach((g) => {
          const gw = (Math.max(1, g.stations) / sumG) * (usableW - subGap * (st.modeGroups.length - 1));
          const cellH = g.mode === "robot" ? Math.min(H * 0.42, 3.0) : g.mode === "hybrid" ? Math.min(H * 0.34, 2.2) : Math.min(H * 0.25, 1.75);
          const node = {
            id: `${st.id}|${g.mode}`,
            step: st.id,
            stepName: st.name,
            phase: p.name,
            kind: st.kind,
            mode: g.mode,
            stations: g.stations,
            operators: g.operators,
            footprint_m2: g.footprint_m2,
            kw: g.kw,
            utilisation: g.utilisation,
            trl: g.trl,
            tier: g.tier,
            evidence: g.evidence,
            products: g.products,
            productNames: g.productNames,
            notes: g.notes,
            rows: st.rows,
            isBottleneck: st.isBottleneck,
            x: gx,
            y: sy,
            w: gw,
            d: sd,
            h: cellH,
            cx: gx + gw / 2,
            cy: sy + sd / 2,
          };
          stations.push(node);
          cellAnchor.set(`${st.id}|${g.mode}`, { x: node.cx, y: node.cy });
          if (!stepAnchor.has(st.id)) stepAnchor.set(st.id, { x: node.cx, y: node.cy });
          gx += gw + subGap;
        });
        sy += sd + stepGap;
      });
      px += cw + colGap;
    });

    // Place daily support steps (e.g. Sanitation bay) neatly in the front-left dock corner or aisle bay
    supportSteps.forEach((st, idx) => {
      const g = st.modeGroups[0];
      const bw = Math.min(dockW * 0.84, 5.2);
      const bd = Math.min(4.2, W * 0.15);
      const bx = 0.6;
      const by = Math.max(1.2, W - bd - 1.2 - idx * (bd + 0.8));
      stations.push({
        id: `${st.id}|${g.mode}`,
        step: st.id,
        stepName: st.name,
        phase: st.phase,
        kind: "daily",
        mode: g.mode,
        stations: g.stations,
        operators: g.operators,
        footprint_m2: g.footprint_m2,
        kw: g.kw,
        utilisation: 0,
        trl: g.trl,
        tier: g.tier,
        evidence: g.evidence,
        products: ["*"],
        productNames: ["All products"],
        notes: g.notes,
        rows: st.rows,
        isBottleneck: false,
        x: bx,
        y: by,
        w: bw,
        d: bd,
        h: 2.0,
        cx: bx + bw / 2,
        cy: by + bd / 2,
      });
    });

    const inboundDock = { id: "dock_in", label: entryLabel, x: margin * 0.4, y: margin, w: Math.max(0.8, dockW - margin * 0.8), d: Math.max(1.8, W * 0.65), cx: dockW / 2, cy: W * 0.38 };
    const outboundDock = { id: "dock_out", label: exitLabel, x: totalL - dockW + margin * 0.4, y: margin, w: Math.max(0.8, dockW - margin * 0.8), d: Math.max(1.8, W * 0.72), cx: totalL - dockW / 2, cy: W * 0.45 };

    // Build per-product routing polylines
    const pColors = productColorMap(result.products);
    const routes = (result.products || []).map((prod) => {
      const pts = [{ x: inboundDock.cx, y: inboundDock.cy }];
      // If product has a storage zone, route near it after inbound steps if stage_cold exists
      const zoneBox = storageBoxes.find((sb) => (sb.zone.products || []).includes(prod.id));
      (result.steps || []).forEach((step) => {
        if (step.kind === "daily") return;
        const r = (plan.rows || []).find((row) => row.step === step.id && row.product === prod.id);
        if (!r) return;
        const anc = cellAnchor.get(`${step.id}|${r.mode}`) || stepAnchor.get(step.id);
        if (anc) pts.push({ x: anc.x, y: anc.y, step: step.id, mode: r.mode });
        if (step.id === "stage_cold" && zoneBox) {
          pts.push({ x: zoneBox.x + zoneBox.w / 2, y: zoneBox.y + zoneBox.d * 0.85 });
        }
      });
      pts.push({ x: outboundDock.cx, y: outboundDock.cy });
      return { product: prod, color: pColors[prod.id], pts };
    });

    return {
      L, W, H, totalL, fits, overflowM2, dockW, storageD, aisleY,
      hasTrailers, entryLabel, exitLabel, profile: sp.profile || "warehouse",
      storageBoxes, barriers, phaseBays, stations, stepAnchor, cellAnchor,
      inboundDock, outboundDock, routes, pColors,
    };
  }

  /* ============================================================================
   * Interactive 3D Isometric / 2D Blueprint / Elevation Twin Controller
   * ========================================================================== */
  class FacilityTwin {
    constructor(canvas, ganttCanvas, callbacks) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.ganttCanvas = ganttCanvas;
      this.gctx = ganttCanvas ? ganttCanvas.getContext("2d") : null;
      this.callbacks = callbacks || {};

      this.result = null;
      this.plan = null;
      this.layout = null;

      this.viewMode = "iso"; // "iso" | "top" | "elev"
      this.overlay = "mode"; // "mode" | "util" | "trl"
      this.showRoutes = true;
      this.showRoof = false;

      // Camera state (smoothly lerped)
      this.cam = { yaw: -0.56, tyaw: -0.56, pitch: 0.56, tpitch: 0.56, zoom: 1.0, tzoom: 1.0, px: 0, tpx: 0, py: 0, tpy: 0 };
      this.dragging = false;
      this.dragMoved = false;
      this.dragMode = "orbit";
      this.dragStart = { x: 0, y: 0, yaw: 0, pitch: 0, px: 0, py: 0 };

      // Playback state
      const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
      this.playing = !reduced;
      this.speed = 1; // 1x = 1 sim-hour per 2.4 seconds
      this.simT = reduced ? 5.5 : 0.6;
      this.lastTs = 0;
      this.animPhase = 0;
      this.rafId = null;

      // Interaction
      this.hitBoxes = [];
      this.ganttHitBoxes = [];
      this.hovered = null;
      this.selectedStep = null;
      this.scrubbingGantt = false;

      this._bindCanvasEvents();
      this._bindGanttEvents();
    }

    setData(result, plan) {
      this.result = result;
      this.plan = plan;
      this.layout = computeFacilityLayout(result, plan);
      const maxH = this.maxHours();
      if (this.simT > maxH || !isFinite(this.simT)) this.simT = Math.min(maxH * 0.25, 1.0);
      if (this.selectedStep && !this.layout.stations.some((s) => s.step === this.selectedStep)) {
        this.selectedStep = null;
      }
      this._ensureLoop();
      this.draw();
    }

    maxHours() {
      const tl = this.plan?.timeline;
      if (!tl) return 16;
      return Math.max(tl.base_hours || 16, tl.makespan_h || 12, 1);
    }

    setViewMode(m) {
      this.viewMode = m;
      if (m === "iso") { this.cam.tyaw = -0.56; this.cam.tpitch = 0.56; this.cam.tpx = 0; this.cam.tpy = 0; }
      else if (m === "top") { this.cam.tpx = 0; this.cam.tpy = 0; }
      else if (m === "elev") { this.cam.tpx = 0; this.cam.tpy = 0; }
      this.cam.tzoom = 1.0;
      this._ensureLoop();
    }

    setOverlay(o) { this.overlay = o; this.draw(); }
    setPlaying(p) { this.playing = p; this.lastTs = performance.now(); this._ensureLoop(); }
    setSpeed(s) { this.speed = s; }
    resetCamera() {
      this.cam.tyaw = -0.56; this.cam.tpitch = 0.56; this.cam.tzoom = 1.0; this.cam.tpx = 0; this.cam.tpy = 0;
      this._ensureLoop();
    }
    zoomBy(f) { this.cam.tzoom = clamp(this.cam.tzoom * f, 0.65, 2.3); this._ensureLoop(); }

    destroy() {
      if (this.rafId) cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    _ensureLoop() {
      if (this.rafId) return;
      this.lastTs = performance.now();
      const tick = (now) => {
        if (!document.body.contains(this.canvas)) { this.rafId = null; return; }
        const dt = Math.min(0.06, Math.max(0, (now - this.lastTs) / 1000));
        this.lastTs = now;
        const hidden = this.canvas.offsetParent === null;
        if (!hidden && this.layout) {
          // Smooth camera interpolation
          const k = 1 - Math.exp(-10 * dt);
          this.cam.yaw = lerp(this.cam.yaw, this.cam.tyaw, k);
          this.cam.pitch = lerp(this.cam.pitch, this.cam.tpitch, k);
          this.cam.zoom = lerp(this.cam.zoom, this.cam.tzoom, k);
          this.cam.px = lerp(this.cam.px, this.cam.tpx, k);
          this.cam.py = lerp(this.cam.py, this.cam.tpy, k);

          if (this.playing && !this.scrubbingGantt) {
            const maxH = this.maxHours();
            this.simT += dt * 0.42 * this.speed;
            if (this.simT > maxH + 0.6) this.simT = 0;
            this.animPhase += dt * 4.5 * Math.min(3, this.speed);
          } else {
            this.animPhase += dt * 1.2;
          }
          this.draw();
        }
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    }

    _bindCanvasEvents() {
      const c = this.canvas;
      c.addEventListener("pointerdown", (e) => {
        c.setPointerCapture?.(e.pointerId);
        this.dragging = true;
        this.dragMoved = false;
        this.dragMode = (e.shiftKey || e.button === 2 || this.viewMode !== "iso") ? "pan" : "orbit";
        this.dragStart = { x: e.clientX, y: e.clientY, yaw: this.cam.tyaw, pitch: this.cam.tpitch, px: this.cam.tpx, py: this.cam.tpy };
      });
      c.addEventListener("pointermove", (e) => {
        const rect = c.getBoundingClientRect();
        const mx = e.clientX - rect.left, my = e.clientY - rect.top;
        if (this.dragging) {
          const dx = e.clientX - this.dragStart.x, dy = e.clientY - this.dragStart.y;
          if (Math.hypot(dx, dy) > 4) this.dragMoved = true;
          if (this.dragMode === "orbit" && this.viewMode === "iso") {
            this.cam.tyaw = clamp(this.dragStart.yaw + dx * 0.007, -1.25, 0.25);
            this.cam.tpitch = clamp(this.dragStart.pitch + dy * 0.005, 0.28, 0.92);
          } else {
            this.cam.tpx = clamp(this.dragStart.px + dx, -360, 360);
            this.cam.tpy = clamp(this.dragStart.py + dy, -260, 260);
          }
          this._hideTip();
          return;
        }
        const hit = this._hitTest(mx, my);
        this.hovered = hit;
        c.style.cursor = hit ? "pointer" : (this.viewMode === "iso" ? "grab" : "move");
        if (hit) this._showTip(e.clientX, e.clientY, hit.tip);
        else this._hideTip();
      });
      c.addEventListener("pointerup", (e) => {
        if (this.dragging && !this.dragMoved) {
          const rect = c.getBoundingClientRect();
          const hit = this._hitTest(e.clientX - rect.left, e.clientY - rect.top);
          if (hit && hit.kind === "station") {
            this.selectedStep = hit.step;
            this.callbacks.onSelectStep?.(hit.step);
          } else if (!hit) {
            this.selectedStep = null;
            this.callbacks.onSelectStep?.(null);
          }
        }
        this.dragging = false;
      });
      c.addEventListener("pointerleave", () => { this.dragging = false; this.hovered = null; this._hideTip(); });
      c.addEventListener("wheel", (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.12 : 0.89;
        this.zoomBy(factor);
      }, { passive: false });
    }

    _bindGanttEvents() {
      const gc = this.ganttCanvas;
      if (!gc) return;
      const timeFromX = (clientX) => {
        const rect = gc.getBoundingClientRect();
        const mx = clientX - rect.left;
        const padL = this._ganttPadL || 148, padR = 20;
        const frac = clamp((mx - padL) / Math.max(1, rect.width - padL - padR), 0, 1);
        return frac * this.maxHours();
      };
      gc.addEventListener("pointerdown", (e) => {
        gc.setPointerCapture?.(e.pointerId);
        this.scrubbingGantt = true;
        this.simT = timeFromX(e.clientX);
        this.draw();
      });
      gc.addEventListener("pointermove", (e) => {
        const rect = gc.getBoundingClientRect();
        const mx = e.clientX - rect.left, my = e.clientY - rect.top;
        if (this.scrubbingGantt) {
          this.simT = timeFromX(e.clientX);
          this.draw();
          return;
        }
        const hit = this.ganttHitBoxes.find((b) => mx >= b.x && mx <= b.x + b.w && my >= b.y && my <= b.y + b.h);
        if (hit) this._showTip(e.clientX, e.clientY, hit.tip);
        else this._hideTip();
      });
      gc.addEventListener("pointerup", () => { this.scrubbingGantt = false; });
      gc.addEventListener("pointerleave", () => { this.scrubbingGantt = false; this._hideTip(); });
    }

    _showTip(cx, cy, text) {
      const tip = document.getElementById("tip");
      if (!tip || !text) return;
      tip.textContent = text;
      tip.hidden = false;
      const r = tip.getBoundingClientRect();
      tip.style.left = Math.max(6, Math.min(innerWidth - r.width - 6, cx + 14)) + "px";
      tip.style.top = Math.max(6, Math.min(innerHeight - r.height - 6, cy - r.height - 10)) + "px";
    }
    _hideTip() { const tip = document.getElementById("tip"); if (tip) tip.hidden = true; }

    _hitTest(mx, my) {
      for (let i = this.hitBoxes.length - 1; i >= 0; i--) {
        const hb = this.hitBoxes[i];
        if (mx >= hb.x0 && mx <= hb.x1 && my >= hb.y0 && my <= hb.y1) return hb;
      }
      return null;
    }

    /* Evaluate exact simulation state at time t */
    _evalSimAt(t) {
      const tl = this.plan?.timeline;
      const activeCells = new Map(); // "step|mode" -> { lots, changeover, products: Set }
      const movingLots = [];
      let doneUnits = 0, totalUnits = 0, wipLots = 0, unloading = false, loading = false;
      if (!tl || !tl.lots) return { activeCells, movingLots, doneUnits, totalUnits, wipLots, unloading, loading, inSanitation: false, overtime: false };

      const lay = this.layout;
      const firstStep = this.result.steps.find((s) => s.kind !== "daily")?.id;
      const lastFlowSteps = this.result.steps.filter((s) => s.kind !== "daily");
      const lastStep = lastFlowSteps[lastFlowSteps.length - 1]?.id;

      for (const lot of tl.lots) {
        totalUnits += lot.qty;
        const hops = lot.hops || [];
        if (!hops.length) continue;
        const firstStart = hops[0][2], lastEnd = hops[hops.length - 1][4];
        if (t >= lastEnd) {
          doneUnits += lot.qty;
          continue;
        }
        if (t < lot.release) continue;
        wipLots++;
        const color = lay.pColors[lot.product] || "#2a78d6";

        // Before first hop: gliding from Inbound Dock to first hop
        if (t < firstStart) {
          const p0 = lay.inboundDock;
          const p1 = lay.cellAnchor.get(`${hops[0][0]}|${hops[0][1]}`) || lay.stepAnchor.get(hops[0][0]) || p0;
          const frac = clamp((t - lot.release) / Math.max(0.01, firstStart - lot.release), 0, 1);
          movingLots.push({ x: lerp(p0.cx, p1.x, frac), y: lerp(p0.cy, p1.y, frac), color, product: lot.product, state: "transit" });
          unloading = true;
          continue;
        }

        let placed = false;
        for (let hi = 0; hi < hops.length; hi++) {
          const [stepId, mode, start, chEnd, end] = hops[hi];
          const key = `${stepId}|${mode}`;
          if (t >= start && t <= end) {
            const st = activeCells.get(key) || { lots: 0, changeover: false, products: new Set() };
            st.lots++;
            if (t < chEnd) st.changeover = true;
            st.products.add(lot.product);
            activeCells.set(key, st);
            const anc = lay.cellAnchor.get(key) || lay.stepAnchor.get(stepId);
            if (anc) {
              const jitter = ((st.lots - 1) % 4 - 1.5) * 0.45;
              movingLots.push({ x: anc.x + jitter, y: anc.y + (t < chEnd ? -0.35 : 0), color, product: lot.product, state: t < chEnd ? "change" : "work" });
            }
            if (stepId === firstStep) unloading = true;
            if (stepId === lastStep) loading = true;
            placed = true;
            break;
          }
          if (hi < hops.length - 1) {
            const next = hops[hi + 1];
            if (t > end && t < next[2]) {
              const p0 = lay.cellAnchor.get(key) || lay.stepAnchor.get(stepId);
              const p1 = lay.cellAnchor.get(`${next[0]}|${next[1]}`) || lay.stepAnchor.get(next[0]);
              if (p0 && p1) {
                const frac = clamp((t - end) / Math.max(0.005, next[2] - end), 0, 1);
                movingLots.push({ x: lerp(p0.x, p1.x, frac), y: lerp(p0.y, p1.y, frac), color, product: lot.product, state: "transit" });
              }
              placed = true;
              break;
            }
          }
        }
        if (!placed && t > lastEnd - 0.15) {
          loading = true;
        }
      }

      const inSanitation = tl.sanitation_h > 0 && t >= tl.hours_available && t <= tl.base_hours && t >= tl.makespan_h;
      const overtime = t > tl.hours_available && t < tl.makespan_h;
      return { activeCells, movingLots, doneUnits, totalUnits, wipLots, unloading, loading, inSanitation, overtime };
    }

    draw() {
      if (!this.layout || !this.canvas) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const cw = this.canvas.clientWidth || 760;
      const ch = this.canvas.clientHeight || 460;
      if (this.canvas.width !== Math.round(cw * dpr) || this.canvas.height !== Math.round(ch * dpr)) {
        this.canvas.width = Math.round(cw * dpr);
        this.canvas.height = Math.round(ch * dpr);
      }
      const ctx = this.ctx;
      ctx.save();
      ctx.scale(dpr, dpr);

      const theme = getTheme();
      const sim = this._evalSimAt(this.simT);
      this.hitBoxes = [];

      // Background
      ctx.fillStyle = theme.surface;
      ctx.fillRect(0, 0, cw, ch);

      if (this.viewMode === "iso") this._drawIsometric(ctx, cw, ch, theme, sim);
      else if (this.viewMode === "top") this._drawTopDown(ctx, cw, ch, theme, sim);
      else this._drawElevation(ctx, cw, ch, theme, sim);

      this._drawCanvasHUD(ctx, cw, ch, theme, sim);
      ctx.restore();

      // Update synced clock text and Gantt
      this._drawGantt(theme);
      this.callbacks.onTick?.(this.simT, sim);
    }

    /* ---- 3D ISOMETRIC ENGINE ---- */
    _drawIsometric(ctx, cw, ch, theme, sim) {
      const lay = this.layout;
      const cx0 = lay.totalL / 2, cy0 = lay.W / 2;
      const span = Math.hypot(lay.totalL, lay.W) + lay.H * 0.7;
      const scale = (Math.min(cw * 0.96, ch * 1.24) / span) * this.cam.zoom;
      const cosY = Math.cos(this.cam.yaw), sinY = Math.sin(this.cam.yaw);
      const sinP = Math.sin(this.cam.pitch), cosP = Math.cos(this.cam.pitch);
      const ox = cw * 0.5 + this.cam.px;
      const oy = ch * 0.56 + this.cam.py;

      const proj = (x, y, z = 0) => {
        const dx = x - cx0, dy = y - cy0;
        const rx = dx * cosY - dy * sinY;
        const ry = dx * sinY + dy * cosY;
        return {
          x: ox + rx * scale,
          y: oy + (ry * sinP - z * cosP) * scale,
          depth: ry,
        };
      };

      const poly = (pts, fill, stroke, lw = 1) => {
        ctx.beginPath();
        pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
        ctx.closePath();
        if (fill) { ctx.fillStyle = fill; ctx.fill(); }
        if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke(); }
      };

      const drawPrism = (x, y, z0, w, d, h, topCol, leftCol, rightCol, strokeCol) => {
        const p000 = proj(x, y, z0), p100 = proj(x + w, y, z0), p110 = proj(x + w, y + d, z0), p010 = proj(x, y + d, z0);
        const p001 = proj(x, y, z0 + h), p101 = proj(x + w, y, z0 + h), p111 = proj(x + w, y + d, z0 + h), p011 = proj(x, y + d, z0 + h);
        // Pick the two front-facing side faces based on camera depth
        const faces = [
          { pts: [p010, p110, p111, p011], col: leftCol, depth: (p010.depth + p110.depth) / 2 },
          { pts: [p100, p110, p111, p101], col: rightCol, depth: (p100.depth + p110.depth) / 2 },
          { pts: [p000, p010, p011, p001], col: rightCol, depth: (p000.depth + p010.depth) / 2 },
          { pts: [p000, p100, p101, p001], col: leftCol, depth: (p000.depth + p100.depth) / 2 },
        ];
        faces.sort((a, b) => a.depth - b.depth);
        // Draw the 2 closest vertical faces
        faces.slice(2).forEach((f) => poly(f.pts, f.col, strokeCol, 0.8));
        poly([p001, p101, p111, p011], topCol, strokeCol, 0.9);
        const xs = [p000, p100, p110, p010, p001, p101, p111, p011].map((p) => p.x);
        const ys = [p000, p100, p110, p010, p001, p101, p111, p011].map((p) => p.y);
        return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys), top: proj(x + w / 2, y + d / 2, z0 + h) };
      };

      // 1. Floor slab (real building footprint)
      drawPrism(0, 0, -0.5, lay.L, lay.W, 0.5, theme.floor, theme.wallLeft, theme.wallRight, theme.lineStrong);

      // Overflow pad if building doesn't fit
      if (!lay.fits) {
        const padPts = [proj(lay.L, 0, 0.02), proj(lay.totalL, 0, 0.02), proj(lay.totalL, lay.W, 0.02), proj(lay.L, lay.W, 0.02)];
        poly(padPts, "rgba(214,69,56,0.14)", "#d64538", 1.5);
      }

      // 2. Meter Grid on floor (every 5 m)
      ctx.strokeStyle = theme.floorGrid;
      ctx.lineWidth = 1;
      for (let gx = 5; gx < lay.L; gx += 5) {
        const a = proj(gx, 0, 0.01), b = proj(gx, lay.W, 0.01);
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      }
      for (let gy = 5; gy < lay.W; gy += 5) {
        const a = proj(0, gy, 0.01), b = proj(lay.L, gy, 0.01);
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      }

      // 3. Back translucent architectural walls (y=0 and x=0) showing real clear height H
      const wallFillBack = theme.dark ? "rgba(255,255,255,0.045)" : "rgba(23,23,20,0.045)";
      const wallStroke = theme.lineStrong;
      poly([proj(0, 0, 0), proj(lay.L, 0, 0), proj(lay.L, 0, lay.H), proj(0, 0, lay.H)], wallFillBack, wallStroke, 1);
      poly([proj(0, 0, 0), proj(0, lay.W, 0), proj(0, lay.W, lay.H), proj(0, 0, lay.H)], wallFillBack, wallStroke, 1);

      // Height scale ticks on back corner (0,0)
      const cBot = proj(0, 0, 0), cTop = proj(0, 0, lay.H);
      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(cBot.x - 10, cBot.y); ctx.lineTo(cTop.x - 10, cTop.y); ctx.stroke();
      ctx.fillStyle = theme.text2;
      ctx.font = "600 11px system-ui, sans-serif";
      ctx.textAlign = "right";
      ctx.fillText(`${num(lay.H, 1)} m`, cTop.x - 14, (cBot.y + cTop.y) / 2 + 4);

      // Floor dimension callouts (Length & Width)
      const dL0 = proj(0, lay.W + 1.8, 0), dL1 = proj(lay.L, lay.W + 1.8, 0);
      ctx.strokeStyle = theme.text3; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(dL0.x, dL0.y); ctx.lineTo(dL1.x, dL1.y); ctx.stroke();
      ctx.fillStyle = theme.text2; ctx.textAlign = "center";
      ctx.fillText(`${num(lay.L)} m`, (dL0.x + dL1.x) / 2, (dL0.y + dL1.y) / 2 + 13);

      const dW0 = proj(lay.totalL + (lay.hasTrailers ? 6.8 : Math.max(1.2, lay.L * 0.06)), 0, 0);
      const dW1 = proj(lay.totalL + (lay.hasTrailers ? 6.8 : Math.max(1.2, lay.L * 0.06)), lay.W, 0);
      ctx.beginPath(); ctx.moveTo(dW0.x, dW0.y); ctx.lineTo(dW1.x, dW1.y); ctx.stroke();
      ctx.textAlign = "left";
      ctx.fillText(`${num(lay.W)} m`, (dW0.x + dW1.x) / 2 + 6, (dW0.y + dW1.y) / 2 + 4);

      // 4. Entry / Exit aprons (+ docked trailers for warehouse profile only)
      [lay.inboundDock, lay.outboundDock].forEach((dock, idx) => {
        const active = idx === 0 ? sim.unloading : sim.loading;
        const dPts = [proj(dock.x, dock.y, 0.03), proj(dock.x + dock.w, dock.y, 0.03), proj(dock.x + dock.w, dock.y + dock.d, 0.03), proj(dock.x, dock.y + dock.d, 0.03)];
        poly(dPts, active ? "rgba(217,138,0,0.16)" : "rgba(217,138,0,0.08)", active ? "#d98a00" : theme.line, 1);
        if (lay.hasTrailers) {
          const tx = idx === 0 ? -5.8 : lay.totalL + 0.4;
          [dock.y + dock.d * 0.22, dock.y + dock.d * 0.65].forEach((ty) => {
            drawPrism(tx, ty - 1.3, 0.4, 5.2, 2.5, 3.2,
              active ? "#f3c76b" : (theme.dark ? "#3a3c39" : "#d8d7d0"),
              active ? "#d99d2b" : (theme.dark ? "#2c2e2b" : "#c1c0b8"),
              active ? "#b87f19" : (theme.dark ? "#232522" : "#b0afa7"),
              theme.lineStrong);
          });
        }
        const labelP = proj(dock.cx, dock.y + dock.d + 0.6, 0.1);
        ctx.fillStyle = theme.text3; ctx.font = "600 10px system-ui, sans-serif"; ctx.textAlign = "center";
        ctx.fillText((idx === 0 ? lay.entryLabel : lay.exitLabel).toUpperCase().slice(0, 14), labelP.x, labelP.y);
      });

      // 5. Phase Floor Bays (subtle floor markings)
      lay.phaseBays.forEach((bay) => {
        const bPts = [proj(bay.x, bay.y, 0.02), proj(bay.x + bay.w, bay.y, 0.02), proj(bay.x + bay.w, bay.y + bay.d, 0.02), proj(bay.x, bay.y + bay.d, 0.02)];
        poly(bPts, theme.aisle, theme.line, 0.8);
        const lp = proj(bay.x + bay.w / 2, bay.y + 0.65, 0.05);
        ctx.fillStyle = theme.text3;
        ctx.font = "700 10px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(bay.name.toUpperCase(), lp.x, lp.y);
      });

      // 6. Product routing lanes on the floor
      if (this.showRoutes) {
        lay.routes.forEach((rt, ri) => {
          const offset = (ri - (lay.routes.length - 1) / 2) * 0.28;
          ctx.save();
          ctx.strokeStyle = shade(rt.color, 1, theme.dark ? 0.52 : 0.44);
          ctx.lineWidth = 2;
          ctx.setLineDash([5, 4]);
          ctx.lineDashOffset = -this.animPhase * 4;
          ctx.beginPath();
          rt.pts.forEach((pt, i) => {
            const p = proj(pt.x, pt.y + offset, 0.08);
            if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
          });
          ctx.stroke();
          ctx.restore();
        });
      }

      // 7. Depth-sorted 3D Objects (Storage rooms with 3D racks + Station cells + Moving lots)
      const drawables = [];

      // Storage zones
      lay.storageBoxes.forEach((sb) => {
        drawables.push({
          depth: proj(sb.x + sb.w / 2, sb.y + sb.d / 2, 0).depth - 2,
          draw: () => {
            // Room floor pad
            const fPts = [proj(sb.x, sb.y, 0.04), proj(sb.x + sb.w, sb.y, 0.04), proj(sb.x + sb.w, sb.y + sb.d, 0.04), proj(sb.x, sb.y + sb.d, 0.04)];
            poly(fPts, shade(sb.color, 1, theme.dark ? 0.24 : 0.16), sb.color, 1.4);

            // Multi-tier 3D pallet racks inside room!
            const levels = clamp(this.plan.space.rack_levels || 1, 1, 5);
            const cols = clamp(Math.floor((sb.w - 0.8) / 2.2), 1, 5);
            const rows = clamp(Math.floor((sb.d - 1.0) / 2.0), 1, 3);
            const cellW = (sb.w - 1.0) / cols;
            const cellD = (sb.d - 1.2) / rows;
            const totalSlots = cols * rows * levels;
            const filledSlots = Math.max(1, Math.round(totalSlots * sb.fillRatio));
            let slotIdx = 0;
            for (let r = 0; r < rows; r++) {
              for (let c = 0; c < cols; c++) {
                const rx = sb.x + 0.5 + c * cellW + 0.18;
                const ry = sb.y + 0.5 + r * cellD + 0.18;
                const rw = Math.max(0.6, cellW - 0.45);
                const rd = Math.max(0.5, cellD - 0.5);
                for (let lv = 0; lv < levels; lv++) {
                  const z = lv * 1.45 + 0.12;
                  const filled = slotIdx < filledSlots;
                  slotIdx++;
                  if (filled) {
                    drawPrism(rx, ry, z, rw, rd, 1.05,
                      shade(sb.color, theme.dark ? 1.15 : 1.08, 0.88),
                      shade(sb.color, 0.85, 0.88),
                      shade(sb.color, 0.68, 0.88),
                      shade(sb.color, 0.45, 0.5));
                  } else {
                    // Empty rack shelf outline
                    const sp0 = proj(rx, ry, z), sp1 = proj(rx + rw, ry, z), sp2 = proj(rx + rw, ry + rd, z), sp3 = proj(rx, ry + rd, z);
                    poly([sp0, sp1, sp2, sp3], null, shade(sb.color, 0.9, 0.35), 0.7);
                  }
                }
              }
            }

            // Frosted room walls (translucent top/front glass)
            const wallH = Math.min(lay.H - 0.5, levels * 1.45 + 0.8);
            poly([proj(sb.x, sb.y, 0), proj(sb.x + sb.w, sb.y, 0), proj(sb.x + sb.w, sb.y, wallH), proj(sb.x, sb.y, wallH)],
              shade(sb.color, 1, 0.14), shade(sb.color, 1, 0.65), 1);
            poly([proj(sb.x, sb.y + sb.d, 0), proj(sb.x + sb.w, sb.y + sb.d, 0), proj(sb.x + sb.w, sb.y + sb.d, wallH), proj(sb.x, sb.y + sb.d, wallH)],
              shade(sb.color, 1, 0.08), shade(sb.color, 1, 0.5), 1);

            // Overhead thermal badge
            const topP = proj(sb.x + sb.w / 2, sb.y + sb.d / 2, wallH + 0.5);
            const title = `${sb.zone.names.join(", ")}`;
            const sub = `${sb.zone.temp_c[0]}–${sb.zone.temp_c[1]} °C · ${num(sb.zone.pallets, 0)} pal`;
            this._drawPill(ctx, topP.x, topP.y, title, sub, sb.color, theme);

            const corners = [proj(sb.x, sb.y, 0), proj(sb.x + sb.w, sb.y + sb.d, wallH), proj(sb.x + sb.w, sb.y, 0), proj(sb.x, sb.y + sb.d, 0)];
            this.hitBoxes.push({
              kind: "zone",
              x0: Math.min(...corners.map((p) => p.x)),
              x1: Math.max(...corners.map((p) => p.x)),
              y0: Math.min(...corners.map((p) => p.y)) - 22,
              y1: Math.max(...corners.map((p) => p.y)),
              tip: `${title} storage room\nTemp: ${sb.zone.temp_c[0]} to ${sb.zone.temp_c[1]} °C\nPallets: ${num(sb.zone.pallets, 1)} (${sb.zone.positions} positions × ${levels} levels)\nArea: ${num(sb.zone.area_m2)} m²\nStatus: ${sb.zone.status}`,
            });
          },
        });
      });

      // Thermal/ethylene conflict barriers
      lay.barriers.forEach((bar) => {
        drawables.push({
          depth: proj(bar.x, (bar.y0 + bar.y1) / 2, 0).depth - 1.5,
          draw: () => {
            const p0 = proj(bar.x, bar.y0, 0), p1 = proj(bar.x, bar.y1, 0), p2 = proj(bar.x, bar.y1, 3.6), p3 = proj(bar.x, bar.y0, 3.6);
            poly([p0, p1, p2, p3], "rgba(214,69,56,0.22)", "#d64538", 1.5);
          },
        });
      });

      // Process Stations
      lay.stations.forEach((st) => {
        drawables.push({
          depth: proj(st.cx, st.cy, 0).depth,
          draw: () => {
            const activeInfo = sim.activeCells.get(st.id);
            const isActive = !!activeInfo || (st.kind === "daily" && sim.inSanitation);
            const isSel = this.selectedStep === st.step;
            const isHov = this.hovered && this.hovered.id === st.id;

            let baseCol = MODE_META[st.mode]?.color || "#2a78d6";
            if (this.overlay === "util") baseCol = st.kind === "daily" ? "#6e7a86" : utilColor(st.utilisation);
            else if (this.overlay === "trl") baseCol = TIER_COLORS[st.tier] || "#18964b";

            // Station bay floor pad
            const padPts = [proj(st.x, st.y, 0.05), proj(st.x + st.w, st.y, 0.05), proj(st.x + st.w, st.y + st.d, 0.05), proj(st.x, st.y + st.d, 0.05)];
            const padFill = isSel ? shade(theme.accent, 1, 0.28) : isActive ? shade(baseCol, 1, 0.25) : shade(baseCol, 1, 0.11);
            poly(padPts, padFill, isSel || isHov ? theme.text : shade(baseCol, 1, 0.65), isSel ? 2.2 : 1.1);

            // Readiness warning ring for Pilot / Research when in mode or trl overlay
            if (st.tier !== "proven" && this.overlay !== "util") {
              ctx.save();
              ctx.setLineDash([4, 3]);
              poly(padPts, null, TIER_COLORS[st.tier], 2);
              ctx.restore();
            }

            // Individual 3D station units inside the bay (up to 9 drawn clearly)
            const shownCount = Math.min(9, Math.max(1, st.stations));
            const uCols = shownCount === 1 ? 1 : shownCount <= 4 ? 2 : 3;
            const uRows = Math.ceil(shownCount / uCols);
            const uw = (st.w - 0.4) / uCols;
            const ud = (st.d - 0.4) / uRows;
            let bounds = null;

            for (let ui = 0; ui < shownCount; ui++) {
              const uc = ui % uCols, ur = Math.floor(ui / uCols);
              const ux = st.x + 0.2 + uc * uw + uw * 0.12;
              const uy = st.y + 0.2 + ur * ud + ud * 0.12;
              const rw = Math.max(0.45, uw * 0.76);
              const rd = Math.max(0.45, ud * 0.76);
              const bH = st.mode === "robot" ? 1.15 : st.mode === "hybrid" ? 1.0 : 0.85;
              const boost = isActive ? 1.12 : 1.0;

              const b = drawPrism(ux, uy, 0.06, rw, rd, bH,
                shade(baseCol, 1.15 * boost),
                shade(baseCol, 0.92 * boost),
                shade(baseCol, 0.72 * boost),
                shade(baseCol, 0.45));
              if (!bounds) bounds = { ...b };
              else {
                bounds.x0 = Math.min(bounds.x0, b.x0); bounds.x1 = Math.max(bounds.x1, b.x1);
                bounds.y0 = Math.min(bounds.y0, b.y0); bounds.y1 = Math.max(bounds.y1, b.y1);
              }

              // Mode-specific 3D detail on top of unit
              const mx = ux + rw / 2, my = uy + rd / 2;
              if (st.mode === "robot") {
                // Articulated 2-link robot arm!
                const swing = isActive ? Math.sin(this.animPhase * 1.9 + ui * 1.4) * 0.55 : 0.2;
                const pBase = proj(mx, my, bH + 0.1);
                const pElbow = proj(mx + Math.cos(swing) * 0.55, my + Math.sin(swing) * 0.35, bH + 1.45);
                const pTip = proj(mx + Math.cos(swing) * 1.0, my + Math.sin(swing) * 0.75, bH + (isActive ? 0.85 + Math.cos(this.animPhase * 3.8 + ui) * 0.25 : 1.1));
                ctx.strokeStyle = theme.dark ? "#e8e6ff" : "#221b42";
                ctx.lineWidth = Math.max(1.8, scale * 0.13);
                ctx.lineCap = "round";
                ctx.beginPath(); ctx.moveTo(pBase.x, pBase.y); ctx.lineTo(pElbow.x, pElbow.y); ctx.lineTo(pTip.x, pTip.y); ctx.stroke();
                ctx.fillStyle = isActive ? "#4ade80" : "#a78bfa";
                ctx.beginPath(); ctx.arc(pElbow.x, pElbow.y, Math.max(2, scale * 0.09), 0, Math.PI * 2); ctx.fill();
              } else if (st.mode === "hybrid") {
                // Overhead assist gantry arch + operator dot
                const g0 = proj(ux + 0.05, my, bH + 0.06), g1 = proj(ux + 0.05, my, bH + 1.1), g2 = proj(ux + rw - 0.05, my, bH + 1.1), g3 = proj(ux + rw - 0.05, my, bH + 0.06);
                ctx.strokeStyle = theme.dark ? "#fde68a" : "#784900";
                ctx.lineWidth = 1.6;
                ctx.beginPath(); ctx.moveTo(g0.x, g0.y); ctx.lineTo(g1.x, g1.y); ctx.lineTo(g2.x, g2.y); ctx.lineTo(g3.x, g3.y); ctx.stroke();
                const op = proj(mx, uy + rd * 0.78, bH + 0.55);
                ctx.fillStyle = theme.dark ? "#fff" : "#1f2937";
                ctx.beginPath(); ctx.arc(op.x, op.y, Math.max(2.2, scale * 0.11), 0, Math.PI * 2); ctx.fill();
              } else {
                // Human operator silhouette (torso + head)
                const bob = isActive ? Math.sin(this.animPhase * 2.4 + ui) * 0.08 : 0;
                const pBody = proj(mx, uy + rd * 0.75, bH + 0.25 + bob);
                const pHead = proj(mx, uy + rd * 0.75, bH + 0.85 + bob);
                ctx.strokeStyle = theme.dark ? "#dbeafe" : "#12345e";
                ctx.lineWidth = Math.max(2.2, scale * 0.14);
                ctx.lineCap = "round";
                ctx.beginPath(); ctx.moveTo(pBody.x, pBody.y); ctx.lineTo(pHead.x, pHead.y); ctx.stroke();
                ctx.fillStyle = theme.dark ? "#fff" : "#1e3a5f";
                ctx.beginPath(); ctx.arc(pHead.x, pHead.y - 2, Math.max(2.3, scale * 0.11), 0, Math.PI * 2); ctx.fill();
              }
            }

            // Bottleneck beacon
            if (st.isBottleneck) {
              const pulse = 0.5 + 0.5 * Math.sin(this.animPhase * 2.6);
              const bp = proj(st.cx, st.cy, st.h + 1.25);
              ctx.save();
              ctx.strokeStyle = "#d64538";
              ctx.lineWidth = 1.8;
              ctx.beginPath();
              ctx.arc(bp.x, bp.y, 7 + pulse * 5, 0, Math.PI * 2);
              ctx.stroke();
              ctx.fillStyle = "#d64538";
              ctx.beginPath();
              ctx.arc(bp.x, bp.y, 4, 0, Math.PI * 2);
              ctx.fill();
              ctx.restore();
            }

            // Crisp floating label if zoomed or hovered/selected/bottleneck
            const topCenter = proj(st.cx, st.cy, st.h + 0.5);
            const badgeText = this.overlay === "util"
              ? `${Math.round(st.utilisation)}%`
              : this.overlay === "trl"
                ? `TRL ${st.trl[1]}`
                : `${st.stations}× ${MODE_META[st.mode].short}`;
            if (scale > 5.2 || isHov || isSel || st.isBottleneck) {
              ctx.font = "600 10px system-ui, sans-serif";
              const tw = ctx.measureText(badgeText).width + 8;
              ctx.fillStyle = theme.dark ? "rgba(17,17,16,0.82)" : "rgba(252,252,251,0.9)";
              ctx.strokeStyle = baseCol;
              ctx.lineWidth = 1;
              ctx.beginPath();
              ctx.roundRect?.(topCenter.x - tw / 2, topCenter.y - 9, tw, 15, 4);
              ctx.fill(); ctx.stroke();
              ctx.fillStyle = theme.text;
              ctx.textAlign = "center";
              ctx.fillText(badgeText, topCenter.x, topCenter.y + 2);
            }

            // Changeover pill
            if (activeInfo?.changeover) {
              const cp = proj(st.cx, st.cy, st.h + 1.6);
              ctx.fillStyle = "#d98a00";
              ctx.font = "700 9px system-ui, sans-serif";
              ctx.textAlign = "center";
              ctx.fillText("CHANGEOVER", cp.x, cp.y);
            }

            if (bounds) {
              this.hitBoxes.push({
                id: st.id,
                kind: "station",
                step: st.step,
                x0: bounds.x0 - 4, x1: bounds.x1 + 4, y0: bounds.y0 - 16, y1: bounds.y1 + 4,
                tip: `${st.stepName} (${MODE_META[st.mode].label})${st.isBottleneck ? " · BOTTLENECK" : ""}\nProducts: ${st.productNames.join(", ")}\nStations: ${st.stations} · Operators/stn: ${st.operators}\nUtilisation: ${st.kind === "daily" ? "Daily task" : num(st.utilisation, 1) + "%"}\nFootprint: ${num(st.stations * st.footprint_m2)} m² · Power: ${num(st.kw, 1)} kW/stn\nReadiness: TRL ${st.trl[0]}–${st.trl[2]} (${st.tier})\nClick to inspect or reassign`,
              });
            }
          },
        });
      });

      // Live moving transfer batches (3D crates!)
      sim.movingLots.forEach((lot) => {
        drawables.push({
          depth: proj(lot.x, lot.y, 0.5).depth + 0.4,
          draw: () => {
            const p = proj(lot.x, lot.y, lot.state === "transit" ? 0.85 : 1.45);
            const r = Math.max(3.2, Math.min(6.5, scale * 0.24));
            ctx.fillStyle = lot.color;
            ctx.strokeStyle = theme.surface;
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
            ctx.fill(); ctx.stroke();
          },
        });
      });

      // Sort back-to-front and render!
      drawables.sort((a, b) => a.depth - b.depth);
      drawables.forEach((d) => d.draw());

      // Optional translucent roof trusses wireframe
      if (this.showRoof) {
        const rPts = [proj(0, 0, lay.H), proj(lay.L, 0, lay.H), proj(lay.L, lay.W, lay.H), proj(0, lay.W, lay.H)];
        poly(rPts, theme.dark ? "rgba(255,255,255,0.04)" : "rgba(42,120,214,0.05)", theme.accent, 1.2);
        for (let rx = 10; rx < lay.L; rx += 10) {
          const a = proj(rx, 0, lay.H), b = proj(rx, lay.W, lay.H);
          ctx.strokeStyle = shade(theme.accent, 1, 0.3);
          ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        }
      }

      // Sanitation washdown shimmer overlay
      if (sim.inSanitation) {
        const sweep = ((this.animPhase * 0.18) % 1) * lay.L;
        const sPts = [proj(Math.max(0, sweep - 4), 0, 0.2), proj(Math.min(lay.L, sweep + 4), 0, 0.2), proj(Math.min(lay.L, sweep + 4), lay.W, 0.2), proj(Math.max(0, sweep - 4), lay.W, 0.2)];
        poly(sPts, "rgba(40,180,220,0.18)", "rgba(40,180,220,0.5)", 1);
      }

      // Overflow warning banner in 3D space
      if (!lay.fits) {
        const op = proj(lay.L + (lay.totalL - lay.L) / 2, lay.W / 2, 1.8);
        this._drawPill(ctx, op.x, op.y, "DOES NOT FIT", `+${num(lay.overflowM2)} m² overflow`, "#d64538", theme);
      }
    }

    /* ---- 2D BLUEPRINT TOP-DOWN VIEW ---- */
    _drawTopDown(ctx, cw, ch, theme, sim) {
      const lay = this.layout;
      const pad = 42;
      const sc = Math.min((cw - pad * 2) / (lay.totalL + 4), (ch - pad * 2 - 26) / (lay.W + 2)) * this.cam.zoom;
      const ox = (cw - lay.totalL * sc) / 2 + this.cam.px;
      const oy = (ch - lay.W * sc) / 2 + 12 + this.cam.py;
      const tx = (x) => ox + x * sc;
      const ty = (y) => oy + y * sc;

      // Building slab
      ctx.fillStyle = theme.floor;
      ctx.strokeStyle = lay.fits ? theme.lineStrong : "#d64538";
      ctx.lineWidth = 2;
      ctx.fillRect(tx(0), ty(0), lay.L * sc, lay.W * sc);
      ctx.strokeRect(tx(0), ty(0), lay.L * sc, lay.W * sc);

      if (!lay.fits) {
        ctx.fillStyle = "rgba(214,69,56,0.14)";
        ctx.fillRect(tx(lay.L), ty(0), (lay.totalL - lay.L) * sc, lay.W * sc);
        ctx.save(); ctx.setLineDash([6, 4]); ctx.strokeStyle = "#d64538"; ctx.lineWidth = 1.8;
        ctx.strokeRect(tx(lay.L), ty(0), (lay.totalL - lay.L) * sc, lay.W * sc);
        ctx.restore();
      }

      // 5m architectural grid
      ctx.strokeStyle = theme.floorGrid; ctx.lineWidth = 1;
      for (let gx = 5; gx < lay.totalL; gx += 5) { ctx.beginPath(); ctx.moveTo(tx(gx), ty(0)); ctx.lineTo(tx(gx), ty(lay.W)); ctx.stroke(); }
      for (let gy = 5; gy < lay.W; gy += 5) { ctx.beginPath(); ctx.moveTo(tx(0), ty(gy)); ctx.lineTo(tx(lay.totalL), ty(gy)); ctx.stroke(); }

      // Dimension rulers
      ctx.fillStyle = theme.text2; ctx.font = "600 11px system-ui, sans-serif"; ctx.textAlign = "center";
      ctx.fillText(`Building length: ${num(lay.L)} m (clear height ${num(lay.H, 1)} m · ${this.plan.space.rack_levels} rack levels)`, tx(lay.L / 2), ty(0) - 10);
      ctx.save(); ctx.translate(tx(0) - 14, ty(lay.W / 2)); ctx.rotate(-Math.PI / 2);
      ctx.fillText(`Width: ${num(lay.W)} m`, 0, 0); ctx.restore();

      // Docks
      [lay.inboundDock, lay.outboundDock].forEach((d, idx) => {
        ctx.fillStyle = "rgba(217,138,0,0.12)"; ctx.strokeStyle = "#d98a00"; ctx.lineWidth = 1;
        ctx.fillRect(tx(d.x), ty(d.y), d.w * sc, d.d * sc);
        ctx.strokeRect(tx(d.x), ty(d.y), d.w * sc, d.d * sc);
        ctx.save(); ctx.translate(tx(d.cx), ty(d.y + d.d / 2)); ctx.rotate(-Math.PI / 2);
        ctx.fillStyle = theme.text2; ctx.font = "700 10px system-ui, sans-serif"; ctx.textAlign = "center";
        ctx.fillText(idx === 0 ? "INBOUND DOCKS" : "OUTBOUND DOCKS", 0, 4); ctx.restore();
      });

      // Storage zones
      lay.storageBoxes.forEach((sb) => {
        const x = tx(sb.x), y = ty(sb.y), w = sb.w * sc, h = sb.d * sc;
        ctx.fillStyle = shade(sb.color, 1, theme.dark ? 0.25 : 0.16);
        ctx.strokeStyle = sb.color; ctx.lineWidth = 1.6;
        ctx.fillRect(x, y, w, h); ctx.strokeRect(x, y, w, h);
        // Rack grid lines
        ctx.strokeStyle = shade(sb.color, 1, 0.35); ctx.lineWidth = 1;
        const cols = clamp(Math.floor(w / 18), 2, 8);
        for (let c = 1; c < cols; c++) { ctx.beginPath(); ctx.moveTo(x + (w * c) / cols, y + 4); ctx.lineTo(x + (w * c) / cols, y + h - 4); ctx.stroke(); }
        ctx.fillStyle = theme.text; ctx.font = "700 11px system-ui, sans-serif"; ctx.textAlign = "center";
        if (w > 45) {
          ctx.fillText(sb.zone.names.join(", "), x + w / 2, y + h / 2 - 4);
          ctx.fillStyle = theme.text2; ctx.font = "500 10px system-ui, sans-serif";
          ctx.fillText(`${sb.zone.temp_c[0]}–${sb.zone.temp_c[1]} °C · ${num(sb.zone.area_m2)} m²`, x + w / 2, y + h / 2 + 10);
        }
        this.hitBoxes.push({
          kind: "zone", x0: x, x1: x + w, y0: y, y1: y + h,
          tip: `${sb.zone.names.join(", ")} room\nTemp: ${sb.zone.temp_c[0]} to ${sb.zone.temp_c[1]} °C\nPallets: ${num(sb.zone.pallets, 1)} (${sb.zone.positions} pos × ${this.plan.space.rack_levels} lvls)\nArea: ${num(sb.zone.area_m2)} m²`,
        });
      });

      // Barriers
      lay.barriers.forEach((b) => {
        ctx.strokeStyle = "#d64538"; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(tx(b.x), ty(b.y0)); ctx.lineTo(tx(b.x), ty(b.y1)); ctx.stroke();
      });

      // Phase bays
      lay.phaseBays.forEach((bay) => {
        ctx.fillStyle = theme.aisle; ctx.strokeStyle = theme.line; ctx.lineWidth = 1;
        ctx.fillRect(tx(bay.x), ty(bay.y), bay.w * sc, bay.d * sc);
        ctx.strokeRect(tx(bay.x), ty(bay.y), bay.w * sc, bay.d * sc);
        ctx.fillStyle = theme.text3; ctx.font = "700 10px system-ui, sans-serif"; ctx.textAlign = "center";
        ctx.fillText(bay.name.toUpperCase(), tx(bay.x + bay.w / 2), ty(bay.y) + 12);
      });

      // Routes
      if (this.showRoutes) {
        lay.routes.forEach((rt, ri) => {
          const off = (ri - (lay.routes.length - 1) / 2) * 3;
          ctx.save(); ctx.strokeStyle = shade(rt.color, 1, 0.5); ctx.lineWidth = 2; ctx.setLineDash([5, 4]); ctx.lineDashOffset = -this.animPhase * 4;
          ctx.beginPath();
          rt.pts.forEach((pt, i) => { if (i === 0) ctx.moveTo(tx(pt.x), ty(pt.y) + off); else ctx.lineTo(tx(pt.x), ty(pt.y) + off); });
          ctx.stroke(); ctx.restore();
        });
      }

      // Stations
      lay.stations.forEach((st) => {
        const x = tx(st.x), y = ty(st.y), w = st.w * sc, h = st.d * sc;
        const activeInfo = sim.activeCells.get(st.id);
        const isSel = this.selectedStep === st.step;
        let col = MODE_META[st.mode]?.color || "#2a78d6";
        if (this.overlay === "util") col = st.kind === "daily" ? "#6e7a86" : utilColor(st.utilisation);
        else if (this.overlay === "trl") col = TIER_COLORS[st.tier];
        ctx.fillStyle = shade(col, 1, activeInfo ? 0.34 : 0.2);
        ctx.strokeStyle = isSel ? theme.text : col;
        ctx.lineWidth = isSel ? 2.4 : 1.4;
        ctx.beginPath(); ctx.roundRect?.(x, y, w, h, 4); ctx.fill(); ctx.stroke();
        if (w > 28 && h > 16) {
          ctx.fillStyle = theme.text; ctx.font = "600 10px system-ui, sans-serif"; ctx.textAlign = "center";
          const lbl = st.stepName.length > Math.floor(w / 6) ? st.stepName.slice(0, Math.max(4, Math.floor(w / 6) - 1)) + "…" : st.stepName;
          ctx.fillText(lbl, x + w / 2, y + h / 2 - (h > 30 ? 3 : -3));
          if (h > 30) {
            ctx.fillStyle = theme.text2; ctx.font = "500 9.5px system-ui, sans-serif";
            ctx.fillText(`${st.stations}× ${MODE_META[st.mode].label} · ${st.kind === "daily" ? "daily" : Math.round(st.utilisation) + "%"}`, x + w / 2, y + h / 2 + 10);
          }
        }
        if (st.isBottleneck) {
          ctx.fillStyle = "#d64538";
          ctx.beginPath(); ctx.arc(x + w - 6, y + 6, 4, 0, Math.PI * 2); ctx.fill();
        }
        this.hitBoxes.push({
          id: st.id, kind: "station", step: st.step, x0: x, x1: x + w, y0: y, y1: y + h,
          tip: `${st.stepName} (${MODE_META[st.mode].label})${st.isBottleneck ? " · BOTTLENECK" : ""}\nStations: ${st.stations} · Busy: ${num(st.utilisation, 1)}%\nTRL ${st.trl[0]}–${st.trl[2]} (${st.tier})\nClick to inspect or reassign`,
        });
      });

      // Live lots
      sim.movingLots.forEach((lot) => {
        ctx.fillStyle = lot.color; ctx.strokeStyle = theme.surface; ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.arc(tx(lot.x), ty(lot.y), 4.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      });
    }

    /* ---- ARCHITECTURAL ELEVATION (CLEAR HEIGHT) VIEW ---- */
    _drawElevation(ctx, cw, ch, theme, sim) {
      const lay = this.layout;
      const padL = 62, padR = 36, padT = 88, padB = 64;
      const availW = cw - padL - padR, availH = ch - padT - padB;
      const scX = availW / (lay.L + 6);
      const scY = availH / (lay.H + 1.6);
      const sc = Math.min(scX, scY * 2.1);
      const groundY = ch - padB;
      const startX = padL + 3 * sc;
      const bW = lay.L * sc;
      const bH = lay.H * scY;

      // Ground line
      ctx.strokeStyle = theme.lineStrong; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(20, groundY); ctx.lineTo(cw - 20, groundY); ctx.stroke();

      // Building shell
      ctx.fillStyle = theme.floor;
      ctx.fillRect(startX, groundY - bH, bW, bH);
      ctx.strokeStyle = theme.lineStrong; ctx.lineWidth = 2;
      ctx.strokeRect(startX, groundY - bH, bW, bH);

      // Roof truss band (top 1m overhead clearance)
      const clearH = 1.0 * scY;
      ctx.fillStyle = theme.dark ? "rgba(255,255,255,0.06)" : "rgba(23,23,20,0.06)";
      ctx.fillRect(startX, groundY - bH, bW, clearH);
      ctx.strokeStyle = theme.line; ctx.lineWidth = 1;
      for (let x = startX; x < startX + bW - 12; x += 22) {
        ctx.beginPath(); ctx.moveTo(x, groundY - bH); ctx.lineTo(x + 11, groundY - bH + clearH); ctx.lineTo(x + 22, groundY - bH); ctx.stroke();
      }
      ctx.fillStyle = theme.text3; ctx.font = "600 10px system-ui, sans-serif"; ctx.textAlign = "right";
      ctx.fillText("1.0 m overhead clearance", startX + bW - 8, groundY - bH + clearH / 2 + 3);

      // Clear height ruler on left
      ctx.strokeStyle = theme.accent; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(startX - 18, groundY); ctx.lineTo(startX - 18, groundY - bH); ctx.stroke();
      ctx.fillStyle = theme.accent; ctx.font = "700 11px system-ui, sans-serif"; ctx.textAlign = "right";
      ctx.fillText(`${num(lay.H, 1)} m`, startX - 24, groundY - bH / 2 + 4);

      // Left third: Racked Storage cross-section (if any storage zones exist)
      const levels = clamp(this.plan.space.rack_levels || 1, 1, 5);
      const hasZones = lay.storageBoxes.length > 0;
      const rackZoneW = hasZones ? bW * 0.36 : 0;
      if (hasZones) {
        const racks = lay.storageBoxes.length;
        const rW = (rackZoneW - 16) / racks;
        lay.storageBoxes.forEach((sb, i) => {
          const rx = startX + 10 + i * rW;
          const rw = Math.max(24, rW - 10);
          ctx.fillStyle = shade(sb.color, 1, 0.12);
          ctx.strokeStyle = sb.color; ctx.lineWidth = 1.4;
          const levelH = lay.profile === "warehouse" ? 2.0 : Math.min(2.0, (lay.H - 1.0) * 0.85);
          const roomH = Math.min(bH - clearH, levels * levelH * scY + 10);
          ctx.fillRect(rx, groundY - roomH, rw, roomH);
          ctx.strokeRect(rx, groundY - roomH, rw, roomH);
          for (let lv = 0; lv < levels; lv++) {
            const ly = groundY - (lv + 1) * levelH * scY;
            const ph = levelH * 0.72 * scY;
            ctx.fillStyle = shade(sb.color, 1, 0.78);
            ctx.fillRect(rx + 6, ly + levelH * 0.18 * scY, rw - 12, ph);
            ctx.strokeStyle = theme.text3; ctx.lineWidth = 1.2;
            ctx.beginPath(); ctx.moveTo(rx + 3, ly + levelH * 0.95 * scY); ctx.lineTo(rx + rw - 3, ly + levelH * 0.95 * scY); ctx.stroke();
          }
          ctx.fillStyle = theme.text; ctx.font = "600 10px system-ui, sans-serif"; ctx.textAlign = "center";
          const nm = sb.zone.names[0].length > 10 ? sb.zone.names[0].slice(0, 9) + "…" : sb.zone.names[0];
          ctx.fillText(nm, rx + rw / 2, groundY + 14);
          ctx.fillStyle = theme.text3; ctx.font = "500 9.5px system-ui, sans-serif";
          ctx.fillText(`${sb.zone.temp_c[0]}–${sb.zone.temp_c[1]}°C`, rx + rw / 2, groundY + 26);
        });
      }

      // Right area (or full width if no storage zones): Process equipment side-by-side
      const procStart = startX + rackZoneW + (hasZones ? 18 : 14);
      const procW = bW - rackZoneW - (hasZones ? 28 : 28);
      const flowStns = lay.stations.filter((s) => s.kind !== "daily");
      const slotW = procW / Math.max(1, flowStns.length);
      flowStns.forEach((st, i) => {
        const x = procStart + i * slotW + 3;
        const w = Math.max(10, slotW - 6);
        const hMeters = st.mode === "robot" ? Math.min(lay.H - 0.5, 3.0) : st.mode === "hybrid" ? Math.min(lay.H - 0.6, 2.2) : Math.min(lay.H - 0.7, 1.75);
        const h = hMeters * scY;
        const col = this.overlay === "util" ? utilColor(st.utilisation) : this.overlay === "trl" ? TIER_COLORS[st.tier] : MODE_META[st.mode].color;
        ctx.fillStyle = shade(col, 1, sim.activeCells.has(st.id) ? 0.85 : 0.55);
        ctx.strokeStyle = col; ctx.lineWidth = 1.4;
        ctx.fillRect(x, groundY - h, w, h);
        ctx.strokeRect(x, groundY - h, w, h);
        if (w > 20) {
          ctx.fillStyle = theme.text2; ctx.font = "600 9.5px system-ui, sans-serif"; ctx.textAlign = "center";
          ctx.fillText(`${st.stations}×${MODE_META[st.mode].short}`, x + w / 2, groundY - h - 5);
        }
        this.hitBoxes.push({
          id: st.id, kind: "station", step: st.step, x0: x, x1: x + w, y0: groundY - h - 12, y1: groundY,
          tip: `${st.stepName} (${MODE_META[st.mode].label})\nEst. vertical envelope: ${num(hMeters, 1)} m\nStations: ${st.stations} · Busy: ${num(st.utilisation, 1)}%`,
        });
      });

      // Height annotations positioned cleanly right above building roofline (below HUD!)
      const titleY = groundY - bH - 9;
      ctx.fillStyle = theme.text2; ctx.font = "600 10.5px system-ui, sans-serif"; ctx.textAlign = "center";
      if (hasZones) {
        ctx.fillText(`Storage: ${levels} level${levels === 1 ? "" : "s"}`, startX + rackZoneW / 2, titleY);
      }
      ctx.fillText(`Process line heights (Human 1.8 m · Assisted 2.2 m · Robot 3.0 m)`, procStart + procW / 2, titleY);
    }

    _drawPill(ctx, x, y, title, sub, color, theme) {
      ctx.save();
      ctx.font = "700 10.5px system-ui, sans-serif";
      const w1 = ctx.measureText(title).width;
      ctx.font = "500 9.5px system-ui, sans-serif";
      const w2 = sub ? ctx.measureText(sub).width : 0;
      const bw = Math.max(w1, w2) + 16;
      const bh = sub ? 30 : 18;
      ctx.fillStyle = theme.dark ? "rgba(20,20,19,0.88)" : "rgba(252,252,251,0.93)";
      ctx.strokeStyle = color; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.roundRect?.(x - bw / 2, y - bh / 2, bw, bh, 5); ctx.fill(); ctx.stroke();
      ctx.fillStyle = theme.text; ctx.font = "700 10.5px system-ui, sans-serif"; ctx.textAlign = "center";
      ctx.fillText(title, x, sub ? y - 2 : y + 3.5);
      if (sub) {
        ctx.fillStyle = theme.text2; ctx.font = "500 9.5px system-ui, sans-serif";
        ctx.fillText(sub, x, y + 10);
      }
      ctx.restore();
    }

    _drawCanvasHUD(ctx, cw, ch, theme, sim) {
      const tl = this.plan?.timeline;
      if (!tl) return;
      const statusText = sim.overtime ? "OVERTIME" : sim.inSanitation ? "DAILY SANITATION" : this.simT >= tl.makespan_h ? "DAY COMPLETE" : "RUNNING";
      const statusCol = sim.overtime ? "#d64538" : sim.inSanitation ? "#2892d7" : this.simT >= tl.makespan_h ? "#18964b" : theme.accent;
      const pctDone = sim.totalUnits > 0 ? Math.round((100 * sim.doneUnits) / sim.totalUnits) : 0;

      // Top-left live shift badge
      ctx.save();
      ctx.fillStyle = theme.dark ? "rgba(17,17,16,0.84)" : "rgba(252,252,251,0.9)";
      ctx.strokeStyle = theme.line; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.roundRect?.(12, 10, 246, 44, 7); ctx.fill(); ctx.stroke();

      ctx.fillStyle = statusCol;
      ctx.beginPath(); ctx.arc(24, 24, 4.5, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = theme.text; ctx.font = "700 12px ui-monospace, Menlo, monospace"; ctx.textAlign = "left";
      ctx.fillText(`${fmtClock(this.simT)} / ${fmtClock(tl.hours_available)}`, 35, 28);
      ctx.fillStyle = statusCol; ctx.font = "700 10px system-ui, sans-serif";
      ctx.fillText(statusText, 148, 28);
      ctx.fillStyle = theme.text2; ctx.font = "500 10.5px system-ui, sans-serif";
      ctx.fillText(`Completed: ${pctDone}% (${num(sim.doneUnits)} ${this.result.pack.unit}) · WIP: ${sim.wipLots} lots`, 20, 45);

      // Bottom-left disclaimer (model honesty!)
      ctx.fillStyle = theme.text3; ctx.font = "500 10.5px system-ui, sans-serif"; ctx.textAlign = "left";
      ctx.fillText("Schematic view of pooled stations & simulated lots · Drag to orbit, scroll to zoom, click any station", 12, ch - 10);
      ctx.restore();
    }

    /* ---- SYNCHRONIZED SIMULATED DAY GANTT ---- */
    _drawGantt(theme) {
      const gc = this.ganttCanvas;
      if (!gc || !this.plan?.timeline) return;
      const tl = this.plan.timeline;
      const flowSteps = this.result.steps.filter((s) => s.kind !== "daily");
      const rowH = 22, padT = 24, padB = 24, padL = Math.min(168, Math.max(108, gc.clientWidth * 0.24)), padR = 18;
      this._ganttPadL = padL;
      const targetH = padT + flowSteps.length * rowH + padB;
      if (gc.style.height !== targetH + "px") gc.style.height = targetH + "px";

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const cw = gc.clientWidth || 760, ch = targetH;
      if (gc.width !== Math.round(cw * dpr) || gc.height !== Math.round(ch * dpr)) {
        gc.width = Math.round(cw * dpr);
        gc.height = Math.round(ch * dpr);
      }

      const ctx = this.gctx;
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.fillStyle = theme.surface;
      ctx.fillRect(0, 0, cw, ch);

      const maxH = this.maxHours();
      const xOf = (h) => padL + (clamp(h, 0, maxH) / maxH) * (cw - padL - padR);
      const availX = xOf(tl.hours_available);

      // Overtime shaded band
      if (tl.makespan_h > tl.hours_available) {
        ctx.fillStyle = "rgba(214,69,56,0.10)";
        ctx.fillRect(availX, padT, cw - padR - availX, flowSteps.length * rowH);
      }
      // Sanitation band
      if (tl.sanitation_h > 0) {
        const sanEndX = xOf(tl.base_hours);
        ctx.fillStyle = "rgba(40,146,215,0.09)";
        ctx.fillRect(availX, padT, Math.max(0, sanEndX - availX), flowSteps.length * rowH);
      }

      // Hour gridlines
      const stepH = maxH <= 10 ? 1 : maxH <= 20 ? 2 : 4;
      ctx.font = "500 10.5px ui-monospace, Menlo, monospace";
      ctx.textAlign = "center";
      for (let h = 0; h <= maxH + 0.01; h += stepH) {
        const gx = xOf(h);
        ctx.strokeStyle = theme.line; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(gx, padT); ctx.lineTo(gx, ch - padB); ctx.stroke();
        ctx.fillStyle = theme.text3;
        ctx.fillText(`${h}h`, gx, ch - 7);
      }

      // Row stripes + step labels
      const stepIdx = new Map();
      flowSteps.forEach((st, i) => {
        stepIdx.set(st.id, i);
        const y = padT + i * rowH;
        const isBn = this.plan.bottleneck?.step === st.id;
        const isSel = this.selectedStep === st.id;
        if (isSel) { ctx.fillStyle = shade(theme.accent, 1, 0.14); ctx.fillRect(0, y, cw, rowH); }
        else if (isBn) { ctx.fillStyle = "rgba(214,69,56,0.07)"; ctx.fillRect(0, y, cw, rowH); }
        else if (i % 2 === 1) { ctx.fillStyle = theme.dark ? "rgba(255,255,255,0.02)" : "rgba(0,0,0,0.02)"; ctx.fillRect(0, y, cw, rowH); }

        ctx.fillStyle = isBn ? "#d64538" : theme.text;
        ctx.font = `${isBn || isSel ? "700" : "500"} 11px system-ui, sans-serif`;
        ctx.textAlign = "right";
        const label = st.name.length > 22 ? st.name.slice(0, 21) + "…" : st.name;
        ctx.fillText(label, padL - 8, y + rowH * 0.68);
      });

      // Campaign blocks + changeovers
      this.ganttHitBoxes = [];
      const pNames = Object.fromEntries(this.result.products.map((p) => [p.id, p.name]));
      (tl.blocks || []).forEach((b) => {
        const i = stepIdx.get(b.step);
        if (i == null) return;
        const y = padT + i * rowH + 4;
        const bh = rowH - 8;
        const x0 = xOf(b.start), xc = xOf(b.change_end), x1 = xOf(b.end);
        const col = this.layout.pColors[b.product] || "#2a78d6";

        // Changeover segment (amber)
        if (xc > x0 + 0.5) {
          ctx.fillStyle = "#d98a00";
          ctx.fillRect(x0, y, Math.max(1.5, xc - x0), bh);
        }
        // Active production segment
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.roundRect?.(xc, y, Math.max(2, x1 - xc), bh, 2.5);
        ctx.fill();

        this.ganttHitBoxes.push({
          x: x0, y, w: Math.max(4, x1 - x0), h: bh,
          tip: `${flowSteps[i].name} · ${pNames[b.product] || b.product} (${MODE_META[b.mode]?.label || b.mode})\n${fmtClock(b.start)} to ${fmtClock(b.end)} (${num(b.end - b.start, 2)} h)\n${b.lots} lot${b.lots === 1 ? "" : "s"} · ${num(b.qty)} ${this.result.pack.unit}${b.change_end > b.start ? `\nIncludes ${Math.round((b.change_end - b.start) * 60)} min changeover` : ""}`,
        });
      });

      // Available production limit line
      ctx.save();
      ctx.strokeStyle = "#d64538"; ctx.lineWidth = 1.5; ctx.setLineDash([4, 3]);
      ctx.beginPath(); ctx.moveTo(availX, padT - 4); ctx.lineTo(availX, ch - padB); ctx.stroke();
      ctx.restore();
      ctx.fillStyle = "#d64538"; ctx.font = "600 10px system-ui, sans-serif"; ctx.textAlign = "right";
      ctx.fillText(`Avail ${num(tl.hours_available, 1)}h`, Math.min(cw - padR, availX - 4), 14);
      if (tl.sanitation_h > 0) {
        ctx.fillStyle = "#2892d7"; ctx.textAlign = "left";
        ctx.fillText(`Sanitation ${num(tl.sanitation_h, 1)}h`, Math.min(cw - 88, availX + 4), 14);
      }

      // Live playhead
      const px = xOf(this.simT);
      ctx.strokeStyle = theme.accent; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(px, padT - 6); ctx.lineTo(px, ch - padB + 2); ctx.stroke();
      ctx.fillStyle = theme.accent;
      ctx.beginPath(); ctx.moveTo(px - 5, padT - 9); ctx.lineTo(px + 5, padT - 9); ctx.lineTo(px, padT - 2); ctx.closePath(); ctx.fill();

      ctx.restore();
    }
  }

  /* ============================================================================
   * Product Flow, Branching & Loss Pipeline SVG (for Visual tab)
   * ========================================================================== */
  function renderFlowPipelineSVG(result, plan) {
    const flowSteps = result.steps.filter((s) => s.kind !== "daily");
    const products = result.products;
    const pColors = productColorMap(products);
    const colW = 104, padL = 132, padR = 130, padT = 36, padB = 38;
    const W = Math.max(760, padL + flowSteps.length * colW + padR);
    const laneH = Math.max(46, Math.min(64, 210 / Math.max(1, products.length)));
    const H = padT + products.length * laneH + padB;

    const byKey = new Map();
    plan.rows.forEach((r) => byKey.set(`${r.step}:${r.product}`, r));
    const totalIn = products.reduce((s, p) => s + (result.demand[p.id] || 0), 0) || 1;

    let svg = `<svg class="chart flow-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Product routing, mode assignment and loss pipeline">`;

    // Phase headers & step columns
    flowSteps.forEach((st, si) => {
      const cx = padL + si * colW + colW / 2;
      const isBn = plan.bottleneck?.step === st.id;
      svg += `<line class="gridline" x1="${cx}" x2="${cx}" y1="${padT - 8}" y2="${H - padB + 4}"/>`;
      const short = st.name.length > 14 ? st.name.slice(0, 13) + "…" : st.name;
      svg += `<text x="${cx}" y="16" text-anchor="middle" class="${isBn ? "bn-lbl" : ""}" data-tip="${esc(`${st.name} (${st.phase})${isBn ? "\nPrimary bottleneck" : ""}`)}">${esc(short)}</text>`;
      svg += `<text x="${cx}" y="29" text-anchor="middle" style="font-size:10px;fill:var(--text-3)">${esc(st.phase)}</text>`;
    });

    // Product ribbons & nodes
    products.forEach((prod, pi) => {
      const cy = padT + pi * laneH + laneH / 2;
      const col = pColors[prod.id];
      const qtyIn = result.demand[prod.id] || 0;
      let curQty = qtyIn;
      const strokeW = clamp(2.5 + (qtyIn / totalIn) * 8, 2.5, 10);

      // Left product label
      svg += `<circle cx="14" cy="${cy}" r="5" fill="${col}"/>`;
      svg += `<text class="strong" x="25" y="${cy - 2}">${esc(prod.name)}</text>`;
      svg += `<text x="25" y="${cy + 12}" style="font-size:11px">${num(qtyIn)} ${esc(result.pack.unit)}/d</text>`;

      // Path points through only the steps this product visits!
      const visited = [];
      flowSteps.forEach((st, si) => {
        const row = byKey.get(`${st.id}:${prod.id}`);
        if (row) visited.push({ si, cx: padL + si * colW + colW / 2, row });
      });

      // Draw smooth ribbon connecting entrance -> visited steps -> exit (arching neatly over skipped steps!)
      let pathD = `M ${padL - 12} ${cy}`;
      let prevX = padL - 12, prevSi = -1;
      visited.forEach((v) => {
        const skipped = v.si - prevSi > 1;
        if (skipped) {
          const midX = (prevX + v.cx) / 2;
          pathD += ` Q ${midX} ${cy - laneH * 0.42} ${v.cx} ${cy}`;
        } else {
          pathD += ` L ${v.cx} ${cy}`;
        }
        prevX = v.cx; prevSi = v.si;
      });
      const outX = W - padR + 12;
      pathD += ` L ${outX} ${cy}`;
      svg += `<path d="${pathD}" fill="none" stroke="${col}" stroke-opacity="0.45" stroke-width="${strokeW.toFixed(1)}" stroke-linecap="round"/>`;

      // Draw step nodes
      visited.forEach((v) => {
        const r = v.row;
        const dmg = Number(r.damage_pct) || 0;
        const lost = curQty * (dmg / 100);
        curQty -= lost;
        const mCol = MODE_META[r.mode]?.color || "#2a78d6";
        const ring = r.tier === "proven" ? "var(--surface)" : TIER_COLORS[r.tier];
        svg += `<g data-tip="${esc(`${prod.name} @ ${r.step_name}\nMode: ${MODE_META[r.mode].label} (${r.stations} stn)\nReadiness: TRL ${r.trl[0]}–${r.trl[2]} (${r.tier})\nEst. step loss: ${num(dmg, 2)}% (${num(lost, 1)} ${result.pack.unit}/d)`)}">`;
        svg += `<circle cx="${v.cx}" cy="${cy}" r="11" fill="${mCol}" stroke="${ring}" stroke-width="${r.tier === "proven" ? 2 : 3}"/>`;
        svg += `<text x="${v.cx}" y="${cy + 3.5}" text-anchor="middle" style="fill:#fff;font-size:10px;font-weight:700">${MODE_META[r.mode].short}</text>`;
        svg += `</g>`;
      });

      // Right saleable output & loss summary
      const lossPct = qtyIn > 0 ? 100 * (1 - curQty / qtyIn) : 0;
      svg += `<text class="strong" x="${outX + 8}" y="${cy - 2}">${num(curQty)} ${esc(result.pack.unit)}</text>`;
      svg += `<text x="${outX + 8}" y="${cy + 12}" style="font-size:11px;fill:${lossPct > 2.5 ? "var(--serious)" : "var(--text-3)"}">-${num(lossPct, 1)}% loss</text>`;
    });

    svg += `</svg>`;
    return svg + `<div class="legend">
      <span><i style="background:${MODE_META.human.color}"></i>H = Human</span>
      <span><i style="background:${MODE_META.hybrid.color}"></i>A = Assisted</span>
      <span><i style="background:${MODE_META.robot.color}"></i>R = Robot</span>
      <span><i style="background:${TIER_COLORS.pilot}"></i>Amber ring = Pilot TRL</span>
      <span><i style="background:${TIER_COLORS.research}"></i>Red ring = Research TRL</span>
      <span class="meta">Curved arcs show steps a product bypasses</span>
    </div>`;
  }

  /* ============================================================================
   * Building Tab Visuals: 2D Schematic Blueprint + Clear-Height Elevation SVG
   * ========================================================================== */
  function renderBuildingBlueprintSVG(result, plan) {
    const lay = computeFacilityLayout(result, plan);
    const W = 560, pad = 28;
    const sc = (W - pad * 2) / lay.totalL;
    const bh = Math.max(180, Math.min(280, lay.W * sc));
    const scY = bh / lay.W;
    const H = bh + pad * 2 + 10;
    const ox = pad, oy = pad;

    let s = `<svg class="chart blueprint-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Schematic building floor blueprint">`;
    // Real building perimeter
    s += `<rect x="${ox}" y="${oy}" width="${lay.L * sc}" height="${bh}" rx="4" fill="var(--surface-2)" stroke="${lay.fits ? "var(--line-strong)" : "var(--bad)"}" stroke-width="2"/>`;
    if (!lay.fits) {
      s += `<rect x="${ox + lay.L * sc}" y="${oy}" width="${(lay.totalL - lay.L) * sc}" height="${bh}" fill="var(--bad-bg)" stroke="var(--bad)" stroke-width="1.5" stroke-dasharray="5 3"/>`;
      s += `<text x="${ox + (lay.L + (lay.totalL - lay.L) / 2) * sc}" y="${oy + bh / 2}" text-anchor="middle" style="fill:var(--bad);font-weight:700">+${num(lay.overflowM2)} m²</text>`;
    }

    // Dimensions
    s += `<text x="${ox + (lay.L * sc) / 2}" y="${oy - 9}" text-anchor="middle" class="strong">${num(lay.L)} m × ${num(lay.W)} m (${num(plan.space.floor_m2)} m²)</text>`;

    // Docks / Entry-Exit
    [lay.inboundDock, lay.outboundDock].forEach((d, idx) => {
      const rx = ox + d.x * sc, ry = oy + d.y * scY, rw = d.w * sc, rh = d.d * scY;
      s += `<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" rx="3" fill="var(--warn-bg)" stroke="var(--s4)" stroke-width="1" data-tip="${esc(`${d.label}\nTotal entry/exit & staging: ${num(plan.space.dock_m2)} m²`)}"/>`;
      if (rw > 14) s += `<text transform="translate(${rx + rw / 2 + 3},${ry + rh / 2}) rotate(-90)" text-anchor="middle" style="font-size:10px;fill:var(--warn)">${esc((idx === 0 ? lay.entryLabel : lay.exitLabel).toUpperCase().slice(0, 14))}</text>`;
    });

    // Storage zones
    lay.storageBoxes.forEach((sb) => {
      const rx = ox + sb.x * sc, ry = oy + sb.y * scY, rw = sb.w * sc, rh = sb.d * scY;
      s += `<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" rx="3" fill="${shade(sb.color, 1, 0.22)}" stroke="${sb.color}" stroke-width="1.5" data-tip="${esc(`${sb.zone.names.join(", ")} room\n${sb.zone.temp_c[0]} to ${sb.zone.temp_c[1]} °C · ${num(sb.zone.pallets, 1)} pallets\n${num(sb.zone.area_m2)} m²`)}"/>`;
      if (rw > 56 && rh > 28) {
        s += `<text x="${rx + rw / 2}" y="${ry + rh / 2 - 2}" text-anchor="middle" class="strong" style="font-size:11px">${esc(sb.zone.names.join(", "))}</text>`;
        s += `<text x="${rx + rw / 2}" y="${ry + rh / 2 + 11}" text-anchor="middle" style="font-size:10px">${sb.zone.temp_c[0]}–${sb.zone.temp_c[1]}°C · ${num(sb.zone.area_m2)} m²</text>`;
      }
    });

    // Conflict walls
    lay.barriers.forEach((b) => {
      s += `<line x1="${ox + b.x * sc}" x2="${ox + b.x * sc}" y1="${oy + b.y0 * scY}" y2="${oy + b.y1 * scY}" stroke="var(--bad)" stroke-width="3" data-tip="Separated by temperature or ethylene conflict"/>`;
    });

    // Stations
    lay.stations.forEach((st) => {
      const rx = ox + st.x * sc, ry = oy + st.y * scY, rw = st.w * sc, rh = st.d * scY;
      const col = MODE_META[st.mode]?.color || "#2a78d6";
      s += `<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" rx="2.5" fill="${shade(col, 1, 0.28)}" stroke="${col}" stroke-width="1.2" data-tip="${esc(`${st.stepName} (${MODE_META[st.mode].label})\n${st.stations} station${st.stations === 1 ? "" : "s"} · ${num(st.stations * st.footprint_m2)} m² footprint`)}"/>`;
      if (rw > 26 && rh > 15) {
        s += `<text x="${rx + rw / 2}" y="${ry + rh / 2 + 3.5}" text-anchor="middle" style="font-size:9.5px;fill:var(--text);font-weight:600">${st.stations}×${MODE_META[st.mode].short}</text>`;
      }
    });

    // Free space indicator
    const free = Math.max(0, plan.space.floor_m2 - plan.space.required_m2);
    s += `<text x="${ox}" y="${H - 6}" style="font-size:11px;fill:var(--text-3)">Used ${num(plan.space.required_m2)} m² (${num(plan.space.use_pct)}%) · ${lay.fits ? `Free ${num(free)} m²` : `Short by ${num(lay.overflowM2)} m²`}</text>`;
    s += `</svg>`;
    return s + `<div class="legend">
      <span><i style="background:${MODE_META.human.color}"></i>Human (H)</span>
      <span><i style="background:${MODE_META.hybrid.color}"></i>Assisted (A)</span>
      <span><i style="background:${MODE_META.robot.color}"></i>Robot (R)</span>
      <span><i style="background:var(--s4)"></i>Docks ${num(plan.space.dock_m2)} m²</span>
      <span><i style="background:#2892d7"></i>Storage ${num(plan.space.storage_m2)} m²</span>
      ${lay.barriers.length ? `<span><i style="background:var(--bad)"></i>Separation wall</span>` : ""}
    </div>`;
  }

  function renderElevationSVG(result, plan) {
    const f = result.facility, sp = plan.space;
    const H_m = Math.max(3, Number(f.height_m) || 9);
    const levels = clamp(sp.rack_levels || 1, 1, 5);
    const W = 380, H = 220, groundY = 186, topPad = 24;
    const scY = (groundY - topPad) / Math.max(H_m, 4);
    const bTop = groundY - H_m * scY;
    const clearH = 1.0 * scY;

    let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Clear height and pallet rack cross section">`;
    // Building shell
    s += `<rect x="52" y="${bTop}" width="312" height="${H_m * scY}" fill="var(--surface-2)" stroke="var(--line-strong)" stroke-width="1.5"/>`;
    // 1m clearance zone
    s += `<rect x="52" y="${bTop}" width="312" height="${clearH}" fill="var(--line)" fill-opacity="0.45"/>`;
    s += `<text x="60" y="${bTop + Math.max(11, clearH / 2 + 3)}" text-anchor="start" style="font-size:10px;fill:var(--text-3)">1.0 m overhead clearance</text>`;
    // Height ruler
    s += `<line x1="40" x2="40" y1="${bTop}" y2="${groundY}" stroke="var(--accent)" stroke-width="1.8"/>`;
    s += `<text x="34" y="${(bTop + groundY) / 2 + 4}" text-anchor="end" class="strong" style="fill:var(--accent)">${num(H_m, 1)} m</text>`;

    // Pallet rack stack (if storage zones exist)
    const hasZones = (sp.zones || []).length > 0;
    if (hasZones) {
      const lvlH = sp.profile === "warehouse" ? 2.0 : Math.min(1.8, (H_m - 1.0) * 0.85);
      for (let lv = 0; lv < levels; lv++) {
        const y = groundY - (lv + 1) * lvlH * scY;
        const ph = lvlH * 0.72 * scY;
        s += `<rect x="74" y="${y + lvlH * 0.18 * scY}" width="76" height="${ph}" rx="2" fill="var(--s1)" fill-opacity="0.72" stroke="var(--s1)" data-tip="Storage level ${lv + 1}"/>`;
        s += `<line x1="68" x2="156" y1="${y + lvlH * 0.95 * scY}" y2="${y + lvlH * 0.95 * scY}" stroke="var(--text-2)" stroke-width="2"/>`;
      }
      s += `<line x1="70" x2="70" y1="${groundY - levels * lvlH * scY}" y2="${groundY}" stroke="var(--text-2)" stroke-width="2"/>`;
      s += `<line x1="154" x2="154" y1="${groundY - levels * lvlH * scY}" y2="${groundY}" stroke="var(--text-2)" stroke-width="2"/>`;
      s += `<text x="112" y="${groundY + 15}" text-anchor="middle" class="strong">${levels} storage level${levels === 1 ? "" : "s"}</text>`;
    } else {
      s += `<text x="112" y="${groundY - (H_m * scY) * 0.35}" text-anchor="middle" style="font-size:11px;fill:var(--text-3)">No pallet racking</text>`;
      s += `<text x="112" y="${groundY + 15}" text-anchor="middle" class="strong">Open floor</text>`;
    }

    // Scale references: Human (1.8m), Assisted (2.4m), Robot cell (3.2m)
    const refs = [
      { x: 196, w: 32, h: 1.75, col: MODE_META.human.color, lbl: "Human", sub: "1.8 m" },
      { x: 244, w: 40, h: 2.2, col: MODE_META.hybrid.color, lbl: "Assisted", sub: "2.2 m" },
      { x: 300, w: 48, h: 3.0, col: MODE_META.robot.color, lbl: "Robot", sub: "3.0 m" },
    ];
    refs.forEach((rf) => {
      const rh = Math.min(Math.max(1.0, H_m - 0.65), rf.h) * scY;
      s += `<rect x="${rf.x}" y="${groundY - rh}" width="${rf.w}" height="${rh}" rx="3" fill="${shade(rf.col, 1, 0.3)}" stroke="${rf.col}" stroke-width="1.5"/>`;
      s += `<text x="${rf.x + rf.w / 2}" y="${groundY - rh - 4}" text-anchor="middle" style="font-size:10px">${rf.sub}</text>`;
      s += `<text x="${rf.x + rf.w / 2}" y="${groundY + 15}" text-anchor="middle" style="font-size:11px">${rf.lbl}</text>`;
    });

    s += `<line x1="36" x2="370" y1="${groundY}" y2="${groundY}" stroke="var(--line-strong)" stroke-width="2"/>`;
    s += `</svg>`;
    return s;
  }

  /* ============================================================================
   * Process Tab Visual: Interactive Phase Pipeline Ribbon
   * ========================================================================== */
  function renderProcessRibbon(result, plan) {
    const groups = [];
    const byPhase = new Map();
    result.steps.forEach((step) => {
      const rows = plan.rows.filter((r) => r.step === step.id);
      if (!rows.length) return;
      const ph = step.phase || "Process";
      if (!byPhase.has(ph)) { const g = { name: ph, steps: [] }; byPhase.set(ph, g); groups.push(g); }
      const modes = [...new Set(rows.map((r) => r.mode))];
      const stations = [...new Map(rows.map((r) => [r.mode, r.stations])).values()].reduce((a, b) => a + b, 0);
      const util = Math.max(...rows.map((r) => r.utilisation || 0));
      const worstTrl = Math.min(...rows.map((r) => r.trl[1]));
      const tier = worstTrl >= 8 ? "proven" : worstTrl >= 6 ? "pilot" : "research";
      const isBn = plan.bottleneck?.step === step.id;
      byPhase.get(ph).steps.push({ step, modes, stations, util, tier, isBn });
    });

    const html = groups.map((g) => {
      const pills = g.steps.map((s) => {
        const modeSegs = s.modes.map((m) => `<i style="background:${MODE_META[m].color}" title="${MODE_META[m].label}"></i>`).join("");
        const utilW = s.step.kind === "daily" ? 0 : clamp(s.util, 0, 100);
        return `<button type="button" class="ribbon-step ${s.isBn ? "is-bn" : ""}" data-jump-step="${esc(s.step.id)}" data-tip="${esc(`${s.step.name}\nModes: ${s.modes.map((m) => MODE_META[m].label).join(", ")}\nStations: ${s.stations} · Busy: ${s.step.kind === "daily" ? "Daily" : num(s.util, 1) + "%"}\nReadiness: ${s.tier}`)}">
          <div class="ribbon-top"><span class="ribbon-modes">${modeSegs}</span><span class="ribbon-tier" style="background:${TIER_COLORS[s.tier]}"></span></div>
          <div class="ribbon-name">${esc(s.step.name)}</div>
          <div class="ribbon-meta"><span>${s.stations} stn</span><span>${s.step.kind === "daily" ? "daily" : Math.round(s.util) + "%"}</span></div>
          <div class="ribbon-bar"><i style="width:${utilW}%;background:${utilColor(s.util)}"></i></div>
        </button>`;
      }).join("");
      return `<div class="ribbon-phase"><div class="ribbon-phase-title">${esc(g.name)}</div><div class="ribbon-steps">${pills}</div></div>`;
    }).join("");

    return `<div class="card">
      <div class="bar-row"><div><h2>Process flow at a glance</h2><p class="sub">Color shows automation mode; bar shows utilisation; dot shows readiness. Click any step to jump to its row.</p></div>
      <div class="legend" style="margin:0"><span><i style="background:${MODE_META.human.color}"></i>Human</span><span><i style="background:${MODE_META.hybrid.color}"></i>Assisted</span><span><i style="background:${MODE_META.robot.color}"></i>Robot</span><span><i style="background:#d64538"></i>Bottleneck</span></div></div>
      <div class="ribbon">${html}</div>
    </div>`;
  }

  /* ============================================================================
   * Verdict Tab Visual: Cost vs. Schedule Uncertainty Frontier SVG
   * ========================================================================== */
  function renderFrontierChart(result) {
    const plans = result.plans;
    const W = 560, H = 224, L = 66, R = 22, T = 18, B = 34;
    const avail = plans[0]?.central?.hours_available || 14;
    const maxX = Math.max(avail * 1.15, ...plans.map((p) => p.metrics.makespan_h.p90)) * 1.05;
    const minX = Math.max(0, Math.min(...plans.map((p) => p.metrics.makespan_h.p10)) * 0.75);
    const maxY = Math.max(...plans.map((p) => p.metrics.cost_per_unit.p90)) * 1.1;
    const minY = Math.max(0, Math.min(...plans.map((p) => p.metrics.cost_per_unit.p10)) * 0.82);

    const x = (v) => L + ((v - minX) / Math.max(0.1, maxX - minX)) * (W - L - R);
    const y = (v) => T + (1 - (v - minY) / Math.max(0.001, maxY - minY)) * (H - T - B);
    const planCols = { human: MODE_META.human.color, hybrid: MODE_META.hybrid.color, robot: MODE_META.robot.color, custom: "#e04f3e" };
    const verdictStroke = { workable: "var(--good)", risky: "var(--warn)", unproven: "var(--serious)", blocked: "var(--bad)" };

    let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Cost versus schedule time uncertainty frontier">`;
    // Overtime shaded zone
    const ax = x(avail);
    if (ax < W - R) {
      s += `<rect x="${ax}" y="${T}" width="${W - R - ax}" height="${H - T - B}" fill="var(--bad-bg)" fill-opacity="0.55"/>`;
      s += `<line x1="${ax}" x2="${ax}" y1="${T}" y2="${H - B}" stroke="var(--bad)" stroke-width="1.4" stroke-dasharray="4 3"/>`;
      s += `<text x="${Math.min(W - R - 4, ax + 5)}" y="${T + 13}" style="fill:var(--bad);font-size:10.5px;font-weight:600">Over shift (${num(avail, 1)}h)</text>`;
    }

    // Horizontal & vertical gridlines
    for (let i = 0; i <= 3; i++) {
      const vy = minY + ((maxY - minY) * i) / 3;
      const py = y(vy);
      s += `<line class="gridline" x1="${L}" x2="${W - R}" y1="${py}" y2="${py}"/>`;
      s += `<text x="${L - 8}" y="${py + 4}" text-anchor="end">${fmtMoney(vy)}</text>`;
    }
    for (let i = 0; i <= 4; i++) {
      const vx = minX + ((maxX - minX) * i) / 4;
      const px = x(vx);
      s += `<line class="gridline" x1="${px}" x2="${px}" y1="${T}" y2="${H - B}"/>`;
      s += `<text x="${px}" y="${H - 14}" text-anchor="middle">${num(vx, 1)}h</text>`;
    }
    s += `<text x="${(L + W - R) / 2}" y="${H - 1}" text-anchor="middle" style="font-size:11px">Day's makespan (hours, P10 to P90)</text>`;

    // Crosshairs + uncertainty ellipses for each plan
    plans.forEach((p) => {
      const mx = p.metrics.makespan_h, cy = p.metrics.cost_per_unit;
      const col = planCols[p.id] || "#2a78d6";
      const isRec = p.id === result.recommended;
      const x10 = x(mx.p10), x50 = x(mx.p50), x90 = x(mx.p90);
      const y10 = y(cy.p10), y50 = y(cy.p50), y90 = y(cy.p90);
      const tip = `${p.label} (${p.verdict.label})\nCost/${result.pack.unit}: ${fmtMoney(cy.p50)} (${fmtMoney(cy.p10)} to ${fmtMoney(cy.p90)})\nMakespan: ${num(mx.p50, 1)}h (${num(mx.p10, 1)}h to ${num(mx.p90, 1)}h)\nOn time: ${Math.round(p.on_time_prob * 100)}%`;

      // Translucent P10-P90 uncertainty box
      s += `<rect x="${Math.min(x10, x90)}" y="${Math.min(y10, y90)}" width="${Math.max(4, Math.abs(x90 - x10))}" height="${Math.max(4, Math.abs(y10 - y90))}" rx="6" fill="${col}" fill-opacity="${isRec ? 0.16 : 0.08}" stroke="${col}" stroke-opacity="0.35" stroke-width="1"/>`;
      // Crosshair whiskers
      s += `<line x1="${x10}" x2="${x90}" y1="${y50}" y2="${y50}" stroke="${col}" stroke-width="2" stroke-linecap="round"/>`;
      s += `<line x1="${x50}" x2="${x50}" y1="${y10}" y2="${y90}" stroke="${col}" stroke-width="2" stroke-linecap="round"/>`;
      // Median marker
      s += `<circle cx="${x50}" cy="${y50}" r="${isRec ? 7 : 5.5}" fill="${col}" stroke="${verdictStroke[p.verdict.code]}" stroke-width="${isRec ? 3 : 2}" data-tip="${esc(tip)}"/>`;
      const dy = p.id === "hybrid" ? 16 : -9;
      s += `<text x="${x50 + 9}" y="${y50 + dy}" class="strong" style="font-size:11px;fill:${col};paint-order:stroke;stroke:var(--surface);stroke-width:3px;stroke-linejoin:round">${esc(p.label)}</text>`;
    });

    s += `</svg>`;
    return s + `<div class="legend"><span>Lower-left is faster and cheaper. Boxes span P10–P90 uncertainty; dot border shows verdict.</span></div>`;
  }

  /* ============================================================================
   * Main Visual Tab Renderer & Lifecycle Manager
   * ========================================================================== */
  let activeTwin = null;
  let activeState = { viewMode: "iso", overlay: "mode", subPanel: "gantt", speed: 1, selectedStep: null, showRoutes: true, showRoof: false };

  function renderVisualView(container, result, plan, handlers) {
    const human = result.plans.find((p) => p.id === "human");
    const u = result.pack.unit;
    const robotStations = [...new Map(plan.rows.filter((r) => r.mode === "robot").map((r) => [r.step, r.stations])).values()].reduce((a, b) => a + b, 0);
    const totalStations = [...new Map(plan.rows.map((r) => [`${r.step}|${r.mode}`, r.stations])).values()].reduce((a, b) => a + b, 0);
    const costDelta = human && plan.id !== "human" ? ((plan.metrics.cost_per_unit.p50 - human.metrics.cost_per_unit.p50) / Math.max(1e-6, human.metrics.cost_per_unit.p50)) * 100 : null;
    const fteDelta = human && plan.id !== "human" ? plan.metrics.fte.p50 - human.metrics.fte.p50 : null;

    const planButtons = result.plans.map((p) => {
      const dotCol = { workable: "var(--good)", risky: "var(--warn)", unproven: "var(--serious)", blocked: "var(--bad)" }[p.verdict.code];
      return `<button type="button" data-vplan="${p.id}" aria-pressed="${p.id === plan.id}"><i class="vdot" style="background:${dotCol}"></i>${esc(p.label)}</button>`;
    }).join("");

    const prodLegend = result.products.map((p, i) => `<span><i style="background:${PROD_PALETTE[i % PROD_PALETTE.length]}"></i>${esc(p.name)} (${num(result.demand[p.id])} ${esc(u)})</span>`).join("");

    const kpis = [
      { label: `Cost / ${u}`, val: fmtMoney(plan.metrics.cost_per_unit.p50), delta: costDelta == null ? "baseline" : `${costDelta > 0 ? "+" : ""}${Math.round(costDelta)}% vs humans`, good: costDelta != null && costDelta < 0 },
      { label: "Full-time staff", val: `${num(plan.metrics.fte.p50)} FTE`, delta: fteDelta == null ? "baseline" : `${fteDelta > 0 ? "+" : ""}${num(fteDelta)} FTE`, good: fteDelta != null && fteDelta < 0 },
      { label: "Stations / Robots", val: `${totalStations} (${robotStations} robot)`, delta: `${plan.space.zones.length} storage room${plan.space.zones.length === 1 ? "" : "s"}` },
      { label: "Floor used", val: `${num(plan.space.use_pct)}%`, delta: plan.space.fits ? `${num(plan.space.required_m2)} / ${num(plan.space.floor_m2)} m²` : `Overflow +${num(plan.space.required_m2 - plan.space.floor_m2)} m²`, bad: !plan.space.fits },
      { label: "Simulated day", val: `${num(plan.central.makespan_h, 1)}h / ${num(plan.central.hours_available, 1)}h`, delta: `${Math.round(plan.on_time_prob * 100)}% on time`, bad: plan.on_time_prob < 0.8 },
    ];

    container.innerHTML = `
      <div class="lede">
        <h1>Inside the ${num(result.facility.length_m)} × ${num(result.facility.width_m)} × ${num(result.facility.height_m)} m facility</h1>
        <p>Interactive schematic of <strong>${esc(plan.label)}</strong> playing back the simulated working day. Switch plans, orbit the building, or click any station to inspect and reassign it.</p>
      </div>
      <div class="vis-toolbar">
        <div class="seg" role="group" aria-label="Plan visualised">${planButtons}</div>
        <div class="vis-controls">
          <div class="seg" role="group" aria-label="Camera view">
            <button type="button" data-vmode="iso" aria-pressed="${activeState.viewMode === "iso"}">3D Isometric</button>
            <button type="button" data-vmode="top" aria-pressed="${activeState.viewMode === "top"}">2D Blueprint</button>
            <button type="button" data-vmode="elev" aria-pressed="${activeState.viewMode === "elev"}">Height Cutaway</button>
          </div>
          <div class="seg" role="group" aria-label="Colour overlay">
            <button type="button" data-vover="mode" aria-pressed="${activeState.overlay === "mode"}">Modes</button>
            <button type="button" data-vover="util" aria-pressed="${activeState.overlay === "util"}">Utilisation</button>
            <button type="button" data-vover="trl" aria-pressed="${activeState.overlay === "trl"}">Readiness</button>
          </div>
        </div>
      </div>
      <div class="vis-kpis">${kpis.map((k) => `<div class="vis-kpi ${k.bad ? "is-bad" : ""}"><span>${esc(k.label)}</span><strong>${esc(k.val)}</strong><small class="${k.good ? "is-good" : k.bad ? "is-bad" : ""}">${esc(k.delta)}</small></div>`).join("")}</div>
      <div class="vis-stage-wrap">
        <div class="card vis-stage-card">
          <div class="vis-stage-top">
            <div class="vis-playbar">
              <button type="button" id="vis-play" class="primary">${activeTwin && !activeTwin.playing ? "▶ Play day" : "⏸ Pause"}</button>
              <div class="seg" role="group" aria-label="Playback speed">
                ${[1, 3, 8].map((sp) => `<button type="button" data-vspeed="${sp}" aria-pressed="${activeState.speed === sp}">${sp}×</button>`).join("")}
              </div>
              <input id="vis-scrub" type="range" min="0" max="${Math.max(plan.timeline?.base_hours || 16, plan.timeline?.makespan_h || 12).toFixed(2)}" step="0.05" value="${(activeTwin?.simT || 0.6).toFixed(2)}" aria-label="Simulated time of day">
              <span id="vis-clock" class="vis-clock">${fmtClock(activeTwin?.simT || 0.6)}</span>
            </div>
            <div class="vis-cam-btns">
              <label class="vis-chk"><input type="checkbox" id="vis-routes" ${activeState.showRoutes ? "checked" : ""}> Lanes</label>
              <label class="vis-chk"><input type="checkbox" id="vis-roof" ${activeState.showRoof ? "checked" : ""}> Roof</label>
              <button type="button" id="vis-zin" title="Zoom in">+</button>
              <button type="button" id="vis-zout" title="Zoom out">−</button>
              <button type="button" id="vis-reset">Reset view</button>
            </div>
          </div>
          <div class="vis-canvas-box"><canvas id="vis-canvas" aria-label="Interactive 3D facility schematic"></canvas></div>
          <div class="vis-legends">
            <div class="legend" style="margin:0">
              <span><i style="background:${MODE_META.human.color}"></i>Human</span>
              <span><i style="background:${MODE_META.hybrid.color}"></i>Assisted</span>
              <span><i style="background:${MODE_META.robot.color}"></i>Robot</span>
              <span><i style="background:#d64538"></i>Bottleneck / Overflow</span>
            </div>
            <div class="legend" style="margin:0">${prodLegend}</div>
          </div>
        </div>
        <aside class="card vis-inspector" id="vis-inspector"></aside>
      </div>
      <div class="card">
        <div class="bar-row" style="margin-bottom:10px">
          <div>
            <h2 id="vis-sub-title">${activeState.subPanel === "gantt" ? "Simulated working day schedule" : "Product flow, branching and loss"}</h2>
            <p id="vis-sub-desc" class="sub" style="margin:0">${activeState.subPanel === "gantt" ? "Central-case FIFO batch flow synced with the 3D view above. Drag anywhere on the timeline to scrub." : "How each product routes across steps, where automation modes sit, and where product loss occurs."}</p>
          </div>
          <div class="seg" role="group" aria-label="Lower visual">
            <button type="button" data-vsub="gantt" aria-pressed="${activeState.subPanel === "gantt"}">Day Gantt</button>
            <button type="button" data-vsub="flow" aria-pressed="${activeState.subPanel === "flow"}">Product Flow</button>
          </div>
        </div>
        <div id="vis-gantt-wrap" ${activeState.subPanel === "gantt" ? "" : "hidden"}><canvas id="vis-gantt" class="vis-gantt-canvas" aria-label="Simulated working day Gantt chart"></canvas></div>
        <div id="vis-flow-wrap" ${activeState.subPanel === "flow" ? "" : "hidden"}>${renderFlowPipelineSVG(result, plan)}</div>
      </div>`;

    const canvas = document.getElementById("vis-canvas");
    const ganttCanvas = document.getElementById("vis-gantt");
    const prevT = activeTwin ? activeTwin.simT : null;
    const prevPlaying = activeTwin ? activeTwin.playing : null;
    if (activeTwin) activeTwin.destroy();

    activeTwin = new FacilityTwin(canvas, ganttCanvas, {
      onSelectStep: (stepId) => {
        activeState.selectedStep = stepId;
        renderInspector(result, plan, stepId, handlers);
      },
      onTick: (t) => {
        const sc = document.getElementById("vis-scrub");
        const ck = document.getElementById("vis-clock");
        if (sc && document.activeElement !== sc) sc.value = t.toFixed(2);
        if (ck) ck.textContent = fmtClock(t);
      },
    });
    activeTwin.viewMode = activeState.viewMode;
    activeTwin.overlay = activeState.overlay;
    activeTwin.speed = activeState.speed;
    activeTwin.showRoutes = activeState.showRoutes;
    activeTwin.showRoof = activeState.showRoof;
    activeTwin.selectedStep = activeState.selectedStep;
    if (prevT != null) activeTwin.simT = prevT;
    if (prevPlaying != null) activeTwin.playing = prevPlaying;
    activeTwin.setData(result, plan);
    renderInspector(result, plan, activeState.selectedStep, handlers);

    // Wire toolbar & controls
    container.querySelectorAll("[data-vplan]").forEach((b) => (b.onclick = () => handlers.onSelectPlan?.(b.dataset.vplan)));
    container.querySelectorAll("[data-vmode]").forEach((b) => (b.onclick = () => {
      activeState.viewMode = b.dataset.vmode;
      container.querySelectorAll("[data-vmode]").forEach((x) => x.setAttribute("aria-pressed", x === b));
      activeTwin.setViewMode(activeState.viewMode);
    }));
    container.querySelectorAll("[data-vover]").forEach((b) => (b.onclick = () => {
      activeState.overlay = b.dataset.vover;
      container.querySelectorAll("[data-vover]").forEach((x) => x.setAttribute("aria-pressed", x === b));
      activeTwin.setOverlay(activeState.overlay);
    }));
    container.querySelectorAll("[data-vspeed]").forEach((b) => (b.onclick = () => {
      activeState.speed = Number(b.dataset.vspeed);
      container.querySelectorAll("[data-vspeed]").forEach((x) => x.setAttribute("aria-pressed", x === b));
      activeTwin.setSpeed(activeState.speed);
    }));
    container.querySelectorAll("[data-vsub]").forEach((b) => (b.onclick = () => {
      activeState.subPanel = b.dataset.vsub;
      container.querySelectorAll("[data-vsub]").forEach((x) => x.setAttribute("aria-pressed", x === b));
      document.getElementById("vis-gantt-wrap").hidden = activeState.subPanel !== "gantt";
      document.getElementById("vis-flow-wrap").hidden = activeState.subPanel !== "flow";
      const tEl = document.getElementById("vis-sub-title"), dEl = document.getElementById("vis-sub-desc");
      if (tEl) tEl.textContent = activeState.subPanel === "gantt" ? "Simulated working day schedule" : "Product flow, branching and loss";
      if (dEl) dEl.textContent = activeState.subPanel === "gantt" ? "Central-case FIFO batch flow synced with the 3D view above. Drag anywhere on the timeline to scrub." : "How each product routes across steps, where automation modes sit, and where product loss occurs.";
      if (activeState.subPanel === "gantt") activeTwin.draw();
    }));

    const playBtn = document.getElementById("vis-play");
    playBtn.onclick = () => {
      activeTwin.setPlaying(!activeTwin.playing);
      playBtn.textContent = activeTwin.playing ? "⏸ Pause" : "▶ Play day";
    };
    const scrub = document.getElementById("vis-scrub");
    scrub.oninput = () => { activeTwin.simT = Number(scrub.value); activeTwin.draw(); };
    document.getElementById("vis-routes").onchange = (e) => { activeState.showRoutes = e.target.checked; activeTwin.showRoutes = e.target.checked; activeTwin.draw(); };
    document.getElementById("vis-roof").onchange = (e) => { activeState.showRoof = e.target.checked; activeTwin.showRoof = e.target.checked; activeTwin.draw(); };
    document.getElementById("vis-zin").onclick = () => activeTwin.zoomBy(1.2);
    document.getElementById("vis-zout").onclick = () => activeTwin.zoomBy(0.82);
    document.getElementById("vis-reset").onclick = () => activeTwin.resetCamera();
  }

  function renderInspector(result, plan, stepId, handlers) {
    const el = document.getElementById("vis-inspector");
    if (!el) return;
    if (!stepId) {
      // Overview inspector when no station is selected
      const modes = { human: 0, hybrid: 0, robot: 0 };
      const seen = new Set();
      plan.rows.forEach((r) => {
        const k = `${r.step}|${r.mode}`;
        if (!seen.has(k)) { seen.add(k); modes[r.mode] = (modes[r.mode] || 0) + r.stations; }
      });
      const totalStn = modes.human + modes.hybrid + modes.robot || 1;
      const riskRows = plan.rows.filter((r) => r.tier !== "proven");
      el.innerHTML = `
        <h2>Plan anatomy</h2>
        <p class="sub">Click any station in the floor view to inspect or change its automation mode.</p>
        <div class="vis-split-bar" title="Stations by mode">
          ${modes.human ? `<i style="flex:${modes.human};background:${MODE_META.human.color}"></i>` : ""}
          ${modes.hybrid ? `<i style="flex:${modes.hybrid};background:${MODE_META.hybrid.color}"></i>` : ""}
          ${modes.robot ? `<i style="flex:${modes.robot};background:${MODE_META.robot.color}"></i>` : ""}
        </div>
        <dl class="kv" style="margin-top:8px">
          <dt>Human stations</dt><dd>${modes.human} (${Math.round((100 * modes.human) / totalStn)}%)</dd>
          <dt>Assisted stations</dt><dd>${modes.hybrid} (${Math.round((100 * modes.hybrid) / totalStn)}%)</dd>
          <dt>Robot cells</dt><dd>${modes.robot} (${Math.round((100 * modes.robot) / totalStn)}%)</dd>
          <dt>Bottleneck step</dt><dd>${esc(plan.bottleneck?.name || "n/a")}</dd>
          <dt>Rack levels</dt><dd>${plan.space.rack_levels} levels (${num(plan.space.storage_m2)} m²)</dd>
          <dt>Process + aisles</dt><dd>${num(plan.space.process_m2)} m²</dd>
          <dt>Product lost</dt><dd>${num(plan.central.loss_pct, 1)}%</dd>
        </dl>
        <div class="vis-insp-sec">
          <h3>Readiness flags (${riskRows.length})</h3>
          ${riskRows.length ? `<ul class="reasons">${riskRows.slice(0, 5).map((r) => `<li><strong>${esc(r.step_name)}</strong>${r.product !== "*" ? ` (${esc(r.product_name)})` : ""}: TRL ${r.trl[0]}–${r.trl[2]} (${esc(r.tier)})</li>`).join("")}${riskRows.length > 5 ? `<li>+ ${riskRows.length - 5} more in Process</li>` : ""}</ul>` : `<p class="meta">All stations use proven (TRL 8–9) options.</p>`}
        </div>
        <div class="vis-insp-sec">
          <h3>Storage separation</h3>
          ${plan.space.conflicts.length ? `<ul class="reasons">${plan.space.conflicts.map((c) => `<li>${esc(c.reason)}</li>`).join("")}</ul>` : `<p class="meta">All products can share one storage zone.</p>`}
        </div>`;
      return;
    }

    const step = result.steps.find((s) => s.id === stepId);
    const rows = plan.rows.filter((r) => r.step === stepId);
    if (!step || !rows.length) return;
    const isBn = plan.bottleneck?.step === stepId;
    const rowHtml = rows.map((r) => {
      const opts = ["human", "hybrid", "robot"].map((m) => `<option value="${m}" ${m === r.mode ? "selected" : ""}>${MODE_META[m].label}</option>`).join("");
      const tierCls = r.tier === "proven" ? "t-good" : r.tier === "pilot" ? "t-warn" : "t-serious";
      return `<div class="vis-insp-row">
        <div class="bar-row"><strong>${esc(r.product_name)}</strong><span class="tag ${tierCls}">TRL ${r.trl[0]}–${r.trl[2]}</span></div>
        <div class="vis-insp-edit">
          <select data-vis-assign="${esc(`${r.step}:${r.product}`)}" aria-label="Mode for ${esc(r.step_name)} ${esc(r.product_name)}">${opts}</select>
          <span class="meta">${r.stations} stn · ${step.kind === "daily" ? "daily" : num(r.utilisation, 0) + "% busy"} · ${num(r.footprint_m2)} m²</span>
        </div>
        ${r.note ? `<p class="meta">${esc(r.note)}</p>` : ""}
      </div>`;
    }).join("");

    el.innerHTML = `
      <div class="bar-row"><h2>${esc(step.name)}</h2><button type="button" id="vis-insp-close" style="min-height:28px;padding:2px 8px">Overview</button></div>
      <p class="sub">${esc(step.phase)} phase${isBn ? " · Primary bottleneck" : ""}. Reassigning creates or updates Your plan.</p>
      <div class="vis-insp-list">${rowHtml}</div>`;
    document.getElementById("vis-insp-close").onclick = () => {
      activeState.selectedStep = null;
      if (activeTwin) { activeTwin.selectedStep = null; activeTwin.draw(); }
      renderInspector(result, plan, null, handlers);
    };
    el.querySelectorAll("select[data-vis-assign]").forEach((sel) => {
      sel.onchange = () => handlers.onAssign?.(sel.dataset.visAssign, sel.value);
    });
  }

  window.FacilityVisuals = {
    renderVisualView,
    renderBuildingBlueprintSVG,
    renderElevationSVG,
    renderProcessRibbon,
    renderFrontierChart,
    renderFlowPipelineSVG,
    onTabVisible: () => { if (activeTwin) activeTwin.draw(); },
  };
})();
