// Live graph webview: a scope-like strip chart for live watch signals.
// Runs in the VS Code webview (browser). Data arrives from the extension as batches of
// (t, value-per-signal); everything (window, rate, Y range, trigger, cursors) can be changed live.
import uPlot from "uplot";

declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): any; setState(s: unknown): void };
const vscode = acquireVsCodeApi();

// Categorical palette (fixed order, never cycled; light/dark steps of the same hues).
const PALETTE_LIGHT = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const PALETTE_DARK = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"];
export const MAX_SIGNALS = PALETTE_LIGHT.length;

interface SigInfo {
  id: number;
  label: string;
  slot: number;
}
interface Sig extends SigInfo {
  visible: boolean;
  gain: number;
  offset: number;
}

type InMsg =
  | { type: "init"; series: SigInfo[]; maxPoints: number; rateHz?: number }
  | { type: "series"; series: SigInfo[] }
  | { type: "data"; t: number[]; v: Record<string, (number | null)[]> }
  | { type: "rate"; rateHz: number }
  | { type: "reset" }
  | { type: "recording"; file: string | null };

// ------------------------------------------------------------------ state
const saved = vscode.getState() ?? {};
let sigs: Sig[] = [];
let T: number[] = [];
const V = new Map<number, (number | null)[]>();
let maxPoints = 200000;
let paused = false;
let view: [number, number] | null = null; // explicit x range while paused/zoomed
let cursorA: number | null = null;
let cursorB: number | null = null;
let hoverIdx: number | null = null;
let recording: string | null = null;

const ui = {
  window: Number(saved.window ?? 10),
  ymode: (saved.ymode ?? "auto") as "auto" | "manual",
  ymin: saved.ymin as number | undefined,
  ymax: saved.ymax as number | undefined,
  tmode: (saved.tmode ?? "off") as "off" | "auto" | "normal" | "single",
  tsrc: saved.tsrc as number | undefined,
  tedge: (saved.tedge ?? "rising") as "rising" | "falling" | "both",
  tlevel: Number(saved.tlevel ?? 0),
  tpos: Number(saved.tpos ?? 50),
};
const sigPrefs: Record<string, { visible: boolean; gain: number; offset: number }> = saved.sigPrefs ?? {};

// trigger engine
let trigState: "off" | "armed" | "captured" | "stopped" = "off";
let pendingTrig: number | null = null;
let frozen: [number, number] | null = null;
let trigScanFrom = 0; // index into T from which to scan for the next crossing

function persist() {
  for (const s of sigs) sigPrefs[s.label] = { visible: s.visible, gain: s.gain, offset: s.offset };
  vscode.setState({ ...ui, sigPrefs });
}

// --------------------------------------------------------------- elements
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const plotEl = $("plot");
const emptyEl = $("empty");
const statusEl = $("status");
const legendEl = $<HTMLTableElement>("legend");
const el = {
  pause: $<HTMLButtonElement>("pause"),
  window: $<HTMLSelectElement>("window"),
  rate: $<HTMLInputElement>("rate"),
  ymode: $<HTMLSelectElement>("ymode"),
  ymin: $<HTMLInputElement>("ymin"),
  ymax: $<HTMLInputElement>("ymax"),
  tmode: $<HTMLSelectElement>("tmode"),
  tsrc: $<HTMLSelectElement>("tsrc"),
  tedge: $<HTMLSelectElement>("tedge"),
  tlevel: $<HTMLInputElement>("tlevel"),
  tpos: $<HTMLInputElement>("tpos"),
  clearCur: $<HTMLButtonElement>("clearCur"),
  csvVis: $<HTMLButtonElement>("csvVis"),
  csvAll: $<HTMLButtonElement>("csvAll"),
  record: $<HTMLButtonElement>("record"),
  clear: $<HTMLButtonElement>("clear"),
};

const isDark = () => !document.body.classList.contains("vscode-light") && !document.body.classList.contains("vscode-high-contrast-light");
const color = (slot: number) => (isDark() ? PALETTE_DARK : PALETTE_LIGHT)[slot % MAX_SIGNALS];
const cssVar = (n: string, fb: string) => getComputedStyle(document.body).getPropertyValue(n).trim() || fb;

// ------------------------------------------------------------- formatting
function fmtNum(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "–";
  const a = Math.abs(v);
  if (a !== 0 && (a >= 1e7 || a < 1e-4)) return v.toExponential(3);
  if (Number.isInteger(v)) return String(v);
  return v.toPrecision(6).replace(/\.?0+$/, "");
}
function fmtTime(s: number): string {
  const a = Math.abs(s);
  if (a < 1e-3) return `${(s * 1e6).toFixed(0)} µs`;
  if (a < 1) return `${(s * 1e3).toFixed(a < 0.01 ? 2 : 1)} ms`;
  return `${s.toFixed(3)} s`;
}

// --------------------------------------------------------------- data ops
function lowerBound(arr: number[], x: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (arr[m] < x) lo = m + 1;
    else hi = m;
  }
  return lo;
}

const disp = (s: Sig, raw: number | null | undefined) => (raw === null || raw === undefined ? null : raw * s.gain + s.offset);

/** Value of a signal at time t (last sample at or before t). */
function valueAt(s: Sig, t: number): number | null {
  const arr = V.get(s.id);
  if (!arr) return null;
  let i = Math.min(T.length - 1, lowerBound(T, t + 1e-12) - 1);
  while (i >= 0 && arr[i] === null) i--;
  return i >= 0 ? disp(s, arr[i]) : null;
}

function setSeries(list: SigInfo[]) {
  const old = new Map(sigs.map((s) => [s.id, s]));
  sigs = list.map((i) => {
    const o = old.get(i.id);
    const p = sigPrefs[i.label];
    return { ...i, visible: o?.visible ?? p?.visible ?? true, gain: o?.gain ?? p?.gain ?? 1, offset: o?.offset ?? p?.offset ?? 0 };
  });
  for (const s of sigs) if (!V.has(s.id)) V.set(s.id, new Array(T.length).fill(null));
  for (const id of [...V.keys()]) if (!sigs.some((s) => s.id === id)) V.delete(id);
  if (ui.tsrc === undefined || !sigs.some((s) => s.id === ui.tsrc)) ui.tsrc = sigs[0]?.id;
  emptyEl.style.display = sigs.length ? "none" : "flex";
  rebuildTriggerSources();
  rebuildPlot();
  renderLegend(true);
}

function addData(t: number[], v: Record<string, (number | null)[]>) {
  if (!t.length) return;
  // a restarted sample clock (reconnect) → start over
  if (T.length && t[0] < T[T.length - 1] - 1) clearData();
  const start = T.length;
  for (let i = 0; i < t.length; i++) T.push(t[i]);
  for (const s of sigs) {
    const arr = V.get(s.id)!;
    const src = v[String(s.id)];
    for (let i = 0; i < t.length; i++) arr.push(src ? src[i] ?? null : null);
  }
  if (T.length > maxPoints * 1.1) {
    const drop = T.length - maxPoints;
    T.splice(0, drop);
    for (const arr of V.values()) arr.splice(0, drop);
    trigScanFrom = Math.max(0, trigScanFrom - drop);
  }
  scanTrigger(Math.min(start, trigScanFrom));
  dirty = true;
}

function clearData() {
  T = [];
  for (const id of V.keys()) V.set(id, []);
  view = null;
  frozen = null;
  pendingTrig = null;
  trigScanFrom = 0;
  if (ui.tmode !== "off") trigState = "armed";
  dirty = true;
}

// ---------------------------------------------------------------- trigger
function effWindow() {
  return ui.window > 0 ? ui.window : 10;
}

function scanTrigger(from: number) {
  trigScanFrom = T.length;
  if (ui.tmode === "off" || trigState !== "armed" || pendingTrig !== null) return;
  const s = sigs.find((x) => x.id === ui.tsrc);
  const arr = s && V.get(s.id);
  if (!s || !arr) return;
  const lvl = ui.tlevel;
  // earliest time a trigger may occur so that the pre-trigger part is filled
  const minT = (T[0] ?? 0) + (effWindow() * ui.tpos) / 100;
  let prev: number | null = null;
  let prevT = 0;
  for (let i = Math.max(0, from - 1); i < T.length; i++) {
    const v = disp(s, arr[i]);
    if (v === null) continue;
    if (prev !== null && T[i] >= minT) {
      const rising = prev < lvl && v >= lvl;
      const falling = prev > lvl && v <= lvl;
      if ((ui.tedge !== "falling" && rising) || (ui.tedge !== "rising" && falling)) {
        const f = v === prev ? 0 : (lvl - prev) / (v - prev);
        pendingTrig = prevT + f * (T[i] - prevT);
        return;
      }
    }
    prev = v;
    prevT = T[i];
  }
}

function updateTrigger() {
  const tEnd = T[T.length - 1];
  if (ui.tmode === "off" || tEnd === undefined) return;
  const w = effWindow();
  const pre = (w * ui.tpos) / 100;
  if (pendingTrig !== null && tEnd >= pendingTrig + (w - pre)) {
    frozen = [pendingTrig - pre, pendingTrig + (w - pre)];
    const at = T.findIndex((x) => x > pendingTrig!);
    pendingTrig = null;
    trigScanFrom = at < 0 ? T.length : at;
    if (ui.tmode === "single") trigState = "stopped";
    else {
      trigState = "armed";
      scanTrigger(trigScanFrom);
    }
  }
  // auto: roll freely when nothing triggered for a whole window
  if (ui.tmode === "auto" && frozen && tEnd - frozen[1] > w) frozen = null;
}

function armTrigger() {
  frozen = null;
  pendingTrig = null;
  trigScanFrom = T.length;
  trigState = ui.tmode === "off" ? "off" : "armed";
  dirty = true;
}

// ------------------------------------------------------------------- plot
let u: uPlot | null = null;
let dirty = true;
let xRange: [number, number] = [0, 1];
let shown: { i0: number; i1: number } = { i0: 0, i1: 0 };
let downX = 0;

function rebuildTriggerSources() {
  el.tsrc.innerHTML = "";
  for (const s of sigs) {
    const o = document.createElement("option");
    o.value = String(s.id);
    o.textContent = s.label;
    el.tsrc.appendChild(o);
  }
  if (ui.tsrc !== undefined) el.tsrc.value = String(ui.tsrc);
}

function rebuildPlot() {
  const { width, height } = plotEl.getBoundingClientRect();
  u?.destroy();
  u = null;
  const fg = cssVar("--vscode-descriptionForeground", isDark() ? "#aaa" : "#555");
  const grid = isDark() ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)";
  const opts: uPlot.Options = {
    width: Math.max(100, width),
    height: Math.max(80, height),
    legend: { show: false },
    scales: {
      x: { time: false, range: () => xRange },
      y: {
        range: (_u, dmin, dmax) => {
          if (ui.ymode === "manual" && ui.ymin !== undefined && ui.ymax !== undefined && ui.ymax > ui.ymin) return [ui.ymin, ui.ymax];
          if (dmin === null || dmax === null || !Number.isFinite(dmin) || !Number.isFinite(dmax)) return [0, 1];
          if (dmin === dmax) return [dmin - 1, dmax + 1];
          const pad = (dmax - dmin) * 0.05;
          return [dmin - pad, dmax + pad];
        },
      },
    },
    axes: [
      { stroke: fg, grid: { stroke: grid, width: 1 }, ticks: { stroke: grid, width: 1 }, values: (_u, ticks) => ticks.map((t) => fmtAxisTime(t)) },
      { stroke: fg, grid: { stroke: grid, width: 1 }, ticks: { stroke: grid, width: 1 }, size: 64, values: (_u, ticks) => ticks.map((t) => fmtNum(t)) },
    ],
    series: [
      { label: "t" },
      ...sigs.map((s) => ({ label: s.label, stroke: color(s.slot), width: 2, show: s.visible, spanGaps: true, points: { show: false } })),
    ],
    cursor: {
      drag: { x: true, y: false, setScale: false },
      y: false,
      points: { size: 8 },
      bind: { dblclick: () => null } as any,
    },
    hooks: {
      setSelect: [
        (pl) => {
          if (pl.select.width > 4) {
            const a = pl.posToVal(pl.select.left, "x");
            const b = pl.posToVal(pl.select.left + pl.select.width, "x");
            view = [a, b];
            setPaused(true);
          }
          pl.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
        },
      ],
      setCursor: [
        (pl) => {
          const idx = pl.cursor.idx;
          const next = idx === null || idx === undefined ? null : idx;
          if (next !== hoverIdx) {
            hoverIdx = next;
            renderLegend(false);
          }
        },
      ],
      draw: [drawOverlay],
    },
  };
  u = new uPlot(opts, [[]], plotEl);
  u.over.addEventListener("mousedown", (e) => (downX = e.clientX));
  u.over.addEventListener("click", (e) => {
    if (Math.abs(e.clientX - downX) > 3 || !u) return;
    const t = snap(u.posToVal(e.offsetX, "x"));
    if (e.shiftKey) cursorB = t;
    else cursorA = t;
    dirty = true;
    renderLegend(false);
  });
  u.over.addEventListener("dblclick", () => {
    view = null;
    setPaused(false);
  });
  dirty = true;
}

let axisSpan = 1;
function fmtAxisTime(t: number) {
  if (axisSpan < 0.02) return `${(t * 1e3).toFixed(2)} ms`;
  if (axisSpan < 0.2) return `${t.toFixed(3)} s`;
  if (axisSpan < 2) return `${t.toFixed(2)} s`;
  if (axisSpan < 20) return `${t.toFixed(1)} s`;
  return `${t.toFixed(0)} s`;
}

function snap(t: number): number {
  if (!T.length) return t;
  const i = lowerBound(T, t);
  if (i <= 0) return T[0];
  if (i >= T.length) return T[T.length - 1];
  return t - T[i - 1] < T[i] - t ? T[i - 1] : T[i];
}

function drawOverlay(pl: uPlot) {
  const ctx = pl.ctx;
  const { left, top, width, height } = pl.bbox;
  const fg = cssVar("--vscode-foreground", isDark() ? "#ccc" : "#333");
  ctx.save();
  ctx.font = `${12 * devicePixelRatio}px sans-serif`;
  const line = (t: number, label: string, dash: number[]) => {
    const x = pl.valToPos(t, "x", true);
    if (x < left || x > left + width) return;
    ctx.strokeStyle = fg;
    ctx.fillStyle = fg;
    ctx.lineWidth = devicePixelRatio;
    ctx.setLineDash(dash.map((d) => d * devicePixelRatio));
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, top + height);
    ctx.stroke();
    ctx.fillText(label, x + 4 * devicePixelRatio, top + 14 * devicePixelRatio);
  };
  if (cursorA !== null) line(cursorA, "A", [6, 3]);
  if (cursorB !== null) line(cursorB, "B", [2, 3]);
  // trigger level marker
  if (ui.tmode !== "off" && sigs.length) {
    const y = pl.valToPos(ui.tlevel, "y", true);
    if (y >= top && y <= top + height) {
      ctx.strokeStyle = fg;
      ctx.globalAlpha = 0.5;
      ctx.setLineDash([4 * devicePixelRatio, 4 * devicePixelRatio]);
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(left + width, y);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillText("T", left + width - 12 * devicePixelRatio, y - 4 * devicePixelRatio);
    }
  }
  ctx.restore();
}

/** Compute the x range to show and push (decimated) data into uPlot. */
function render() {
  if (!u) return;
  updateTrigger();
  const tEnd = T[T.length - 1] ?? 0;
  if (view) xRange = view;
  else if (frozen) xRange = frozen;
  else if (ui.window > 0) xRange = [tEnd - ui.window, tEnd];
  else xRange = [T[0] ?? 0, Math.max(tEnd, (T[0] ?? 0) + 1e-3)];
  axisSpan = xRange[1] - xRange[0];
  let i0 = Math.max(0, lowerBound(T, xRange[0]) - 1);
  let i1 = Math.min(T.length, lowerBound(T, xRange[1]) + 1);
  if (i1 < i0) i1 = i0;
  shown = { i0, i1 };
  const n = i1 - i0;
  const px = Math.max(100, u.bbox.width / devicePixelRatio);
  const xs: number[] = [];
  const ys: (number | null)[][] = sigs.map(() => []);
  if (n <= px * 4) {
    for (let i = i0; i < i1; i++) xs.push(T[i]);
    sigs.forEach((s, k) => {
      const arr = V.get(s.id)!;
      for (let i = i0; i < i1; i++) ys[k].push(disp(s, arr[i]));
    });
  } else {
    // min/max decimation per pixel column keeps peaks visible at any zoom level
    const bucket = Math.ceil(n / px);
    for (let b = i0; b < i1; b += bucket) {
      const e = Math.min(i1, b + bucket);
      xs.push(T[b], T[e - 1]);
      sigs.forEach((s, k) => {
        const arr = V.get(s.id)!;
        let mn: number | null = null;
        let mx: number | null = null;
        for (let i = b; i < e; i++) {
          const v = arr[i];
          if (v === null) continue;
          if (mn === null || v < mn) mn = v;
          if (mx === null || v > mx) mx = v;
        }
        ys[k].push(disp(s, mn), disp(s, mx));
      });
    }
  }
  u.setData([xs, ...ys] as uPlot.AlignedData, true);
  renderStatus();
}

// ------------------------------------------------------ legend/stat table
interface Stats {
  last: number | null;
  min: number | null;
  max: number | null;
  mean: number | null;
}

function statsOf(s: Sig): Stats {
  const arr = V.get(s.id);
  const r: Stats = { last: null, min: null, max: null, mean: null };
  if (!arr) return r;
  let sum = 0;
  let cnt = 0;
  for (let i = shown.i0; i < shown.i1; i++) {
    const t = T[i];
    if (t < xRange[0] || t > xRange[1]) continue;
    const v = disp(s, arr[i]);
    if (v === null) continue;
    r.last = v;
    if (r.min === null || v < r.min) r.min = v;
    if (r.max === null || v > r.max) r.max = v;
    sum += v;
    cnt++;
  }
  if (cnt) r.mean = sum / cnt;
  return r;
}

let legendBuilt = false;
function renderLegend(structure: boolean) {
  if (structure || !legendBuilt) {
    legendBuilt = true;
    legendEl.innerHTML = "";
    const head = legendEl.createTHead().insertRow();
    for (const h of ["", "Signal", "Scale (×gain + offset)", "@cursor", "Last", "Min", "Max", "Mean", "A", "B", "B − A", ""]) {
      const th = document.createElement("th");
      th.textContent = h;
      head.appendChild(th);
    }
    const body = legendEl.createTBody();
    for (const s of sigs) {
      const tr = body.insertRow();
      tr.dataset.id = String(s.id);
      const c0 = tr.insertCell();
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = s.visible;
      cb.title = "Show/hide";
      cb.onchange = () => {
        s.visible = cb.checked;
        const idx = sigs.indexOf(s) + 1;
        u?.setSeries(idx, { show: s.visible });
        tr.classList.toggle("hidden", !s.visible);
        persist();
      };
      c0.appendChild(cb);
      const c1 = tr.insertCell();
      const sw = document.createElement("span");
      sw.className = "sw";
      sw.style.background = color(s.slot);
      c1.appendChild(sw);
      c1.appendChild(document.createTextNode(s.label));
      const c2 = tr.insertCell();
      const g = document.createElement("input");
      g.type = "number";
      g.step = "any";
      g.value = String(s.gain);
      g.title = "Gain";
      g.style.width = "5em";
      const o = document.createElement("input");
      o.type = "number";
      o.step = "any";
      o.value = String(s.offset);
      o.title = "Offset";
      o.style.width = "5em";
      const upd = () => {
        const gv = Number(g.value);
        const ov = Number(o.value);
        s.gain = Number.isFinite(gv) && g.value !== "" ? gv : 1;
        s.offset = Number.isFinite(ov) && o.value !== "" ? ov : 0;
        persist();
        dirty = true;
      };
      g.onchange = upd;
      o.onchange = upd;
      c2.append(g, " + ", o);
      for (let k = 0; k < 8; k++) tr.insertCell().className = "v";
      const cx = tr.insertCell();
      const x = document.createElement("button");
      x.className = "x";
      x.textContent = "✕";
      x.title = "Remove from graph";
      x.onclick = () => vscode.postMessage({ type: "remove", id: s.id });
      cx.appendChild(x);
      tr.classList.toggle("hidden", !s.visible);
    }
  }
  const rows = legendEl.tBodies[0]?.rows ?? [];
  const hoverT = hoverIdx !== null && u ? (u.data[0][hoverIdx] as number | undefined) : undefined;
  for (let r = 0; r < rows.length; r++) {
    const s = sigs[r];
    if (!s) continue;
    const st = statsOf(s);
    const a = cursorA !== null ? valueAt(s, cursorA) : null;
    const b = cursorB !== null ? valueAt(s, cursorB) : null;
    const cells = rows[r].cells;
    const vals = [hoverT !== undefined ? valueAt(s, hoverT) : null, st.last, st.min, st.max, st.mean, a, b, a !== null && b !== null ? b - a : null];
    vals.forEach((v, k) => (cells[3 + k].textContent = fmtNum(v)));
  }
}

function renderStatus() {
  const parts: string[] = [];
  if (T.length >= 2) {
    const k = Math.min(200, T.length - 1);
    const dt = (T[T.length - 1] - T[T.length - 1 - k]) / k;
    if (dt > 0) parts.push(`${fmtNum(Math.round(1 / dt))} S/s`);
  }
  parts.push(`${T.length} samples`);
  if (cursorA !== null && cursorB !== null) {
    const d = cursorB - cursorA;
    parts.push(`Δt ${fmtTime(d)}${d !== 0 ? ` (${fmtNum(1 / Math.abs(d))} Hz)` : ""}`);
  }
  if (recording) parts.push(`● REC ${recording}`);
  let trig = "";
  if (ui.tmode !== "off") {
    trig =
      trigState === "stopped" ? "Trig: captured (single) – choose 'single' again to re-arm" : pendingTrig !== null ? "Trig: triggered" : frozen ? "Trig: armed (showing last capture)" : "Trig: waiting";
  }
  statusEl.innerHTML = "";
  if (trig) {
    const s = document.createElement("span");
    s.className = "trig";
    s.textContent = trig + " · ";
    statusEl.appendChild(s);
  }
  statusEl.appendChild(document.createTextNode((paused ? "PAUSED · " : "") + parts.join(" · ")));
}

let lastFrame = 0;
function loop(ts: number) {
  requestAnimationFrame(loop);
  if (!dirty || ts - lastFrame < 33) return;
  lastFrame = ts;
  dirty = false;
  render();
  renderLegend(false);
}

// --------------------------------------------------------------- controls
function setPaused(p: boolean) {
  paused = p;
  if (p && !view) view = [...xRange] as [number, number];
  if (!p) view = null;
  el.pause.textContent = p ? "Resume" : "Pause";
  el.pause.classList.toggle("on", p);
  dirty = true;
}

function csv(range?: [number, number]): string {
  const i0 = range ? lowerBound(T, range[0]) : 0;
  const i1 = range ? lowerBound(T, range[1] + 1e-12) : T.length;
  const lines = ["t_s," + sigs.map((s) => `"${s.label.replace(/"/g, '""')}"`).join(",")];
  for (let i = i0; i < i1; i++) lines.push(T[i].toFixed(6) + "," + sigs.map((s) => fmtCsv(V.get(s.id)![i])).join(","));
  return lines.join("\n") + "\n";
}
const fmtCsv = (v: number | null) => (v === null || v === undefined ? "" : String(v));

function initControls() {
  el.window.value = String(ui.window);
  el.ymode.value = ui.ymode;
  if (ui.ymin !== undefined) el.ymin.value = String(ui.ymin);
  if (ui.ymax !== undefined) el.ymax.value = String(ui.ymax);
  el.tmode.value = ui.tmode;
  el.tedge.value = ui.tedge;
  el.tlevel.value = String(ui.tlevel);
  el.tpos.value = String(ui.tpos);
  const yEnable = () => {
    el.ymin.disabled = el.ymax.disabled = ui.ymode !== "manual";
  };
  yEnable();
  el.pause.onclick = () => setPaused(!paused);
  el.window.onchange = () => {
    ui.window = Number(el.window.value);
    view = null;
    if (paused) setPaused(false);
    armTrigger();
    persist();
  };
  el.rate.onchange = () => {
    const hz = Number(el.rate.value);
    if (hz > 0) vscode.postMessage({ type: "setRate", hz });
  };
  el.ymode.onchange = () => {
    ui.ymode = el.ymode.value as any;
    if (ui.ymode === "manual" && ui.ymin === undefined && u) {
      ui.ymin = u.scales.y.min ?? 0;
      ui.ymax = u.scales.y.max ?? 1;
      el.ymin.value = fmtNum(ui.ymin);
      el.ymax.value = fmtNum(ui.ymax);
    }
    yEnable();
    persist();
    dirty = true;
  };
  const yl = () => {
    ui.ymin = el.ymin.value === "" ? undefined : Number(el.ymin.value);
    ui.ymax = el.ymax.value === "" ? undefined : Number(el.ymax.value);
    persist();
    dirty = true;
  };
  el.ymin.onchange = yl;
  el.ymax.onchange = yl;
  el.tmode.onchange = () => {
    ui.tmode = el.tmode.value as any;
    if (paused) setPaused(false);
    armTrigger();
    persist();
  };
  el.tsrc.onchange = () => {
    ui.tsrc = Number(el.tsrc.value);
    armTrigger();
    persist();
  };
  el.tedge.onchange = () => {
    ui.tedge = el.tedge.value as any;
    armTrigger();
    persist();
  };
  el.tlevel.onchange = () => {
    ui.tlevel = Number(el.tlevel.value) || 0;
    armTrigger();
    persist();
  };
  el.tpos.onchange = () => {
    ui.tpos = Math.min(100, Math.max(0, Number(el.tpos.value) || 0));
    armTrigger();
    persist();
  };
  el.clearCur.onclick = () => {
    cursorA = cursorB = null;
    dirty = true;
  };
  el.csvVis.onclick = () => vscode.postMessage({ type: "saveCsv", csv: csv(xRange), name: "live-graph-view.csv" });
  el.csvAll.onclick = () => vscode.postMessage({ type: "saveCsv", csv: csv(), name: "live-graph.csv" });
  el.record.onclick = () => vscode.postMessage({ type: "record", on: !recording });
  el.clear.onclick = () => clearData();
  // tmode "single": picking it again re-arms
  el.tmode.addEventListener("click", () => {
    if (ui.tmode === "single" && trigState === "stopped") armTrigger();
  });
}

// --------------------------------------------------------------- messages
window.addEventListener("message", (ev: MessageEvent<InMsg>) => {
  const m = ev.data;
  switch (m.type) {
    case "init":
      maxPoints = m.maxPoints;
      if (m.rateHz) el.rate.value = String(m.rateHz);
      setSeries(m.series);
      break;
    case "series":
      setSeries(m.series);
      break;
    case "data":
      addData(m.t, m.v);
      break;
    case "rate":
      el.rate.value = fmtNum(m.rateHz);
      break;
    case "reset":
      clearData();
      break;
    case "recording":
      recording = m.file;
      el.record.textContent = recording ? "■ Stop" : "● Record";
      el.record.classList.toggle("on", !!recording);
      dirty = true;
      break;
  }
});

new ResizeObserver(() => {
  const { width, height } = plotEl.getBoundingClientRect();
  if (u && width > 0 && height > 0) {
    u.setSize({ width, height });
    dirty = true;
  }
}).observe(plotEl);
new MutationObserver(() => {
  rebuildPlot();
  renderLegend(true);
}).observe(document.body, { attributes: true, attributeFilter: ["class"] });

initControls();
if (ui.tmode !== "off") trigState = "armed";
rebuildPlot();
renderLegend(true);
requestAnimationFrame(loop);
vscode.postMessage({ type: "ready" });
