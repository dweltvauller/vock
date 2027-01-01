// LIP Studio: UI, timeline editor and engine-accurate lip-sync playback.

import {
  Palette, Frm, AafFont, parseLip, writeLip, newLip, parseTextGrid, writeTextGrid,
  textGridToEvents, findTier, frameForCode, decodeText, encodeCp1252, isAcm, decodeAcm,
  CODE_NAMES, CODE_EXAMPLES, PHONEME_COUNT, LIP_BYTES_PER_SEC,
} from "./formats.js";
import { DialogScreen } from "./screen.js";

const $ = (id) => document.getElementById(id);
const FRAME_COLORS = ["#4a4f45", "#d9534f", "#f0ad4e", "#e6d84a", "#5cb85c", "#3fc1c9", "#5b8def", "#9b6bdf", "#e46fb5"];

// ─── State ───────────────────────────────────────────────────────────────────

const S = {
  cfg: null, speech: {}, heads: [], backgrounds: [],
  folder: null, stem: null,
  audio: null,          // { buffer: AudioBuffer, label }
  lip: null, lipLabel: "",
  tg: null, tgLabel: "",
  txt: "", txtLabel: "",
  msg: null,            // { file, id, text, multiline } from /api/msg, or null
  dirty: { lip: false, tg: false, txt: false },
  sel: null,            // { kind: "lip", i } | { kind: "tier", t, i }
  view: { t0: 0, pps: 200 },
  undo: [], redo: [],
  play: { on: false, src: null, ctxStart: 0, offset: 0, pos: 0 },
  lastFrame: -1,
  headInfo: "",
  talkFrm: null,        // talking FRM (np/gp/bp) on screen when no fidget or mood swing plays
  anim: null,           // running fidgets / mood swings: { queue, now, mood, stopped, wake }
  locks: new Set(),     // stems listed in mfa_lock.cfg
  realigned: false,     // current TextGrid came from "Re-align with MFA"
  mfaBusy: false,
};
let screen = null, pal = null, actx = null;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function status(msg, err = false) {
  const el = $("status");
  el.textContent = msg;
  el.title = msg;
  el.classList.toggle("err", err);
}

async function fetchBuf(url) {
  const r = await fetch(url);
  if (!r.ok) {
    let msg = r.statusText;
    try { msg = (await r.json()).error; } catch { /* body not JSON */ }
    const e = new Error(msg); e.status = r.status; throw e;
  }
  return r.arrayBuffer();
}
const fetchJson = async (url) => JSON.parse(new TextDecoder().decode(await fetchBuf(url)));
// ACM-only folders ([acm_only] msgs, e.g. pipboy holodisks): review only, no LIP/TXT/MFA.
const isAcmOnly = (folder = S.folder) => !!S.cfg?.acmOnly?.includes(folder);
const gameFile = (path) => fetchBuf("/api/game?path=" + encodeURIComponent(path));
const stemUrl = (kind) => `/api/stem?folder=${S.folder}&stem=${S.stem}&kind=${kind}`;

function download(name, data, type = "application/octet-stream") {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const duration = () => S.audio?.buffer.duration
  ?? (S.lip ? S.lip.end / LIP_BYTES_PER_SEC : null) ?? S.tg?.xmax ?? 10;
const fmtT = (t) => t.toFixed(3);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ─── Engine lip-sync emulation (fallout2-ce lips.cc lipsTicker) ──────────────
// Phoneme i becomes current once the audio byte position is strictly past marker i.
// Before anything is passed the current phoneme is phoneme 0 (set by lipsLoad), and
// once the end marker is passed the engine resets to phoneme 0 and stops the speech.

function eventIndexAt(pos) {
  const ev = S.lip.events;
  let lo = 0, hi = ev.length - 1, k = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (ev[m].pos < pos) { k = m; lo = m + 1; } else hi = m - 1;
  }
  return k;
}

function codeAtPos(pos) {
  if (!S.lip || !S.lip.events.length) return 0;
  if (pos > S.lip.end) return S.lip.events[0].code;
  const k = eventIndexAt(pos);
  return S.lip.events[Math.max(0, k)].code;
}

// Frames the engine would have drawn from the start up to pos (for the running x offset).
function frameHistory(pos) {
  const out = [];
  if (!S.lip) return out;
  let last = -1;
  const push = (f) => { if (f !== last) { out.push(f); last = f; } };
  push(frameForCode(S.lip.events[0]?.code ?? 0));
  const k = Math.min(eventIndexAt(pos), S.lip.events.length - 1);
  for (let i = 0; i <= k; i++) push(frameForCode(S.lip.events[i].code));
  if (pos > S.lip.end) push(frameForCode(S.lip.events[0].code));
  return out;
}

function updateHead(t, seeking) {
  if (S.anim) return;   // a fidget or mood swing owns the head window
  const pos = t * LIP_BYTES_PER_SEC;
  const code = codeAtPos(pos);
  const frame = frameForCode(code);
  if (seeking) {
    screen.replayFrames(frameHistory(pos));
  } else if (frame !== S.lastFrame) {
    screen.showFrame(frame);
  }
  S.lastFrame = frame;
  screen.render();
  const k = S.lip ? eventIndexAt(pos) : -1;
  $("readout").textContent = S.lip
    ? `event ${Math.max(0, k)}  code 0x${code.toString(16).padStart(2, "0")} ${CODE_NAMES[code] ?? "?"}  → frame ${frame}`
    : "no LIP loaded";
  for (const el of document.querySelectorAll(".frames .fr")) el.classList.toggle("on", +el.dataset.f === frame);
}

// ─── Audio ───────────────────────────────────────────────────────────────────

function audioCtx() {
  if (!actx) actx = new AudioContext();
  return actx;
}

async function setAudioFromBuf(buf, label) {
  stop();
  let decoded;
  if (isAcm(buf)) {
    const acm = decodeAcm(buf);
    decoded = audioCtx().createBuffer(1, Math.max(1, acm.samples.length), acm.rate || 22050);
    const ch = decoded.getChannelData(0);
    for (let i = 0; i < acm.samples.length; i++) ch[i] = acm.samples[i] / 32768;
  } else {
    decoded = await audioCtx().decodeAudioData(buf);
  }
  S.audio = { buffer: decoded, label };
  S.play.pos = 0;
  renderFiles();
  zoomFit();
}

function playPos() {
  const p = S.play;
  if (!p.on) return p.pos;
  return p.offset + (actx.currentTime - p.ctxStart) * p.rate;
}

function play() {
  if (!S.audio) { status("No audio loaded", true); return; }
  stopAnim();
  const ctx = audioCtx();
  ctx.resume();
  const p = S.play;
  if (p.pos >= S.audio.buffer.duration - 0.01) p.pos = 0;
  const src = ctx.createBufferSource();
  src.buffer = S.audio.buffer;
  p.rate = +$("rateSel").value;
  src.playbackRate.value = p.rate;
  src.connect(ctx.destination);
  src.start(0, p.pos);
  src.onended = () => {
    if (p.src !== src) return;
    p.on = false; p.src = null;
    p.pos = S.audio.buffer.duration;
    if ($("loopChk").checked) { p.pos = 0; play(); return; }
    // Speech over: the engine resets to phoneme 0.
    updateHead(p.pos + 1e-3, false);
    drawTimeline();
    $("playBtn").innerHTML = "&#9654;";
  };
  p.src = src; p.on = true; p.ctxStart = ctx.currentTime; p.offset = p.pos;
  S.lastFrame = -1;
  screen.replayFrames(frameHistory(p.pos * LIP_BYTES_PER_SEC));
  $("playBtn").innerHTML = "&#10074;&#10074;";
  requestAnimationFrame(tick);
}

function pause() {
  const p = S.play;
  if (!p.on) return;
  p.pos = playPos();
  p.on = false;
  const src = p.src; p.src = null;
  try { src.stop(); } catch { /* already stopped */ }
  $("playBtn").innerHTML = "&#9654;";
  seek(p.pos);
}

function stop() {
  pause();
  seek(0);
}

function seek(t) {
  stopAnim();
  const wasOn = S.play.on;
  if (wasOn) { const src = S.play.src; S.play.src = null; S.play.on = false; try { src.stop(); } catch { /* */ } }
  S.play.pos = Math.max(0, Math.min(t, duration()));
  if (wasOn) play();
  else { updateHead(S.play.pos, true); drawTimeline(); }
}

function tick() {
  if (!S.play.on) return;
  const t = playPos();
  updateHead(t, false);
  // Keep the playhead in view.
  const w = tlWidth();
  const x = (t - S.view.t0) * S.view.pps;
  if (x > w * 0.92 || x < 0) { S.view.t0 = Math.max(0, t - (w * 0.1) / S.view.pps); syncScroll(); }
  drawTimeline();
  requestAnimationFrame(tick);
}

// ─── Undo ────────────────────────────────────────────────────────────────────

function snapshot() {
  return JSON.stringify({ lip: S.lip, tg: S.tg, dirty: S.dirty });
}
function restore(snap) {
  const o = JSON.parse(snap);
  S.lip = o.lip; S.tg = o.tg; S.dirty = o.dirty;
  S.sel = null;
  refreshAll();
}
function mutate(kind, fn) {
  S.undo.push(snapshot());
  if (S.undo.length > 300) S.undo.shift();
  S.redo = [];
  fn();
  S.dirty[kind] = true;
  refreshAll();
}
function undo() { if (S.undo.length) { S.redo.push(snapshot()); restore(S.undo.pop()); } }
function redo() { if (S.redo.length) { S.undo.push(snapshot()); restore(S.redo.pop()); } }

// ─── Timeline ────────────────────────────────────────────────────────────────

const RULER_H = 20, WAVE_H = 90, LIP_H = 42, TIER_H = 30;
const tl = $("timeline");
const tlCtx = tl.getContext("2d");
let drag = null;

function rows() {
  const r = [{ kind: "ruler", y: 0, h: RULER_H }, { kind: "wave", y: RULER_H, h: WAVE_H },
    { kind: "lip", y: RULER_H + WAVE_H, h: LIP_H }];
  let y = RULER_H + WAVE_H + LIP_H;
  (S.tg?.tiers || []).forEach((t, i) => {
    if (t.cls !== "IntervalTier") return;
    r.push({ kind: "tier", t: i, y, h: TIER_H });
    y += TIER_H;
  });
  return r;
}
const tlWidth = () => $("timelineBox").clientWidth;
const xOf = (t) => (t - S.view.t0) * S.view.pps;
const tOf = (x) => S.view.t0 + x / S.view.pps;

function resizeTimeline() {
  const r = rows();
  const h = r[r.length - 1].y + r[r.length - 1].h;
  const dpr = window.devicePixelRatio || 1;
  const w = tlWidth();
  tl.width = Math.round(w * dpr);
  tl.height = Math.round(h * dpr);
  tl.style.height = h + "px";
  tlCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function drawTimeline() {
  const w = tlWidth();
  const r = rows();
  const h = r[r.length - 1].y + r[r.length - 1].h;
  if (Math.abs(tl.height - h * (window.devicePixelRatio || 1)) > 1 || Math.abs(tl.width - w * (window.devicePixelRatio || 1)) > 1) resizeTimeline();
  const c = tlCtx;
  c.clearRect(0, 0, w, h);
  c.font = "11px ui-sans-serif, system-ui, sans-serif";
  c.textBaseline = "middle";
  for (const row of r) {
    c.fillStyle = row.kind === "lip" ? "#15180f" : row.kind === "ruler" ? "#1b1e17" : "#0c0e0a";
    c.fillRect(0, row.y, w, row.h);
    if (row.kind === "ruler") drawRuler(c, row, w);
    if (row.kind === "wave") drawWave(c, row, w);
    if (row.kind === "lip") drawLipRow(c, row, w);
    if (row.kind === "tier") drawTierRow(c, row, w);
    c.fillStyle = "#343a2a";
    c.fillRect(0, row.y + row.h - 1, w, 1);
  }
  // End of audio / LIP.
  if (S.audio) {
    const x = xOf(S.audio.buffer.duration);
    c.fillStyle = "rgba(255,255,255,.08)";
    c.fillRect(x, RULER_H, w - x, h - RULER_H);
  }
  // Boundaries moving together with the dragged one.
  if (drag?.group?.length > 1) {
    const gx = Math.round(xOf(boundaryTime(drag.group[0]))) + 0.5;
    c.strokeStyle = "#f2b33d";
    c.lineWidth = 2;
    c.beginPath(); c.moveTo(gx, RULER_H); c.lineTo(gx, h); c.stroke();
    c.lineWidth = 1;
  }
  // Playhead.
  const px = Math.round(xOf(playPos())) + 0.5;
  c.strokeStyle = "#3cf06e";
  c.lineWidth = 1;
  c.beginPath(); c.moveTo(px, 0); c.lineTo(px, h); c.stroke();
  $("timeLbl").textContent = `${fmtT(playPos())} / ${fmtT(duration())}`;
}

function drawRuler(c, row, w) {
  const steps = [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30];
  const step = steps.find((s) => s * S.view.pps >= 60) || 60;
  const t0 = Math.floor(S.view.t0 / step) * step;
  c.fillStyle = "#8a9478";
  c.strokeStyle = "#4a5238";
  for (let t = t0; xOf(t) < w; t += step) {
    const x = Math.round(xOf(t)) + 0.5;
    c.beginPath(); c.moveTo(x, row.y + 12); c.lineTo(x, row.y + row.h); c.stroke();
    c.fillText(t.toFixed(step < 0.01 ? 3 : step < 1 ? 2 : 0), x + 3, row.y + 8);
  }
}

function drawWave(c, row, w) {
  if (!S.audio) {
    c.fillStyle = "#4a5238";
    c.fillText("no audio", 8, row.y + row.h / 2);
    return;
  }
  const b = S.audio.buffer;
  const data = b.getChannelData(0);
  const sr = b.sampleRate;
  const mid = row.y + row.h / 2, amp = row.h / 2 - 3;
  c.fillStyle = "#2f7d45";
  for (let x = 0; x < w; x++) {
    const a = Math.floor(tOf(x) * sr), z = Math.floor(tOf(x + 1) * sr);
    if (z <= 0 || a >= data.length) continue;
    let mn = 1, mx = -1;
    const end = Math.min(data.length, Math.max(z, a + 1));
    const stride = Math.max(1, Math.floor((end - a) / 400));
    for (let i = Math.max(0, a); i < end; i += stride) { const v = data[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
    c.fillRect(x, mid - mx * amp, 1, Math.max(1, (mx - mn) * amp));
  }
}

function drawLipRow(c, row, w) {
  c.fillStyle = "#8a9478";
  if (!S.lip) { c.fillText("no LIP — load one, or New LIP / TextGrid → LIP", 8, row.y + row.h / 2); return; }
  const ev = S.lip.events;
  for (let i = 0; i < ev.length; i++) {
    const a = ev[i].pos / LIP_BYTES_PER_SEC;
    const b = (i + 1 < ev.length ? ev[i + 1].pos : S.lip.end) / LIP_BYTES_PER_SEC;
    const x0 = xOf(a), x1 = xOf(b);
    if (x1 < 0 || x0 > w) continue;
    const f = frameForCode(ev[i].code);
    const selected = S.sel?.kind === "lip" && S.sel.i === i;
    c.fillStyle = FRAME_COLORS[f];
    c.globalAlpha = selected ? 1 : 0.55;
    c.fillRect(x0, row.y + 4, Math.max(1, x1 - x0), row.h - 9);
    c.globalAlpha = 1;
    c.fillStyle = "#e9eedf";
    c.fillRect(Math.round(x0), row.y, 1, row.h - 1);
    if (selected) { c.strokeStyle = "#f2b33d"; c.lineWidth = 2; c.strokeRect(x0 + 1, row.y + 3, Math.max(1, x1 - x0 - 2), row.h - 7); c.lineWidth = 1; }
    if (x1 - x0 > 18) {
      c.fillStyle = "#0c0e0a";
      c.save(); c.beginPath(); c.rect(x0, row.y, x1 - x0, row.h); c.clip();
      c.fillText(CODE_NAMES[ev[i].code] ?? `#${ev[i].code}`, x0 + 3, row.y + 14);
      c.fillText(String(f), x0 + 3, row.y + 29);
      c.restore();
    }
  }
  const xe = xOf(S.lip.end / LIP_BYTES_PER_SEC);
  c.fillStyle = "#ff5a4a";
  c.fillRect(Math.round(xe), row.y, 2, row.h - 1);
}

function drawTierRow(c, row, w) {
  const tier = S.tg.tiers[row.t];
  c.fillStyle = "#5c6650";
  c.fillText(tier.name, 4, row.y + 8);
  const [sa, sb] = selRange();
  tier.items.forEach((it, i) => {
    const x0 = xOf(it.xmin), x1 = xOf(it.xmax);
    if (x1 < 0 || x0 > w) return;
    const selected = S.sel?.kind === "tier" && S.sel.t === row.t && i >= sa && i <= sb;
    if (selected) { c.fillStyle = "rgba(242,179,61,.25)"; c.fillRect(x0, row.y, x1 - x0, row.h - 1); }
    else if (it.text) { c.fillStyle = "rgba(60,240,110,.07)"; c.fillRect(x0, row.y, x1 - x0, row.h - 1); }
    c.fillStyle = "#8fbf86";
    c.fillRect(Math.round(x0), row.y, 1, row.h - 1);
    if (it.text && x1 - x0 > 6) {
      c.save(); c.beginPath(); c.rect(x0, row.y, x1 - x0, row.h); c.clip();
      c.fillStyle = selected ? "#f2b33d" : "#cfd8bf";
      const tw = c.measureText(it.text).width;
      c.fillText(it.text, Math.max(x0 + 2, (x0 + x1 - tw) / 2), row.y + row.h / 2 + 3);
      c.restore();
    }
  });
}

// Boundaries a drag can grab, nearest first.
function boundaryAt(x, row) {
  const tol = 5;
  if (row.kind === "lip" && S.lip) {
    let best = null;
    S.lip.events.forEach((e, i) => {
      if (i === 0) return;  // marker 0 must stay at 0
      const d = Math.abs(xOf(e.pos / LIP_BYTES_PER_SEC) - x);
      if (d <= tol && (!best || d < best.d)) best = { d, kind: "lip", i };
    });
    const de = Math.abs(xOf(S.lip.end / LIP_BYTES_PER_SEC) - x);
    if (de <= tol && (!best || de < best.d)) best = { d: de, kind: "lipEnd" };
    return best;
  }
  if (row.kind === "tier") {
    const items = S.tg.tiers[row.t].items;
    let best = null;
    for (let i = 1; i < items.length; i++) {
      const d = Math.abs(xOf(items[i].xmin) - x);
      if (d <= tol && (!best || d < best.d)) best = { d, kind: "tier", t: row.t, i };
    }
    return best;
  }
  return null;
}

// exclude: row keys ("lip", "tier<N>") whose boundaries are being moved.
function snapTargets(exclude) {
  const out = [];
  if (S.lip && !exclude.includes("lip")) S.lip.events.forEach((e) => out.push(e.pos / LIP_BYTES_PER_SEC));
  S.tg?.tiers.forEach((t, ti) => {
    if (t.cls !== "IntervalTier" || exclude.includes("tier" + ti)) return;
    t.items.forEach((it) => out.push(it.xmin));
  });
  return out;
}

function snap(t, exclude) {
  if (!$("snapChk").checked) return t;
  let best = t, bd = 6 / S.view.pps;
  for (const s of snapTargets(exclude)) if (Math.abs(s - t) < bd) { bd = Math.abs(s - t); best = s; }
  return best;
}

// ─── Linked boundaries ───────────────────────────────────────────────────────
// A boundary is { kind: "lip", i } (LIP event i >= 1) or { kind: "tier", t, i }
// (start of interval i >= 1 in tier t). With "link" on, moving one moves every
// boundary on the other rows that sits at the same time.

const LINK_TOL = 0.001;  // LIP positions are whole bytes, TextGrid times are floats

function boundaryTime(m) {
  return m.kind === "lip" ? S.lip.events[m.i].pos / LIP_BYTES_PER_SEC : S.tg.tiers[m.t].items[m.i].xmin;
}

function boundaryRange(m) {
  if (m.kind === "lip") {
    const ev = S.lip.events;
    return [(ev[m.i - 1].pos + 1) / LIP_BYTES_PER_SEC,
      ((m.i + 1 < ev.length ? ev[m.i + 1].pos : S.lip.end) - 1) / LIP_BYTES_PER_SEC];
  }
  const items = S.tg.tiers[m.t].items;
  return [items[m.i - 1].xmin + 0.001, items[m.i].xmax - 0.001];
}

function linkedGroup(m) {
  if (!$("linkChk").checked) return [m];
  const t0 = boundaryTime(m);
  const out = [m];
  if (S.lip && m.kind !== "lip") {
    S.lip.events.forEach((e, i) => {
      if (i > 0 && Math.abs(e.pos / LIP_BYTES_PER_SEC - t0) <= LINK_TOL) out.push({ kind: "lip", i });
    });
  }
  S.tg?.tiers.forEach((tier, t) => {
    if (tier.cls !== "IntervalTier" || (m.kind === "tier" && m.t === t)) return;
    tier.items.forEach((it, i) => {
      if (i > 0 && Math.abs(it.xmin - t0) <= LINK_TOL) out.push({ kind: "tier", t, i });
    });
  });
  return out;
}

const groupRows = (g) => g.map((m) => (m.kind === "lip" ? "lip" : "tier" + m.t));

// Moves every boundary in the group to v, clamped so no row's intervals invert.
function moveGroup(g, v) {
  let lo = -Infinity, hi = Infinity;
  for (const m of g) { const [a, b] = boundaryRange(m); lo = Math.max(lo, a); hi = Math.min(hi, b); }
  if (lo > hi) return;
  v = Math.max(lo, Math.min(hi, v));
  for (const m of g) {
    if (m.kind === "lip") {
      S.lip.events[m.i].pos = Math.round(v * LIP_BYTES_PER_SEC);
      S.dirty.lip = true;
    } else {
      const items = S.tg.tiers[m.t].items;
      items[m.i - 1].xmax = v; items[m.i].xmin = v;
      S.dirty.tg = true;
    }
  }
}

function rowAt(y) { return rows().find((r) => y >= r.y && y < r.y + r.h); }

// ─── Moving a whole interval ─────────────────────────────────────────────────
// Shift+drag on an interval moves its start and end, every boundary on the other
// tiers inside it (or at its edges) and every LIP event in its span by the same
// amount. The neighbouring intervals stretch or shrink; the move stops 1 ms short
// of collapsing an interval on any row. Ctrl+click extends the selection to a run
// of consecutive intervals; Shift+drag inside that run moves all of them together.

// Selected interval range [first, last] on the selected tier (one interval unless
// Ctrl+click extended it).
function selRange() {
  const s = S.sel;
  if (s?.kind !== "tier") return [-1, -1];
  const j = s.i2 ?? s.i;
  return [Math.min(s.i, j), Math.max(s.i, j)];
}

function blockMembers(t, i, j = i) {
  const items = S.tg.tiers[t].items;
  if (i <= 0 || j >= items.length - 1) return null;   // first / last interval: an edge is pinned
  const a = items[i].xmin, b = items[j].xmax;
  const inSpan = (x) => x >= a - LINK_TOL && x <= b + LINK_TOL;
  const members = [];
  let lo = -Infinity, hi = Infinity;
  S.tg.tiers.forEach((tier, tt) => {
    if (tier.cls !== "IntervalTier") return;
    const its = tier.items;
    const moved = its.map((it, j) => j > 0 && inSpan(it.xmin));
    its.forEach((it, j) => {
      if (!moved[j]) return;
      let p = j - 1; while (p > 0 && moved[p]) p--;
      let n = j + 1; while (n < its.length && moved[n]) n++;
      const prev = its[p].xmin, next = n < its.length ? its[n].xmin : its[its.length - 1].xmax;
      lo = Math.max(lo, prev + 0.001 - it.xmin);
      hi = Math.min(hi, next - 0.001 - it.xmin);
      members.push({ kind: "tier", t: tt, i: j, t0: it.xmin });
    });
  });
  if (S.lip) {
    const ev = S.lip.events;
    const moved = ev.map((e, j) => j > 0 && inSpan(e.pos / LIP_BYTES_PER_SEC));
    ev.forEach((e, j) => {
      if (!moved[j]) return;
      let p = j - 1; while (p > 0 && moved[p]) p--;
      let n = j + 1; while (n < ev.length && moved[n]) n++;
      const next = n < ev.length ? ev[n].pos : S.lip.end;
      lo = Math.max(lo, (ev[p].pos + 1 - e.pos) / LIP_BYTES_PER_SEC);
      hi = Math.min(hi, (next - 1 - e.pos) / LIP_BYTES_PER_SEC);
      members.push({ kind: "lip", i: j, t0: e.pos / LIP_BYTES_PER_SEC });
    });
  }
  return { members, lo: Math.min(lo, 0), hi: Math.max(hi, 0) };
}

function moveBlock(block, d) {
  d = Math.max(block.lo, Math.min(block.hi, d));
  for (const m of block.members) {
    const v = m.t0 + d;
    if (m.kind === "lip") {
      S.lip.events[m.i].pos = Math.round(v * LIP_BYTES_PER_SEC);
      S.dirty.lip = true;
    } else {
      const items = S.tg.tiers[m.t].items;
      items[m.i - 1].xmax = v; items[m.i].xmin = v;
      S.dirty.tg = true;
    }
  }
}

// ─── Inserting a pause between two touching words ────────────────────────────
// With the playhead inside a word that touches the next (or previous) word, G ends
// the word at the playhead (or starts it there) and puts an empty interval in the
// freed time, on every interval tier. The word's phones are squeezed proportionally
// into its new span, so they keep their order and relative lengths.

function insertGap() {
  if (!S.tg) { status("No TextGrid loaded", true); return; }
  const words = S.tg.tiers.find((tr) => tr.cls === "IntervalTier" && /^words?$/i.test(tr.name))
    ?? (S.sel?.kind === "tier" ? S.tg.tiers[S.sel.t] : null);
  if (!words) { status("No words tier: select an interval on the tier to work on", true); return; }
  const p = playPos();
  const items = words.items;
  const j = items.findIndex((it) => p >= it.xmin && p < it.xmax);
  if (j < 0 || !items[j].text) { status("Put the playhead inside a word", true); return; }
  const w = items[j];
  const touchesPrev = j > 0 && items[j - 1].text;
  const touchesNext = j + 1 < items.length && items[j + 1].text;
  if (!touchesPrev && !touchesNext) { status(`"${w.text}" already has a pause on both sides: drag its boundary instead`, true); return; }
  // Gap goes on the touching side nearer the playhead.
  let side = touchesNext && (!touchesPrev || w.xmax - p <= p - w.xmin) ? "end" : "start";
  const [s, e] = [w.xmin, w.xmax];
  if (side === "end" && p - s < 0.01) { status("Playhead too close to the word start", true); return; }
  if (side === "start" && e - p < 0.01) { status("Playhead too close to the word end", true); return; }
  const [s2, e2] = side === "end" ? [s, p] : [p, e];
  const gap = side === "end" ? [p, e] : [s, p];
  const map = (x) => s2 + ((x - s) * (e2 - s2)) / (e - s);
  mutate("tg", () => {
    for (const tier of S.tg.tiers) {
      if (tier.cls !== "IntervalTier") continue;
      const its = tier.items;
      for (const it of its) {
        // Half-open so the neighbouring word's own edge stays put.
        if (it.xmin >= s - LINK_TOL && it.xmin < e - LINK_TOL) it.xmin = map(it.xmin);
        if (it.xmax > s + LINK_TOL && it.xmax <= e + LINK_TOL) it.xmax = map(it.xmax);
      }
      const k = its.findIndex((it) => Math.abs(it.xmax - gap[0]) <= LINK_TOL);
      if (k >= 0 && k + 1 < its.length && Math.abs(its[k + 1].xmin - gap[1]) <= LINK_TOL) {
        its.splice(k + 1, 0, { xmin: gap[0], xmax: gap[1], text: "" });
      }
    }
    if (S.lip) {
      // Same edit on the LIP lane: the word's events move with its phones, a SIL
      // event opens the pause and the mouth shape that followed resumes at its end.
      const B = LIP_BYTES_PER_SEC, ev = S.lip.events;
      const resume = codeAtPos(Math.round((side === "end" ? e : s) * B) + 1);
      for (let j = 1; j < ev.length; j++) {
        const x = ev[j].pos / B;
        if (x >= s - LINK_TOL && x < e - LINK_TOL) ev[j].pos = Math.round(map(x) * B);
      }
      const near = (pos) => ev.findIndex((v, j) => j > 0 && Math.abs(v.pos - pos) <= 1);
      const g0 = Math.round(gap[0] * B), g1 = Math.round(gap[1] * B);
      const k0 = near(g0);
      if (k0 >= 0) ev[k0].code = 0; else ev.push({ code: 0, pos: g0 });
      if (near(g1) < 0 && g1 < S.lip.end) ev.push({ code: resume, pos: g1 });
      ev.sort((a, b) => a.pos - b.pos);
      S.dirty.lip = true;
    }
    const t = S.tg.tiers.indexOf(words);
    S.sel = { kind: "tier", t, i: words.items.findIndex((it) => Math.abs(it.xmin - gap[0]) <= LINK_TOL && !it.text) };
  });
  status(`Pause of ${Math.round((gap[1] - gap[0]) * 1000)} ms ${side === "end" ? "after" : "before"} "${w.text}"` +
    (S.lip ? ", SIL added to the LIP." : ". Use TextGrid → LIP to update the mouth."));
}

// ─── Inserting a word with its phones ────────────────────────────────────────
// W puts a word into the selected span (the selected interval, or a Ctrl+click run,
// on any tier) on the words tier and fills the same span on the phones tier with
// the word's phones, vowels getting twice a consonant's share. The phones come from
// the dictionaries MFA aligns with (custom one first); "word: PH PH" gives them by
// hand. Whatever the span held is replaced. An interval that straddles a span edge
// keeps its outside part, but only a pause may be cut that way.

const VOWEL_RE = /\d$|[aeiouyæɑɐɒɔəɛɜɪʊʌøœɤɯɨʉɵ]/i;

function spanCutError(tier, x0, x1) {
  for (const it of tier.items) {
    const cut = (x) => it.xmin < x - LINK_TOL && it.xmax > x + LINK_TOL;
    if ((cut(x0) || cut(x1)) && it.text) return `The span cuts through "${it.text}" on the ${tier.name} tier`;
  }
  return null;
}

function spanReplace(tier, x0, x1, fill) {
  const its = tier.items;
  const i = its.findIndex((it) => it.xmax > x0 + LINK_TOL);
  let j = i;
  while (j < its.length && its[j].xmin < x1 - LINK_TOL) j++;
  const mid = [];
  if (its[i].xmin < x0 - LINK_TOL) mid.push({ ...its[i], xmax: x0 });
  else if (i > 0) its[i - 1].xmax = x0;   // edge on a boundary: close any sub-ms gap
  mid.push(...fill);
  if (its[j - 1].xmax > x1 + LINK_TOL) mid.push({ ...its[j - 1], xmin: x1 });
  else if (j < its.length) its[j].xmin = x1;
  its.splice(i, j - i, ...mid);
}

async function insertWord() {
  if (!S.tg) { status("No TextGrid loaded", true); return; }
  const words = findTier(S.tg, /^words?$/i), phones = findTier(S.tg, /^phones?$/i);
  if (!words || !phones) { status("Insert word needs a words and a phones tier", true); return; }
  const [a, b] = selRange();
  if (a < 0) { status("Select the interval the word goes in (split a pause with S first to use part of it)", true); return; }
  const sel = S.tg.tiers[S.sel.t].items, x0 = sel[a].xmin, x1 = sel[b].xmax;
  // Offer what the words tier holds there now, e.g. a word MFA left without phones.
  const cur = words.items.filter((it) => it.text && it.xmin < x1 - LINK_TOL && it.xmax > x0 + LINK_TOL)
    .map((it) => it.text).join(" ");
  const input = prompt(`Word for ${fmtT(x0)}–${fmtT(x1)} s (or "word: PH PH …" to give the phones)`, cur);
  if (input == null) return;
  const m = input.match(/^\s*([^:]*?)\s*(?::(.*))?$/);
  const word = m[1].toLowerCase();
  if (!word || /\s/.test(word)) { status("One word at a time", true); return; }
  let ph = (m[2] ?? "").trim().split(/\s+/).filter(Boolean);
  if (!ph.length) {
    try { ph = (await fetchJson("/api/pron?word=" + encodeURIComponent(word))).prons[0] ?? []; }
    catch (e) { status(e.message, true); return; }
    if (!ph.length) { status(`"${word}" is not in the dictionary: type "${word}: PH PH …"`, true); return; }
  }
  const err = spanCutError(words, x0, x1) || spanCutError(phones, x0, x1);
  if (err) { status(err, true); return; }
  const wts = ph.map((p) => (VOWEL_RE.test(p) ? 2 : 1)), sum = wts.reduce((s, w) => s + w, 0);
  if ((x1 - x0) / sum < 0.005) { status(`${Math.round((x1 - x0) * 1000)} ms is too short for ${ph.length} phones`, true); return; }
  mutate("tg", () => {
    spanReplace(words, x0, x1, [{ xmin: x0, xmax: x1, text: word }]);
    let t = x0;
    spanReplace(phones, x0, x1, ph.map((p, k) => {
      const e = k === ph.length - 1 ? x1 : t + ((x1 - x0) * wts[k]) / sum;
      const it = { xmin: t, xmax: e, text: p };
      t = e;
      return it;
    }));
    S.sel = { kind: "tier", t: S.tg.tiers.indexOf(words), i: words.items.findIndex((it) => Math.abs(it.xmin - x0) <= LINK_TOL) };
  });
  status(`Inserted "${word}" (${ph.join(" ")}). Use TextGrid → LIP to update the mouth.`);
}

tl.addEventListener("mousedown", (e) => {
  const rect = tl.getBoundingClientRect();
  const x = e.clientX - rect.left, y = e.clientY - rect.top;
  const row = rowAt(y);
  if (!row) return;
  const t = tOf(x);
  if ((e.ctrlKey || e.metaKey) && row.kind === "tier" && S.sel?.kind === "tier" && S.sel.t === row.t) {
    // Ctrl+click: extend the selection from the selected interval to this one.
    const i = S.tg.tiers[row.t].items.findIndex((it) => t >= it.xmin && t < it.xmax);
    if (i >= 0) {
      S.sel = { kind: "tier", t: row.t, i: S.sel.i, i2: i };
      const [a, b] = selRange();
      status(`${b - a + 1} intervals selected: Shift+drag inside them to move them together`);
      renderInspector();
      drawTimeline();
      return;
    }
  }
  if (e.shiftKey && row.kind === "tier") {
    const i = S.tg.tiers[row.t].items.findIndex((it) => t >= it.xmin && t < it.xmax);
    if (i >= 0) {
      let [a, b] = selRange();
      // Inside a Ctrl+click range: move the whole run. Otherwise just this interval.
      if (S.sel?.t !== row.t || i < a || i > b) { S.sel = { kind: "tier", t: row.t, i }; a = b = i; }
      const block = blockMembers(row.t, a, b);
      if (!block) { status("The first and last intervals can't move: drag their inner boundary instead", true); renderInspector(); drawTimeline(); return; }
      drag = { kind: "block", block, moved: false, before: snapshot(), clickT: t, row };
      renderInspector();
      drawTimeline();
      return;
    }
  }
  const b = boundaryAt(x, row);
  if (b) {
    drag = { ...b, moved: false, before: snapshot(), clickT: t, row };
    if (b.kind !== "lipEnd") drag.group = linkedGroup(b);
    if (b.kind === "lip") S.sel = { kind: "lip", i: b.i };
    if (b.kind === "tier") S.sel = { kind: "tier", t: b.t, i: b.i };
    renderInspector();
    drawTimeline();
    return;
  }
  selectAt(row, t);
  drag = { kind: "seek" };
  seek(t);
});

function selectAt(row, t) {
  if (row.kind === "lip" && S.lip) {
    const k = Math.max(0, eventIndexAt(t * LIP_BYTES_PER_SEC));
    if (t * LIP_BYTES_PER_SEC <= S.lip.end) S.sel = { kind: "lip", i: k };
  } else if (row.kind === "tier") {
    const i = S.tg.tiers[row.t].items.findIndex((it) => t >= it.xmin && t < it.xmax);
    if (i >= 0) S.sel = { kind: "tier", t: row.t, i };
  }
  renderInspector();
}

window.addEventListener("mousemove", (e) => {
  const rect = tl.getBoundingClientRect();
  const x = e.clientX - rect.left, y = e.clientY - rect.top;
  if (!drag) {
    const row = rowAt(y);
    const inside = row && x >= 0 && x <= rect.width;
    tl.style.cursor = inside && e.shiftKey && row.kind === "tier" ? "move"
      : inside && boundaryAt(x, row) ? "ew-resize" : "crosshair";
    return;
  }
  const t = Math.max(0, tOf(x));
  if (drag.kind === "seek") { seek(t); return; }
  drag.moved = true;
  if (drag.kind === "block") {
    moveBlock(drag.block, t - drag.clickT);
  } else if (drag.kind === "lipEnd") {
    const ev = S.lip.events;
    S.lip.end = Math.max(ev[ev.length - 1].pos + 1, Math.round(snap(t, ["lip"]) * LIP_BYTES_PER_SEC));
    S.dirty.lip = true;
  } else {
    moveGroup(drag.group, snap(t, groupRows(drag.group)));
  }
  drawTimeline();
  renderInspector();
  if (!S.play.on) updateHead(S.play.pos, true);
});

window.addEventListener("mouseup", () => {
  const d = drag;
  drag = null;
  if (!d) return;
  if (d.moved && d.before) {
    S.undo.push(d.before); S.redo = [];
    renderDirty();
  } else if (d.kind === "block") {
    // Shift+click without dragging: just select the interval (or keep the range).
    seek(d.clickT);
  } else if (d.clickT !== undefined) {
    // Pressed on a boundary without dragging: treat it as a plain click.
    selectAt(d.row, d.clickT);
    seek(d.clickT);
  }
});

tl.addEventListener("wheel", (e) => {
  e.preventDefault();
  if (e.ctrlKey || e.metaKey) {
    const rect = tl.getBoundingClientRect();
    zoomAround(e.deltaY < 0 ? 1.25 : 0.8, e.clientX - rect.left);
  } else {
    const d = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) / S.view.pps;
    S.view.t0 = Math.max(0, Math.min(S.view.t0 + d, Math.max(0, duration() - tlWidth() / S.view.pps / 2)));
    syncScroll();
    drawTimeline();
  }
}, { passive: false });

tl.addEventListener("dblclick", (e) => {
  const rect = tl.getBoundingClientRect();
  const row = rowAt(e.clientY - rect.top);
  if (row?.kind === "tier" && S.sel?.kind === "tier") {
    const inp = $("insLabel");
    if (inp) { inp.focus(); inp.select(); }
  } else if (row?.kind === "lip" && S.sel?.kind === "lip") {
    $("insCodeSel")?.focus();
  }
});

function zoomAround(f, x) {
  const t = tOf(x);
  S.view.pps = Math.max(10, Math.min(20000, S.view.pps * f));
  S.view.t0 = Math.max(0, t - x / S.view.pps);
  syncScroll();
  drawTimeline();
}
function zoomFit() {
  S.view.pps = Math.max(10, (tlWidth() - 10) / Math.max(0.5, duration()));
  S.view.t0 = 0;
  syncScroll();
  drawTimeline();
}
function syncScroll() {
  const span = Math.max(0.0001, duration() - tlWidth() / S.view.pps);
  $("hscroll").value = span > 0 ? Math.round((S.view.t0 / span) * 1000) : 0;
}
$("hscroll").addEventListener("input", (e) => {
  const span = Math.max(0, duration() - tlWidth() / S.view.pps);
  S.view.t0 = (e.target.value / 1000) * span;
  drawTimeline();
});

// ─── Editing operations ──────────────────────────────────────────────────────

function insertEvent() {
  if (!S.lip) { status("No LIP: use New LIP first", true); return; }
  const pos = Math.round(playPos() * LIP_BYTES_PER_SEC);
  if (pos <= 0 || pos >= S.lip.end) { status("Playhead must be inside the LIP", true); return; }
  const ev = S.lip.events;
  if (ev.some((e) => e.pos === pos)) return;
  // Default code: whatever the phones tier says at the playhead, else repeat the current one.
  let code = codeAtPos(pos);
  const phones = findTier(S.tg, /^phones?$/i);
  if (phones && S.cfg) {
    const it = phones.items.find((x) => playPos() >= x.xmin && playPos() < x.xmax);
    if (it) code = textGridToEvents({ tiers: [{ cls: "IntervalTier", name: "phones", items: [it] }] },
      S.cfg.phonemeTable, S.cfg.phonemeMode)[0].code;
  }
  mutate("lip", () => {
    const i = eventIndexAt(pos) + 1;
    ev.splice(i, 0, { code, pos });
    S.sel = { kind: "lip", i };
  });
}

function deleteSelection() {
  const s = S.sel;
  if (!s) return;
  if (s.kind === "lip") {
    if (S.lip.events.length <= 1) return;
    mutate("lip", () => {
      const ev = S.lip.events;
      if (s.i === 0) { ev[0].code = ev[1].code; ev.splice(1, 1); }  // marker 0 stays at 0
      else ev.splice(s.i, 1);
      S.sel = { kind: "lip", i: Math.max(0, Math.min(s.i - 1, ev.length - 1)) };
    });
  } else if (s.kind === "tier") {
    // Remove the selected interval's left boundary (merge into the previous one).
    const items = S.tg.tiers[s.t].items;
    if (s.i === 0) return mergeInterval();
    mutate("tg", () => {
      const prev = items[s.i - 1], cur = items[s.i];
      prev.xmax = cur.xmax;
      prev.text = [prev.text, cur.text].filter(Boolean).join(" ");
      items.splice(s.i, 1);
      S.sel = { kind: "tier", t: s.t, i: s.i - 1 };
    });
  }
}

function splitInterval() {
  const s = S.sel;
  if (s?.kind !== "tier") { status("Select a TextGrid interval first", true); return; }
  const items = S.tg.tiers[s.t].items, it = items[s.i], t = playPos();
  if (t <= it.xmin + 0.001 || t >= it.xmax - 0.001) { status("Put the playhead inside the selected interval", true); return; }
  mutate("tg", () => {
    items.splice(s.i + 1, 0, { xmin: t, xmax: it.xmax, text: "" });
    it.xmax = t;
    S.sel = { kind: "tier", t: s.t, i: s.i + 1 };
  });
}

function mergeInterval() {
  const s = S.sel;
  if (s?.kind !== "tier") { status("Select a TextGrid interval first", true); return; }
  const items = S.tg.tiers[s.t].items;
  if (s.i + 1 >= items.length) return;
  mutate("tg", () => {
    const a = items[s.i], b = items[s.i + 1];
    a.xmax = b.xmax;
    a.text = [a.text, b.text].filter(Boolean).join(" ");
    items.splice(s.i + 1, 1);
  });
}

function rebuildLip() {
  if (!S.tg) { status("No TextGrid loaded", true); return; }
  if (S.lip && S.dirty.lip && !confirm("Replace the edited LIP events with ones built from the TextGrid?")) return;
  try {
    const events = textGridToEvents(S.tg, S.cfg.phonemeTable, S.cfg.phonemeMode);
    mutate("lip", () => {
      const lip = S.lip || newLip(S.stem || "", duration());
      lip.events = events;
      // Keep an existing end marker: vock sets it from the WAV length, which is a few ms
      // shorter than the decoded ACM (encoder delay).
      if (!S.lip) lip.end = Math.round(LIP_BYTES_PER_SEC * (S.audio?.buffer.duration ?? S.tg.xmax));
      lip.warnings = [];
      S.lip = lip;
      S.lipLabel = S.lipLabel || `${S.stem || "new"}.lip (from TextGrid)`;
      S.sel = null;
    });
    status(`Built ${events.length} events from the phones tier`);
  } catch (err) { status(err.message, true); }
}

function makeNewLip() {
  if (S.lip && !confirm("Discard the current LIP and start an empty one?")) return;
  mutate("lip", () => {
    S.lip = newLip(S.stem || "", duration());
    S.lipLabel = `${S.stem || "new"}.lip (new)`;
    S.sel = { kind: "lip", i: 0 };
  });
}

function fitEnd() {
  if (!S.lip || !S.audio) return;
  mutate("lip", () => {
    const ev = S.lip.events;
    S.lip.end = Math.max(ev[ev.length - 1].pos + 1, Math.round(S.audio.buffer.duration * LIP_BYTES_PER_SEC));
  });
}

function setCode(i, code) {
  if (!S.lip || S.lip.events[i]?.code === code) return;
  mutate("lip", () => { S.lip.events[i].code = code; });
  if (!S.play.on) updateHead(S.play.pos, true);
}

function selectRelative(d) {
  const s = S.sel;
  if (!s) return;
  if (s.kind === "lip") {
    const i = Math.max(0, Math.min(S.lip.events.length - 1, s.i + d));
    S.sel = { kind: "lip", i };
    seek(S.lip.events[i].pos / LIP_BYTES_PER_SEC + 0.0005);
  } else {
    const items = S.tg.tiers[s.t].items;
    const i = Math.max(0, Math.min(items.length - 1, s.i + d));
    S.sel = { kind: "tier", t: s.t, i };
    seek(items[i].xmin + 0.0005);
  }
  ensureVisible();
  renderInspector();
}

function nudge(sec) {
  const s = S.sel;
  if (!s || s.i <= 0) return;
  const m = s.kind === "lip" ? { kind: "lip", i: s.i } : { kind: "tier", t: s.t, i: s.i };
  const g = linkedGroup(m);
  mutate(s.kind === "lip" ? "lip" : "tg", () => moveGroup(g, boundaryTime(m) + sec));
}

function ensureVisible() {
  const t = playPos(), w = tlWidth() / S.view.pps;
  if (t < S.view.t0 || t > S.view.t0 + w) { S.view.t0 = Math.max(0, t - w / 3); syncScroll(); }
}

// ─── Inspector ───────────────────────────────────────────────────────────────

function renderInspector() {
  const box = $("inspector");
  const s = S.sel;
  if (!s || (s.kind === "lip" && !S.lip?.events[s.i]) || (s.kind === "tier" && !S.tg?.tiers[s.t]?.items[s.i])) {
    box.innerHTML = '<span class="note">Click an event or interval in the timeline.</span>';
    return;
  }
  // Don't rebuild while the user is typing in it.
  if (box.contains(document.activeElement) && document.activeElement.tagName === "INPUT" && drag == null && box.dataset.key === key(s)) {
    return;
  }
  box.dataset.key = key(s);
  if (s.kind === "lip") {
    const ev = S.lip.events, e = ev[s.i];
    const end = s.i + 1 < ev.length ? ev[s.i + 1].pos : S.lip.end;
    const opts = CODE_NAMES.map((n, c) => `<option value="${c}" ${c === e.code ? "selected" : ""}>0x${c.toString(16).padStart(2, "0")} ${esc(n)} — ${esc(CODE_EXAMPLES[c])} (frame ${frameForCode(c)})</option>`).join("");
    const grid = CODE_NAMES.slice(0, PHONEME_COUNT).map((n, c) => `<button data-code="${c}" class="${c === e.code ? "on" : ""}" style="border-left-color:${FRAME_COLORS[frameForCode(c)]}" title="0x${c.toString(16)} ${esc(CODE_EXAMPLES[c])} → frame ${frameForCode(c)}">${esc(n)}</button>`).join("");
    box.innerHTML = `
      <span class="k">LIP event</span><span>${s.i} of ${ev.length}${s.i === 0 ? " (marker 0, fixed at 0)" : ""}</span>
      <span class="k">Start (s)</span><input id="insStart" type="number" step="0.001" value="${fmtT(e.pos / LIP_BYTES_PER_SEC)}" ${s.i === 0 ? "disabled" : ""}>
      <span class="k">Length</span><span>${((end - e.pos) / LIP_BYTES_PER_SEC * 1000).toFixed(0)} ms · bytes ${e.pos}</span>
      <span class="k">Code</span><select id="insCodeSel">${opts}</select>
      <div class="codegrid">${grid}</div>`;
    $("insCodeSel").onchange = (ev2) => setCode(s.i, +ev2.target.value);
    box.querySelectorAll(".codegrid button").forEach((b) => (b.onclick = () => setCode(s.i, +b.dataset.code)));
    const st = $("insStart");
    st.onchange = () => {
      const pos = Math.round(+st.value * LIP_BYTES_PER_SEC);
      const lo = ev[s.i - 1].pos + 1, hi = end - 1;
      mutate("lip", () => { ev[s.i].pos = Math.max(lo, Math.min(hi, pos)); });
    };
  } else {
    const tier = S.tg.tiers[s.t], it = tier.items[s.i];
    box.innerHTML = `
      <span class="k">Tier</span><span>${esc(tier.name)} · interval ${s.i + 1} of ${tier.items.length}</span>
      <span class="k">Label</span><input id="insLabel" value="${esc(it.text)}">
      <span class="k">Start (s)</span><input id="insXmin" type="number" step="0.001" value="${fmtT(it.xmin)}" ${s.i === 0 ? "disabled" : ""}>
      <span class="k">End (s)</span><input id="insXmax" type="number" step="0.001" value="${fmtT(it.xmax)}" ${s.i === tier.items.length - 1 ? "disabled" : ""}>
      <span class="k">LIP code</span><span>${tierCodeHint(tier, it)}</span>`;
    $("insLabel").onchange = (e2) => mutate("tg", () => { it.text = e2.target.value.trim(); });
    $("insLabel").onkeydown = (e2) => { if (e2.key === "Enter") e2.target.blur(); e2.stopPropagation(); };
    const setB = (j, v) => mutate("tg", () => {
      const items = tier.items;
      const lo = items[j - 1].xmin + 0.001, hi = items[j].xmax - 0.001;
      const x = Math.max(lo, Math.min(hi, v));
      items[j - 1].xmax = x; items[j].xmin = x;
    });
    $("insXmin").onchange = (e2) => setB(s.i, +e2.target.value);
    $("insXmax").onchange = (e2) => setB(s.i + 1, +e2.target.value);
  }
}
const key = (s) => (s.kind === "lip" ? `l${s.i}` : `t${s.t}:${s.i}`);

function tierCodeHint(tier, it) {
  if (!/^phones?$/i.test(tier.name) || !S.cfg) return "—";
  const code = textGridToEvents({ tiers: [{ cls: "IntervalTier", name: "phones", items: [it] }] },
    S.cfg.phonemeTable, S.cfg.phonemeMode)[0].code;
  return `0x${code.toString(16).padStart(2, "0")} ${esc(CODE_NAMES[code])} → frame ${frameForCode(code)}`;
}

// ─── Panels ──────────────────────────────────────────────────────────────────

function renderDirty() {
  $("lipDirty").textContent = S.dirty.lip ? "●" : "";
  $("tgDirty").textContent = S.dirty.tg ? "●" : "";
  $("txtDirty").textContent = S.dirty.txt ? "●" : "";
  const target = S.stem && !isAcmOnly() ? S.stem : null;
  $("saveLip").disabled = !S.lip || !target;
  $("saveTg").disabled = !S.tg || !target;
  $("saveTxt").disabled = !target;
  $("realignBtn").disabled = !target || S.mfaBusy || !(S.speech[S.folder]?.[S.stem] || []).includes("wav");
  $("realignBtn").title = $("realignBtn").disabled && target && !S.mfaBusy
    ? "No work/wav/<stem>.wav for this line (run vock.py --steps wav)"
    : "Save the TXT, then align work/wav/<stem>.wav against it alone with MFA (like mfa_verify.py). The result loads as an unsaved TextGrid.";
  $("saveLip").title = target ? `Write ${target}.lip into the project` : "Pick a line to save into the project, or download";
  $("saveTg").title = target ? `Write ${target}.TextGrid into the project` : "Pick a line to save into the project, or download";
  $("dlLip").disabled = !S.lip;
  $("dlTg").disabled = !S.tg;
  $("undoBtn").disabled = !S.undo.length;
  $("redoBtn").disabled = !S.redo.length;
}

function renderFiles() {
  $("audioInfo").textContent = S.audio
    ? `${S.audio.label} · ${S.audio.buffer.duration.toFixed(3)} s · ${S.audio.buffer.sampleRate} Hz`
    : "—";
  $("lipInfo").textContent = S.lip
    ? `${S.lipLabel} · ${S.lip.events.length} events · ${(S.lip.end / LIP_BYTES_PER_SEC).toFixed(3)} s`
    : "—";
  $("tgInfo").textContent = S.tg
    ? `${S.tgLabel} · ${S.tg.tiers.map((t) => `${t.name}(${t.items.length})`).join(" ")}`
    : "—";
  const warns = [...(S.lip?.warnings || [])];
  if (S.lip && S.audio) {
    const d = S.lip.end / LIP_BYTES_PER_SEC - S.audio.buffer.duration;
    if (Math.abs(d) > 0.05) warns.push(`LIP end is ${d > 0 ? "after" : "before"} the audio end by ${Math.abs(d).toFixed(3)} s`);
  }
  if (S.lip && S.lip.events.length + 1 <= 5) warns.push("5 markers or fewer: the engine logs \"Too few markers to stop speech\"");
  if (S.headInfo) warns.push(S.headInfo);
  $("warnings").innerHTML = warns.map((w) => `<li>${esc(w)}</li>`).join("");
  const locked = S.stem && S.locks.has(S.stem);
  $("lockInfo").innerHTML = !S.stem ? "—" : isAcmOnly() ? "ACM-only holodisk · no MFA" : locked
    ? '<span class="locked">locked</span> · vock.py keeps this TextGrid'
    : "not locked · vock.py's mfa step re-aligns it";
  $("lockBtn").textContent = locked ? "Unlock" : "Lock";
  $("lockBtn").disabled = !S.stem || isAcmOnly();
  renderAlignCheck();
  renderDirty();
}

// ─── TXT vs TextGrid check ───────────────────────────────────────────────────
// Tokens: (sound-tags) whole, everything else split on non-alphanumerics. MFA splits
// hyphens and drops or merges apostrophes, so comparing these runs clean on every
// unedited vock-fo2 line.

function alignTokens(s) {
  return [...s.toLowerCase().matchAll(/\([^()\s]*\)|[a-z0-9]+/g)].map((m) => m[0]);
}

function diffTokens(a, b) {
  const n = a.length, m = b.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  }
  const ops = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { i++; j++; }
    else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) ops.push({ op: "del", w: b[j++] });
    else ops.push({ op: "add", w: a[i++] });
  }
  return ops;
}

function renderAlignCheck() {
  const box = $("alignCheck");
  const words = findTier(S.tg, /^words?$/i);
  if (!words) { box.innerHTML = '<li class="info">No TextGrid words tier.</li>'; return; }
  const tgWords = words.items.map((it) => it.text).filter(Boolean);
  const ops = diffTokens(alignTokens(S.txt), alignTokens(tgWords.join(" ")));
  const items = ops.map((o) => o.op === "add"
    ? `<li class="add" title="In the TXT, not in the TextGrid">+ ${esc(o.w)}</li>`
    : `<li class="del" title="In the TextGrid, not in the TXT">− ${esc(o.w)}</li>`);
  // Words MFA didn't know: their span holds an "spn" phone.
  const phones = findTier(S.tg, /^phones?$/i);
  if (phones) {
    for (const w of words.items) {
      if (w.text && phones.items.some((p) => p.text.toLowerCase() === "spn" && p.xmin >= w.xmin - 1e-6 && p.xmax <= w.xmax + 1e-6)) {
        items.push(`<li class="unk" title="MFA aligned this as spoken noise: add it to dictionaries/custom.*.dict">? ${esc(w.text)} (not in dictionary)</li>`);
      }
    }
  }
  box.innerHTML = items.length ? items.join("")
    : '<li class="ok">✓ TXT matches the TextGrid words</li>';
  if (ops.length) {
    box.insertAdjacentHTML("afterbegin", `<li class="info">${ops.length} difference(s): + only in TXT, − only in TextGrid. Re-align or edit the tiers.</li>`);
  }
}

// ─── MFA re-align and lock ───────────────────────────────────────────────────

async function realignLine() {
  if (!S.stem || S.mfaBusy) return;
  if (S.dirty.tg && !confirm("Discard the unsaved TextGrid edits and re-align?")) return;
  if (S.dirty.txt) await save("txt");
  if (S.dirty.txt) return;  // save failed
  S.mfaBusy = true;
  $("realignBtn").disabled = true;
  const t0 = Date.now();
  status(`Running MFA on ${S.stem}… (usually 30–60 s)`);
  try {
    const r = await fetch(`/api/realign?folder=${S.folder}&stem=${S.stem}`, { method: "POST" });
    const body = await r.text();
    if (!r.ok) throw new Error(JSON.parse(body).error);
    const tg = parseTextGrid(body);
    mutate("tg", () => {
      S.tg = tg;
      S.tgLabel = `${S.stem}.TextGrid (re-aligned, unsaved)`;
      S.sel = null;
    });
    S.realigned = true;
    status(`MFA done in ${((Date.now() - t0) / 1000).toFixed(0)} s. Review it, then Save the TextGrid.`);
    if (S.lip && confirm("Rebuild the LIP from the new TextGrid?")) rebuildLip();
  } catch (e) {
    status(`Re-align failed: ${e.message}`, true);
  } finally {
    S.mfaBusy = false;
    $("realignBtn").disabled = false;
  }
}

async function setLock(on, note = "") {
  if (!S.stem) return;
  const r = await fetch(`/api/lock?folder=${S.folder}&stem=${S.stem}&on=${on ? 1 : 0}&note=${encodeURIComponent(note)}`, { method: "POST" });
  const j = await r.json();
  if (!r.ok) { status(`Lock failed: ${j.error}`, true); return; }
  if (on) S.locks.add(S.stem); else S.locks.delete(S.stem);
  renderFiles();
  status(`${S.stem} ${on ? "added to" : "removed from"} ${j.file}`);
}

function refreshAll() {
  renderFiles();
  renderInspector();
  drawTimeline();
  if (!S.play.on) updateHead(S.play.pos, true);
}

// ─── Talking head ────────────────────────────────────────────────────────────

const headCache = new Map();
async function loadFrm(path) {
  if (headCache.has(path)) return headCache.get(path);
  const frm = new Frm(await gameFile(path), path.split("/").pop());
  headCache.set(path, frm);
  return frm;
}

async function applyHead() {
  stopAnim(false);
  const name = $("headSel").value, mood = $("moodSel").value;
  S.headInfo = "";
  renderMoves();
  if (!name) { S.talkFrm = null; screen.setHead(null); refreshAll(); return; }
  try {
    const frm = await loadFrm(`art/heads/${name}${mood}.frm`);
    setHeadFrm(frm);
  } catch (e) {
    S.talkFrm = null;
    screen.setHead(null);
    S.headInfo = `${name}${mood}.frm: ${e.message}`;
  }
  try { localStorage.setItem("lipstudio.head." + (S.folder || ""), JSON.stringify({ name, mood })); } catch { /* storage off */ }
  refreshAll();
}

function setHeadFrm(frm) {
  stopAnim(false);
  S.talkFrm = frm;
  screen.setHead(frm);
  const notes = [];
  if (frm.frameCount < 9) notes.push(`${frm.name} has ${frm.frameCount} frames; the engine needs 9 (missing ones freeze the mouth)`);
  const xs = frm.frames.filter((f) => f.x !== 0).length;
  if (xs) notes.push(`${frm.name}: ${xs} frame(s) have an x offset, so the head drifts while talking`);
  S.headInfo = notes.join(" · ");
  $("headInfo").textContent = `${frm.name}: ${frm.frameCount} frames, ${frm.frames[0]?.w}×${frm.frames[0]?.h}, shift ${frm.shiftX[0]},${frm.shiftY[0]}`;
  buildFrameStrip(frm);
  S.lastFrame = -1;
}

// ─── Fidgets and mood swings ─────────────────────────────────────────────────
// A button matrix with the engine's rules (game_dialog.cc): fidgets come from the current mood only
// (_gdSetupFidget), and moods change one step at a time, so good ↔ bad goes through neutral
// (_talk_to_critter_reacts). Every frame stays 1000 / fps ms (whole ms, fps 0 means 10). A fidget
// ends on its own frame 0. After a mood swing the new mood stays selected.
// Clicks queue up: buttons follow the mood the queue ends in, so a sequence can be clicked ahead.

const MOOD_NAMES = { g: "good", n: "neutral", b: "bad" };
const ANIM_HOLD = 500;   // ms a fidget's frame 0 stays before the talking frame returns, so a jump there is visible

// Why a move can't be played now ("" = it can). A move is a file suffix: "nf1", "ng".
function moveBlocked(head, mood, move) {
  const file = `${head.name}${move}.frm`;
  if (move[0] !== mood) return `Not from ${MOOD_NAMES[mood]}`;
  if (!head.anims.includes(move)) return `${file} does not exist`;
  if (move[1] !== "f") return head.moods.includes(`${move[1]}p`) ? "" : `${head.name}${move[1]}p.frm does not exist`;
  return +move[2] > (head.fidgets[mood] || 0) ? `The game never plays ${file}: heads.lst gives ${head.fidgets[mood] || 0} ${MOOD_NAMES[mood]} fidget(s)` : "";
}

function renderMoves() {
  const head = S.heads.find((h) => h.name === $("headSel").value);
  const box = $("moves");
  box.replaceChildren();
  $("animStop").disabled = !S.anim;
  if (!head?.anims?.length) return;
  const mood = S.anim ? S.anim.mood : $("moodSel").value[0];
  const moods = Object.keys(MOOD_NAMES);
  const row = (parent, title) => {
    const tr = parent.insertRow();
    tr.append(Object.assign(document.createElement("th"), { textContent: title }));
    return tr;
  };
  const top = row(box.createTHead(), "");
  for (const m of moods) top.append(Object.assign(document.createElement("th"), { textContent: MOOD_NAMES[m], className: m === mood ? "cur" : "" }));
  const body = box.createTBody();
  const button = (tr, text, move, why) => {
    const b = document.createElement("button");
    b.textContent = text;
    b.disabled = !!why;
    b.title = why || `Play ${head.name}${move}.frm`;
    b.dataset.move = move;
    b.classList.toggle("on", S.anim?.now === move);
    b.onclick = () => queueMove(move);
    tr.insertCell().append(b);
  };
  const swings = row(body, "Mood swing");
  for (const to of moods) {
    const from = to !== "n" ? "n" : mood === "n" ? "g" : mood;   // the only mood that leads there
    const why = to === mood ? `Already ${MOOD_NAMES[to]}`
      : from !== mood ? `The game goes from ${MOOD_NAMES[mood]} to ${MOOD_NAMES[to]} through neutral`
        : moveBlocked(head, mood, from + to);
    button(swings, `to ${MOOD_NAMES[to]}`, from + to, why);
  }
  for (const n of [1, 2, 3]) {
    if (!moods.some((m) => head.anims.includes(`${m}f${n}`))) continue;
    const tr = row(body, `Fidget ${n}`);
    for (const m of moods) button(tr, `${m}f${n}`, `${m}f${n}`, moveBlocked(head, mood, `${m}f${n}`));
  }
}

function queueMove(move) {
  const after = move[1] === "f" ? move[0] : move[1];
  if (S.anim) {
    S.anim.queue.push(move);
    S.anim.mood = after;
    renderMoves();
    return;
  }
  pause();
  S.anim = { queue: [move], now: "", mood: after, stopped: false, wake: null };
  runMoves(S.anim);
}

// restore: put the talking head back (of the new mood when a swing finished before the stop).
function stopAnim(restore = true) {
  const run = S.anim;
  if (!run) return;
  S.anim = null;
  run.stopped = true;
  run.wake?.();
  $("animInfo").textContent = "";
  if (!restore) return;
  if (run.swung) { applyHead(); return; }
  screen.setHead(S.talkFrm);
  S.lastFrame = -1;
  updateHead(S.play.pos, true);
  renderMoves();
}

async function runMoves(run) {
  const name = $("headSel").value;
  // Shows one frame for ms at the chosen speed. Deadlines add up, so timer lag does not slow the animation.
  let due = performance.now();
  const show = async (frm, frame, ms) => {
    if (run.stopped) return;
    if (screen.head !== frm) screen.setHead(frm);
    screen.showFrame(frame);
    screen.render();
    $("animInfo").textContent = `${frm.name} frame ${frame} of 0-${frm.frameCount - 1}` + (run.queue.length ? ` · next: ${run.queue.join(", ")}` : "");
    due = Math.max(due, performance.now() - 50) + ms / +$("rateSel").value;
    await new Promise((done) => { run.wake = done; setTimeout(done, Math.max(0, due - performance.now())); });
  };
  try {
    while (!run.stopped && run.queue.length) {
      const move = run.now = run.queue.shift();
      renderMoves();
      // Read from disk each time: these files are usually being edited while you look at them.
      const frm = new Frm(await gameFile(`art/heads/${name}${move}.frm`), `${name}${move}.frm`);
      const delay = Math.trunc(1000 / (frm.fps || 10));
      due = Math.max(due, performance.now());   // loading must not shorten the first frame
      for (let f = 0; f < frm.frameCount && !run.stopped; f++) await show(frm, f, delay);
      if (run.stopped) return;
      if (move[1] !== "f") {
        $("moodSel").value = `${move[1]}p`;
        run.swung = true;
      } else {
        await show(frm, 0, run.queue.length ? delay : ANIM_HOLD);
        if (!run.queue.length && $("loopChk").checked) run.queue.push(move);
      }
    }
  } catch (e) {
    if (!run.stopped) status(e.message, true);
  }
  if (S.anim === run) stopAnim();
}

async function applyBackground() {
  const bg = $("bgSel").value;
  try {
    screen.background = bg ? await loadFrm(`art/backgrnd/${bg}`) : null;
  } catch (e) { status(`${bg}: ${e.message}`, true); screen.background = null; }
  const head = $("headSel").value;
  if (head) try { localStorage.setItem("lipstudio.bg." + head, bg); } catch { /* storage off */ }
  screen.render();
}

function buildFrameStrip(frm) {
  const strip = $("frameStrip");
  strip.innerHTML = "";
  for (let f = 0; f < 9; f++) {
    const fr = frm.frames[Math.min(f, frm.frameCount - 1)];
    const div = document.createElement("div");
    div.className = "fr"; div.dataset.f = f;
    const c = document.createElement("canvas");
    c.width = 388; c.height = 200;
    const ctx = c.getContext("2d");
    const img = ctx.createImageData(388, 200);
    const px = new Uint32Array(img.data.buffer);
    const ox = Math.trunc((388 - fr.w) / 2) + frm.shiftX[0], oy = 200 - fr.h;
    for (let y = 0; y < fr.h; y++) for (let x = 0; x < fr.w; x++) {
      const v = fr.data[y * fr.w + x];
      const X = ox + x, Y = oy + y;
      if (v && X >= 0 && X < 388 && Y >= 0 && Y < 200) px[Y * 388 + X] = pal.rgba[v];
    }
    ctx.putImageData(img, 0, 0);
    const label = document.createElement("span");
    label.textContent = `frame ${f}` + (f >= frm.frameCount ? " (missing)" : "");
    label.style.color = FRAME_COLORS[f];
    div.append(c, label);
    div.title = "Codes: " + CODE_NAMES.filter((_, c2) => frameForCode(c2) === f).join(" ");
    div.onclick = () => {
      if (S.sel?.kind !== "lip") return;
      const cur = S.lip.events[S.sel.i].code;
      if (frameForCode(cur) === f) return;
      // Pick the code that maps to this frame, preferring the TextGrid hint order.
      const code = CODE_NAMES.findIndex((_, c2) => frameForCode(c2) === f);
      setCode(S.sel.i, code);
    };
    strip.append(div);
  }
}

// ─── Loading ─────────────────────────────────────────────────────────────────

async function loadLine(folder, stem) {
  if (anyDirty() && !confirm("Discard unsaved changes?")) { $("stemSel").value = S.stem || ""; return; }
  stop();
  S.folder = folder; S.stem = stem;
  S.lip = null; S.tg = null; S.audio = null; S.txt = ""; S.msg = null;
  S.lipLabel = S.tgLabel = "";
  S.dirty = { lip: false, tg: false, txt: false };
  S.undo = []; S.redo = []; S.sel = null; S.realigned = false;
  try { localStorage.setItem("lipstudio.last", JSON.stringify({ folder, stem })); } catch { /* storage off */ }
  status(`Loading ${stem}…`);
  const kinds = S.speech[folder]?.[stem] || [];
  $("stemKinds").textContent = kinds.join(" · ");
  const tasks = [];
  if (kinds.includes("acm") || kinds.includes("wav")) {
    tasks.push(fetchBuf(stemUrl("audio")).then((b) => setAudioFromBuf(b, kinds.includes("acm") ? `${stem}.acm` : `${stem}.wav`)));
  }
  if (kinds.includes("lip")) {
    tasks.push(fetchBuf(stemUrl("lip")).then((b) => { S.lip = parseLip(b); S.lipLabel = `${stem}.lip`; }));
  }
  if (kinds.includes("textgrid")) {
    tasks.push(fetchBuf(stemUrl("textgrid")).then((b) => { S.tg = parseTextGrid(new TextDecoder().decode(b)); S.tgLabel = `${stem}.TextGrid`; }));
  }
  if (kinds.includes("txt")) {
    tasks.push(fetchBuf(stemUrl("txt")).then((b) => { S.txt = decodeText(b, S.cfg.encoding); S.txtLabel = `${stem}.txt`; }));
  }
  // The MSG entry is optional (a line can have no tag yet), so a 404 is not an error.
  const msgTask = fetchJson(`/api/msg?folder=${folder}&stem=${stem}`).then((m) => { S.msg = m; }, () => { S.msg = null; });
  const res = await Promise.allSettled(tasks);
  await msgTask;
  const errs = res.filter((r) => r.status === "rejected").map((r) => r.reason.message);
  $("txtArea").readOnly = isAcmOnly(folder);
  $("msgText").classList.toggle("holodisk", isAcmOnly(folder));
  setText(S.txt, false);
  // Head defaults to the speech folder: the engine finds speech under SOUND\SPEECH\<head name>\.
  await pickHeadFor(folder);
  zoomFit();
  seek(0);
  refreshAll();
  status(errs.length ? `Loaded ${stem} with errors: ${errs.join("; ")}` : `Loaded ${stem}`, errs.length > 0);
}

async function pickHeadFor(folder) {
  let pref = null;
  try { pref = JSON.parse(localStorage.getItem("lipstudio.head." + folder) || "null"); } catch { /* */ }
  const head = S.heads.find((h) => h.name === (pref?.name || folder));
  if (head && $("headSel").value !== head.name) {
    $("headSel").value = head.name;
    await onHeadChange(pref?.mood);
  } else if (pref?.mood && $("moodSel").value !== pref.mood) {
    $("moodSel").value = pref.mood;
    await applyHead();
  }
}

async function onHeadChange(mood) {
  const name = $("headSel").value;
  const head = S.heads.find((h) => h.name === name);
  if (head) {
    if (mood && head.moods.includes(mood)) $("moodSel").value = mood;
    else if (!head.moods.includes($("moodSel").value) && head.moods.length) $("moodSel").value = head.moods[0];
    let bg = null;
    try { bg = localStorage.getItem("lipstudio.bg." + name); } catch { /* */ }
    bg = bg || head.background;
    if (bg && S.backgrounds.includes(bg)) { $("bgSel").value = bg; await applyBackground(); }
  }
  await applyHead();
}

function setText(t, dirty = true) {
  S.txt = t;
  $("txtArea").value = t;
  // The reply window shows the MSG entry, as in game; the TXT stands in when there is none.
  screen.replyText = S.msg && !S.msg.holodisk ? S.msg.text : t;
  screen.replyOffset = 0;
  if (dirty) S.dirty.txt = true;
  renderDirty();
  renderMsg();
  screen.render();
}

// The MSG entry next to the TXT: the MSG is what the game shows, the TXT is what MFA aligns.
function renderMsg() {
  const info = $("msgInfo"), box = $("msgText");
  if (!S.msg) {
    info.textContent = S.stem ? `— no entry tagged ${S.stem}` : "—";
    box.textContent = "";
    return;
  }
  if (S.msg.holodisk) {
    info.textContent = `{${S.msg.id}} ${S.msg.file.split("/").pop()} · holodisk: ${S.msg.title}`;
    box.textContent = S.msg.text;
    return;
  }
  const norm = (s) => s.replace(/\s+/g, " ").trim();
  const same = norm(S.msg.text) === norm(S.txt);
  info.innerHTML = "";
  info.append(`{${S.msg.id}} ${S.msg.file.split("/").pop()} · `);
  const tag = document.createElement("span");
  tag.className = same ? "same" : "diff";
  tag.textContent = same ? "same as TXT" : "differs from TXT";
  info.append(tag);
  if (S.msg.multiline) {
    const w = document.createElement("span");
    w.className = "diff";
    w.textContent = " · split over lines (vock.py's msg step skips it)";
    info.append(w);
  }
  box.textContent = S.msg.text;
}

async function openFiles(files) {
  for (const f of files) {
    const name = f.name, lower = name.toLowerCase();
    const buf = await f.arrayBuffer();
    try {
      if (lower.endsWith(".lip")) {
        S.undo.push(snapshot());
        S.lip = parseLip(buf); S.lipLabel = name; S.dirty.lip = false;
      } else if (lower.endsWith(".textgrid")) {
        S.undo.push(snapshot());
        S.tg = parseTextGrid(new TextDecoder().decode(buf)); S.tgLabel = name; S.dirty.tg = false;
      } else if (lower.endsWith(".txt")) {
        setText(decodeText(buf, S.cfg.encoding), false); S.txtLabel = name;
      } else if (lower.endsWith(".frm")) {
        const frm = new Frm(buf, name);
        const f0 = frm.frames[0];
        if (frm.frameCount === 1 && f0.w === 388 && f0.h === 200) {
          screen.background = frm;
          $("bgSel").value = "";
        } else {
          setHeadFrm(frm);
          $("headSel").value = "";
          renderMoves();
        }
      } else if (/\.(acm|wav|mp3|ogg|flac|m4a|opus)$/.test(lower)) {
        await setAudioFromBuf(buf, name);
      } else {
        status(`Don't know what to do with ${name}`, true);
        continue;
      }
      status(`Opened ${name}`);
    } catch (e) {
      status(`${name}: ${e.message}`, true);
    }
  }
  zoomFit();
  refreshAll();
}

// ─── Saving ──────────────────────────────────────────────────────────────────

async function save(kind) {
  if (!S.stem) return;
  let body;
  if (kind === "lip") {
    if (!S.lip) return;
    if (!S.lip.name) S.lip.name = S.stem.slice(0, 8);
    body = writeLip(S.lip);
  } else if (kind === "textgrid") {
    if (!S.tg) return;
    body = new TextEncoder().encode(writeTextGrid(S.tg));
  } else {
    body = encodeCp1252(S.txt);
  }
  const r = await fetch(`/api/save?folder=${S.folder}&stem=${S.stem}&kind=${kind}`, { method: "POST", body });
  const j = await r.json();
  if (!r.ok) { status(`Save failed: ${j.error}`, true); return; }
  S.dirty[kind === "textgrid" ? "tg" : kind] = false;
  const kinds = S.speech[S.folder]?.[S.stem];
  if (kinds && !kinds.includes(kind)) kinds.push(kind);
  renderDirty();
  status(`Saved ${j.saved}`);
  if (kind === "textgrid") {
    if ($("lockOnSave").checked && !S.locks.has(S.stem)) {
      await setLock(true, S.realigned ? "re-aligned alone in lip_studio" : "TextGrid hand-edited in lip_studio");
      status(`Saved ${j.saved} and locked it in mfa_lock.cfg`);
    }
    S.realigned = false;
    S.tgLabel = `${S.stem}.TextGrid`;
    renderFiles();
  }
}

const anyDirty = () => S.dirty.lip || S.dirty.tg || S.dirty.txt;

// ─── Wiring ──────────────────────────────────────────────────────────────────

function fillSelect(sel, items, value) {
  sel.innerHTML = items.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join("");
  if (value !== undefined) sel.value = value;
}

function fillStems(folder, stem) {
  const stems = Object.keys(S.speech[folder] || {});
  fillSelect($("stemSel"), stems.map((s) => [s, `${s}  ${S.speech[folder][s].includes("lip") || isAcmOnly(folder) ? "" : "(no lip)"}`]), stem ?? stems[0]);
}

function applyScale() {
  const v = $("scaleSel").value;
  const c = $("screen");
  if (v === "fit") { c.style.width = "100%"; c.style.maxWidth = "none"; }
  else { c.style.width = 640 * +v + "px"; c.style.maxWidth = "100%"; }
  try { localStorage.setItem("lipstudio.scale", v); } catch { /* */ }
}

function wire() {
  $("folderSel").onchange = () => { fillStems($("folderSel").value); loadLine($("folderSel").value, $("stemSel").value); };
  $("stemSel").onchange = () => loadLine($("folderSel").value, $("stemSel").value);
  const step = (d) => {
    const sel = $("stemSel");
    const i = sel.selectedIndex + d;
    if (i < 0 || i >= sel.options.length) return;
    sel.selectedIndex = i;
    loadLine($("folderSel").value, sel.value);
  };
  $("prevLine").onclick = () => step(-1);
  $("nextLine").onclick = () => step(1);
  $("openFiles").onclick = () => $("fileInput").click();
  $("fileInput").onchange = (e) => { openFiles([...e.target.files]); e.target.value = ""; };

  $("playBtn").onclick = () => (S.play.on ? pause() : play());
  $("stopBtn").onclick = stop;
  $("rateSel").onchange = () => { if (S.play.on) { pause(); play(); } };
  $("scaleSel").onchange = applyScale;

  $("headSel").onchange = () => onHeadChange();
  $("moodSel").onchange = applyHead;
  $("bgSel").onchange = applyBackground;

  $("txtArea").addEventListener("input", (e) => { setText(e.target.value); renderAlignCheck(); });
  $("realignBtn").onclick = realignLine;
  $("lockBtn").onclick = () => {
    const on = !S.locks.has(S.stem);
    if (!on && !confirm(`Unlock ${S.stem}? The next vock.py mfa run will re-align it and overwrite the TextGrid.`)) return;
    setLock(on, on ? "locked in lip_studio" : "");
  };
  $("animStop").onclick = () => stopAnim();
  $("optionText").addEventListener("input", (e) => { screen.optionText = e.target.value; screen.render(); });
  $("saveTxt").onclick = () => save("txt");
  $("dlTxt").onclick = () => download(`${S.stem || "line"}.txt`, encodeCp1252(S.txt), "text/plain");
  $("saveLip").onclick = () => save("lip");
  $("saveTg").onclick = () => save("textgrid");
  $("dlLip").onclick = () => S.lip && download(`${S.stem || S.lip.name || "line"}.lip`, writeLip(S.lip));
  $("dlTg").onclick = () => S.tg && download(`${S.stem || "line"}.TextGrid`, writeTextGrid(S.tg), "text/plain");
  $("useWav").onclick = async () => {
    if (!S.stem) return;
    try { await setAudioFromBuf(await fetchBuf(stemUrl("wav")), `${S.stem}.wav`); refreshAll(); status("Playing work/wav"); }
    catch (e) { status(e.message, true); }
  };
  $("useAcm").onclick = async () => {
    if (!S.stem) return;
    try { await setAudioFromBuf(await fetchBuf(stemUrl("audio")), `${S.stem}.acm`); refreshAll(); status("Playing ACM"); }
    catch (e) { status(e.message, true); }
  };

  $("zoomIn").onclick = () => zoomAround(1.5, tlWidth() / 2);
  $("zoomOut").onclick = () => zoomAround(1 / 1.5, tlWidth() / 2);
  $("zoomFit").onclick = zoomFit;
  $("insertEv").onclick = insertEvent;
  $("deleteSel").onclick = deleteSelection;
  $("splitIv").onclick = splitInterval;
  $("mergeIv").onclick = mergeInterval;
  $("gapIv").onclick = insertGap;
  $("wordIv").onclick = insertWord;
  $("rebuildLip").onclick = rebuildLip;
  $("newLip").onclick = makeNewLip;
  $("fitEnd").onclick = fitEnd;
  $("undoBtn").onclick = undo;
  $("redoBtn").onclick = redo;

  // Reply window scroll, like the game's up/down halves.
  $("screen").addEventListener("click", (e) => {
    const r = e.target.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * 640, y = ((e.clientY - r.top) / r.height) * 480;
    const d = DialogScreen.hitReply(x, y);
    if (d) { screen.scrollReply(d); screen.render(); }
  });
  $("screen").addEventListener("mousemove", (e) => {
    const r = e.target.getBoundingClientRect();
    const d = DialogScreen.hitReply(((e.clientX - r.left) / r.width) * 640, ((e.clientY - r.top) / r.height) * 480);
    e.target.style.cursor = d < 0 ? "n-resize" : d > 0 ? "s-resize" : "default";
  });

  document.addEventListener("keydown", (e) => {
    const tag = document.activeElement?.tagName;
    const typing = tag === "TEXTAREA" || (tag === "INPUT" && document.activeElement.type !== "checkbox" && document.activeElement.type !== "range") || tag === "SELECT";
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (S.dirty.lip) save("lip");
      if (S.dirty.tg) save("textgrid");
      if (S.dirty.txt) save("txt");
      return;
    }
    if (typing) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); return; }
    switch (e.key) {
      case " ": e.preventDefault(); S.play.on ? pause() : play(); break;
      case "Home": stop(); break;
      case "Escape": stopAnim(); break;
      case "Delete": case "Backspace": deleteSelection(); break;
      case "i": case "I": insertEvent(); break;
      case "s": case "S": splitInterval(); break;
      case "m": case "M": mergeInterval(); break;
      case "g": case "G": insertGap(); break;
      case "w": case "W": insertWord(); break;
      case "+": case "=": zoomAround(1.5, tlWidth() / 2); break;
      case "-": zoomAround(1 / 1.5, tlWidth() / 2); break;
      case "PageUp": e.preventDefault(); $("prevLine").click(); break;
      case "PageDown": e.preventDefault(); $("nextLine").click(); break;
      case "ArrowLeft": case "ArrowRight": {
        e.preventDefault();
        const d = e.key === "ArrowLeft" ? -1 : 1;
        if (e.altKey) nudge(d * (e.shiftKey ? 0.001 : 0.01));
        else if (S.sel) selectRelative(d);
        else seek(playPos() + d * (e.shiftKey ? 0.01 : 0.1));
        break;
      }
      default: return;
    }
  });

  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => { e.preventDefault(); dragDepth++; document.body.classList.add("dragging"); });
  window.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove("dragging"); } });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault(); dragDepth = 0; document.body.classList.remove("dragging");
    openFiles([...e.dataTransfer.files]);
  });
  window.addEventListener("beforeunload", (e) => { if (anyDirty()) { e.preventDefault(); e.returnValue = ""; } });
  window.addEventListener("resize", () => { resizeTimeline(); drawTimeline(); });
}

// ─── Boot ────────────────────────────────────────────────────────────────────

async function boot() {
  status("Loading game art…");
  S.cfg = await fetchJson("/api/config");
  pal = new Palette(await gameFile("color.pal"));
  const [alltlk, diTalk, hilight1, hilight2, font] = await Promise.all([
    gameFile("art/intrface/alltlk.frm"), gameFile("art/intrface/di_talk.frm"),
    gameFile("art/intrface/hilight1.frm"), gameFile("art/intrface/hilight2.frm"),
    gameFile("font1.aaf"),
  ]);
  screen = new DialogScreen($("screen"), pal, {
    alltlk: new Frm(alltlk), diTalk: new Frm(diTalk),
    hilight1: new Frm(hilight1), hilight2: new Frm(hilight2), font: new AafFont(font),
  });
  screen.render();

  const [speech, heads, locks] = await Promise.all([fetchJson("/api/speech"), fetchJson("/api/heads"), fetchJson("/api/locks")]);
  S.locks = new Set(locks);
  S.speech = speech;
  S.heads = heads.heads;
  S.backgrounds = heads.backgrounds;
  fillSelect($("headSel"), [["", "(none)"], ...S.heads.map((h) => [h.name, `${h.name}${h.moods.length ? "" : " (no lip-sync art)"}`])]);
  fillSelect($("bgSel"), [["", "(none)"], ...S.backgrounds.map((b) => [b, b])]);
  const folders = Object.keys(S.speech);
  fillSelect($("folderSel"), folders.map((f) => [f, `${f}${isAcmOnly(f) ? " · holodisks" : ""} (${Object.keys(S.speech[f]).length})`]));

  try { const sc = localStorage.getItem("lipstudio.scale"); if (sc) $("scaleSel").value = sc; } catch { /* */ }
  applyScale();
  wire();
  resizeTimeline();

  let last = null;
  try { last = JSON.parse(localStorage.getItem("lipstudio.last") || "null"); } catch { /* */ }
  const folder = last && S.speech[last.folder] ? last.folder : folders[0];
  if (folder) {
    $("folderSel").value = folder;
    const stem = last && S.speech[folder][last.stem] ? last.stem : undefined;
    fillStems(folder, stem);
    await loadLine(folder, $("stemSel").value);
  } else {
    status("No speech found in the project. Open files to start.");
    refreshAll();
  }
}

boot().catch((e) => { console.error(e); status(`Startup failed: ${e.message}`, true); });
