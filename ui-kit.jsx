/* ============ FocusDAW UI kit: icons, knobs, faders, meters ============ */
const { useState, useEffect, useRef, useCallback, useMemo } = React;

/* ---------- icons (simple geometric line glyphs) ---------- */
const IC = {
  play: "M8 5v14l11-7z",
  pause: "M7 5h3.5v14H7zM13.5 5H17v14h-3.5z",
  stop: "M6 6h12v12H6z",
  toStart: "M7 5v14M19 5l-9 7 9 7z",
  loop: "M4 9a6 6 0 0 1 6-6h7l-2.2-2.2M20 15a6 6 0 0 1-6 6H7l2.2 2.2",
  repeat: "M5 10V8h11M14 5l3 3-3 3M19 14v2H8M10 19l-3-3 3-3",
  plus: "M12 5v14M5 12h14",
  folder: "M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2.2h7A1.5 1.5 0 0 1 19 8.7v9.3A1.5 1.5 0 0 1 17.5 19.5h-13A1.5 1.5 0 0 1 3 18z",
  mixer: "M5 4v6M5 14v6M12 4v3M12 11v9M19 4v9M19 17v3M2.5 12h5M9.5 8h5M16.5 14h5",
  wave: "M3 12h2l2-6 3 14 3-11 2 7 2-4h4",
  eq: "M4 6h16M4 12h16M4 18h16M9 6v0M15 12v0M7 18v0",
  scissors: "M6 6l12 12M6 18L18 6M8 6.5A2.5 2.5 0 1 1 3 6.5a2.5 2.5 0 0 1 5 0zM8 17.5A2.5 2.5 0 1 1 3 17.5a2.5 2.5 0 0 1 5 0z",
  download: "M12 4v10m0 0l-4-4m4 4l4-4M5 19h14",
  solo: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zm0 5v8",
  zoomIn: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4M11 8v6M8 11h6",
  zoomOut: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4M8 11h6",
  auto: "M4 16c4 0 5-9 9-9s5 6 7 6",
  power: "M12 4v8M6.5 7a8 8 0 1 0 11 0",
  check: "M5 12l5 5L20 6",
  chevron: "M9 6l6 6-6 6",
  trash: "M5 7h14M9 7V5h6v2M7 7l1 13h8l1-13",
  disc: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zm0 6a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  undo: "M4 9h11a5 5 0 0 1 0 10H8M7 6L4 9l3 3",
  redo: "M20 9H9a5 5 0 0 0 0 10h7M17 6l3 3-3 3",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4.5-4.5",
  book: "M4 19.5A2.5 2.5 0 0 1 6.5 17H20M4 19.5A2.5 2.5 0 0 0 6.5 22H20M4 19.5v-14A2.5 2.5 0 0 1 6.5 3H20v14H6.5",
  info: "M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10zm0-14v4m0 4h.01",
  // Metronome: trapezoid body + swung pendulum arm (count-in click toggle).
  metronome: "M9.5 3h5l4 18h-13zM4.5 16h15M12 21L16 7",
  // Pre-roll: an arrow running INTO the record point — playback leads in, then punches in.
  preroll: "M2 12h7M6.5 8.5L10 12l-3.5 3.5M17 7.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9z",
  // Punch: a record dot bracketed by an in/out region — record replaces just that span.
  punch: "M7 5H4v14h3M17 5h3v14h-3M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
};
// The "File Tracks" group holds stems, BOUNCES, and tracks saved before `kind` existed.
// Every batch action on that group must use this same test as the group's own filter — when
// the two disagree, the group shows one set of tracks and the action operates on another
// (v2.3.2: Shift+Mute muted the stems and skipped the bounces sitting right beside them).
function isFileGroupTrack(t) { return !!t && (!t.kind || t.kind === "file" || t.kind === "bounce"); }

function Icon({ name, size = 18, stroke = 1.7, fill = false, style }) {
  const d = IC[name];
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" style={style}
      fill={fill ? "currentColor" : "none"} stroke={fill ? "none" : "currentColor"}
      strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  );
}

/* ---------- engine tick hook (re-render on transport / meters) ---------- */
function useTick(active = true) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!active) return;
    let raf;
    const loop = () => { set((n) => (n + 1) % 1e6); raf = requestAnimationFrame(loop); };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [active]);
}

/* ---------- wheel-over-control helper ----------
   Attaches a non-passive native `wheel` listener to ref.current and calls
   onStep(+1) on scroll-up / onStep(-1) on scroll-down. React 18 registers
   onWheel as passive at the root (preventDefault would be ignored), so we
   attach our own listener to stop the surrounding area from scrolling while
   the user adjusts a knob / slider / fader. */
function useWheelStep(ref, onStep) {
  const cb = useRef(onStep);
  cb.current = onStep; // keep latest closure (fresh value/min/max each render)
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const h = (e) => { e.preventDefault(); cb.current(e.deltaY < 0 ? 1 : -1); };
    el.addEventListener("wheel", h, { passive: false });
    return () => el.removeEventListener("wheel", h);
  }, []);
}

/* Nudge a linear gain value by `dir` notches of `dbStep` decibels, snapped to the
   dbStep grid and clamped to [0, maxGain]. Scrolling below ~-60 dB → 0 (silence). */
function nudgeGainDb(gain, dir, maxGain, dbStep = 1) {
  const db = gain <= 0.0001 ? -60 : 20 * Math.log10(gain);
  const ndb = Math.round(db / dbStep) * dbStep + dir * dbStep;
  if (ndb <= -60) return 0;
  return Math.max(0, Math.min(maxGain, Math.pow(10, ndb / 20)));
}

/* ---------- rotary knob ---------- */
function Knob({ value, min = 0, max = 1, onChange, onBeforeChange, size = 38, label, unit, format, color = "var(--amber)", curve = 1, wheelStep = 0.01 }) {
  const ref = useRef(null);
  const norm = (value - min) / (max - min);
  const ang = -135 + Math.pow(norm, 1 / curve) * 270;
  const drag = useRef(null);
  const onDown = (e) => {
    e.preventDefault();
    drag.current = { y: e.clientY, v: value };
    // ONE undo per drag, taken lazily before the first value that actually differs. A knob
    // only changes on drag, so snapshotting on mousedown made every plain click stack an
    // undo entry that restores what you already have — it eats the next Ctrl+Z and clears
    // Redo. (Fader/SleekSlider jump to the click position, so their mousedown snapshot is
    // a real change; the wheel handler below already guards the same way.)
    let pushed = false;
    const move = (ev) => {
      const dy = drag.current.y - ev.clientY;
      let nv = drag.current.v + (dy / 160) * (max - min);
      nv = Math.max(min, Math.min(max, nv));
      if (nv === value) return;
      if (!pushed) { pushed = true; if (onBeforeChange) onBeforeChange(); }
      onChange(nv);
    };
    const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
  };
  /* wheel over the knob nudges the value by wheelStep (one display unit) per notch */
  useWheelStep(ref, (dir) => {
    let nv = value + dir * wheelStep;
    nv = Math.round(nv / wheelStep) * wheelStep; // snap to step grid, avoid float drift
    nv = Math.max(min, Math.min(max, nv));
    if (nv === value) return;
    if (onBeforeChange) onBeforeChange();
    onChange(nv);
  });
  // Double-click resets to centre — but only snapshot if that actually moves it.
  const onDbl = () => {
    const mid = (min + max) / 2;
    if (value === mid) return;
    if (onBeforeChange) onBeforeChange();
    onChange(mid);
  };
  const r = size / 2;
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4, userSelect: "none" }}>
      <div ref={ref} onMouseDown={onDown} onDoubleClick={onDbl}
        style={{ width: size, height: size, cursor: "ns-resize", position: "relative" }}>
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
          <circle cx={r} cy={r} r={r - 2} fill="var(--knob-body, #211c16)" stroke="rgba(0,0,0,.5)" strokeWidth="1.5" />
          <circle cx={r} cy={r} r={r - 2} fill="none" stroke="#3a342c" strokeWidth="3"
            strokeDasharray={`${2 * Math.PI * (r - 2) * 0.75} 999`}
            transform={`rotate(135 ${r} ${r})`} strokeLinecap="round" />
          <circle cx={r} cy={r} r={r - 2} fill="none" stroke={`var(--knob-arc, ${color})`} strokeWidth="3"
            strokeDasharray={`${2 * Math.PI * (r - 2) * 0.75 * norm} 999`}
            transform={`rotate(135 ${r} ${r})`} strokeLinecap="round" />
          <line x1={r} y1={r} x2={r} y2={6} stroke={`var(--knob-arc, ${color})`} strokeWidth="2.2" strokeLinecap="round"
            transform={`rotate(${ang} ${r} ${r})`} />
        </svg>
      </div>
      {label && <div style={{ fontSize: 9.5, color: "var(--muted)", textTransform: "uppercase", letterSpacing: ".06em", fontWeight: 600 }}>{label}</div>}
      {format && <div className="mono" style={{ fontSize: 10, color: "var(--cream-2)" }}>{format(value)}</div>}
    </div>
  );
}

/* ---------- vertical fader ---------- */
/* ---------- fader taper ----------
 * The slider position maps to LOUDNESS (dB), not raw gain. A linear-gain fader
 * spends its top half on just 0..-6 dB and crams all the audible attenuation into
 * the bottom sliver, so most travel feels inert. Here position p∈[0,1] maps to
 * dB∈[FADER_MIN_DB, maxDb] (maxDb = 20log10(max): 0 dB at max=1, +6 dB at max=2),
 * and p=0 is true silence (-∞). Equal travel ≈ equal dB change. */
const FADER_MIN_DB = -60;
function faderPosToGain(p, max) {
  if (p <= 0) return 0;
  const maxDb = 20 * Math.log10(max);
  const db = FADER_MIN_DB + p * (maxDb - FADER_MIN_DB);
  if (db <= FADER_MIN_DB) return 0;
  return Math.pow(10, db / 20);
}
function faderGainToPos(g, max) {
  if (g <= 0) return 0;
  const maxDb = 20 * Math.log10(max);
  const db = 20 * Math.log10(g);
  return Math.max(0, Math.min(1, (db - FADER_MIN_DB) / (maxDb - FADER_MIN_DB)));
}
function Fader({ value, onChange, onBeforeChange, height = 120, color = "var(--amber)", showVal, max = 1, scale = "db" }) {
  const ref = useRef(null);
  const norm = scale === "linear" ? Math.max(0, Math.min(1, value / max)) : faderGainToPos(value, max);
  const set = (clientY) => {
    const el = ref.current; const r = el.getBoundingClientRect();
    let n = 1 - (clientY - r.top) / r.height;
    n = Math.max(0, Math.min(1, n));
    onChange(scale === "linear" ? n * max : faderPosToGain(n, max));
  };
  const onDown = (e) => {
    e.preventDefault();
    if (onBeforeChange) onBeforeChange();
    set(e.clientY);
    const move = (ev) => set(ev.clientY);
    const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
  };
  /* wheel = 1 dB per notch (Fader is always a volume/gain control here) */
  useWheelStep(ref, (dir) => {
    const nv = nudgeGainDb(value, dir, max);
    if (nv === value) return;
    if (onBeforeChange) onBeforeChange();
    onChange(nv);
  });
  const trackH = height - 8;
  return (
    <div ref={ref} onMouseDown={onDown} style={{ width: 26, height, position: "relative", cursor: "ns-resize" }}>
      <div style={{ position: "absolute", left: "50%", top: 4, bottom: 4, width: 4, transform: "translateX(-50%)", background: "#1a1611", borderRadius: 3, boxShadow: "inset 0 0 0 1px rgba(0,0,0,.5)" }} />
      <div style={{ position: "absolute", left: "50%", bottom: `calc(${norm * 100}% - 8px)`, width: 4, transform: "translateX(-50%)", height: 4, background: color, borderRadius: 3, top: 4 }} />
      {/* 0dB marker — shown when max > 1; positioned on the dB taper (unity gain) */}
      {max > 1 && <div style={{ position: "absolute", left: "50%", bottom: (scale === "linear" ? 1 / max : faderGainToPos(1, max)) * trackH, transform: "translate(-50%, 50%)", width: 20, height: 1.5, background: "var(--faint)", borderRadius: 1, pointerEvents: "none" }} />}
      <div style={{ position: "absolute", left: "50%", bottom: norm * trackH, transform: "translate(-50%,50%)", width: 22, height: 13, borderRadius: 3, background: "var(--fader-knob, linear-gradient(#4a4338,#2c2720))", border: "1px solid rgba(0,0,0,.5)", boxShadow: "0 2px 4px rgba(0,0,0,.5)" }}>
        <div style={{ position: "absolute", top: "50%", left: 3, right: 3, height: 1.5, transform: "translateY(-50%)", background: color, opacity: .8 }} />
      </div>
    </div>
  );
}

/* ---------- VU meter (vertical, reads engine level) ---------- */
function Meter({ level, height = 120, width = 8, stereo = false }) {
  const gap = 1.5;
  // Scale segment count to the meter height. With a fixed 22 segments the inter-cell
  // gaps alone (21 × 1.5 ≈ 31.5px) exceed a short meter's height, collapsing every
  // cell to 0px — which made the small track-header meters invisible.
  const segs = Math.max(6, Math.min(22, Math.round((height - gap) / 3.5)));
  const lit = Math.round((level || 0) * segs);
  const cells = [];
  for (let i = 0; i < segs; i++) {
    const frac = i / segs;
    const on = i < lit;
    let col = "var(--green)";
    if (frac > 0.82) col = "var(--red)"; else if (frac > 0.62) col = "var(--amber)";
    cells.push(<div key={i} style={{ flex: 1, minHeight: 1, background: on ? col : "rgba(0,0,0,.32)", borderRadius: 1, opacity: on ? 1 : .85, boxShadow: on ? `0 0 4px ${col}` : "none", transition: "opacity .05s" }} />);
  }
  return (
    <div style={{ display: "flex", flexDirection: "column-reverse", gap, width, height }}>{cells}</div>
  );
}

/* ---------- solo / mute buttons ---------- */
function SoloBtn({ on, onClick, size = 24, disabled = false }) {
  return <button onClick={disabled ? undefined : onClick} disabled={disabled} title={disabled ? "Solo unavailable until audio is re-linked" : "Solo"} style={{ width: size, height: size, borderRadius: 6, fontWeight: 700, fontSize: 11,
    background: on ? "var(--amber)" : "var(--surface2)", color: on ? "#241a0a" : "var(--dim)",
    border: "1px solid " + (on ? "var(--amber)" : "var(--line-strong)"), boxShadow: on ? "0 0 10px color-mix(in srgb,var(--amber) 50%,transparent)" : "none",
    opacity: disabled ? .38 : 1, cursor: disabled ? "not-allowed" : "pointer" }}>S</button>;
}
function MuteBtn({ on, auto, onClick, onMouseDown, size = 24, disabled = false }) {
  // `auto` = implicitly muted because another track is soloed (display only)
  // onMouseDown exists so a caller can stop the press from reaching a selection handler
  // underneath — Shift+Mute must not also extend the track selection (v2.3.3).
  const active = on || auto;
  return <button onClick={disabled ? undefined : onClick} onMouseDown={disabled ? undefined : onMouseDown} disabled={disabled} title={disabled ? "Mute unavailable until audio is re-linked" : (!on && auto ? "Muted (Solo active elsewhere)" : "Mute")}
    style={{ width: size, height: size, borderRadius: 6, fontWeight: 700, fontSize: 11,
    background: active ? "var(--red)" : "var(--surface2)",
    color: active ? "#fff" : "var(--dim)",
    border: "1px solid " + (active ? "var(--red)" : "var(--line-strong)"),
    boxShadow: active ? "0 0 10px rgba(217,106,78,.5)" : "none",
    opacity: disabled ? .38 : 1, cursor: disabled ? "not-allowed" : "pointer" }}>M</button>;
}

/* ---------- segmented toggle ---------- */
function Seg({ options, value, onChange, small }) {
  return (
    <div style={{ display: "inline-flex", background: "var(--bg)", borderRadius: 8, padding: 2, border: "1px solid var(--line)" }}>
      {options.map((o) => (
        <button key={o.v} onClick={() => onChange(o.v)} style={{ padding: small ? "3px 9px" : "5px 12px", fontSize: small ? 11 : 12, fontWeight: 600, borderRadius: 6,
          background: value === o.v ? "var(--surface3)" : "transparent", color: value === o.v ? "var(--cream)" : "var(--muted)" }}>{o.l}</button>
      ))}
    </div>
  );
}

function fmtTime(s) {
  const m = Math.floor(s / 60); const sec = Math.floor(s % 60); const ms = Math.floor((s % 1) * 100);
  return `${m}:${String(sec).padStart(2, "0")}.${String(ms).padStart(2, "0")}`;
}
function fmtDb(g) { if (g <= 0.0001) return "-\u221e"; const db = 20 * Math.log10(g); return (db >= 0 ? "+" : "") + db.toFixed(1); }

/* ---------- sleek horizontal slider ---------- */
function SleekSlider({ value, min = 0, max = 1, step = 0.01, onChange, onBeforeChange, width = 108, ticks = 5, onWheel }) {
  const ref = useRef(null);
  const frac = Math.max(0, Math.min(1, (value - min) / (max - min)));
  const set = (clientX) => {
    const r = ref.current.getBoundingClientRect();
    let f = (clientX - r.left) / r.width;
    f = Math.max(0, Math.min(1, f));
    let v = min + f * (max - min);
    if (step) v = Math.round(v / step) * step;
    onChange(Math.max(min, Math.min(max, v)));
  };
  const onDown = (e) => {
    e.preventDefault();
    if (onBeforeChange) onBeforeChange();
    set(e.clientX);
    const move = (ev) => set(ev.clientX);
    const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
  };
  /* wheel nudges by one `step` per notch (= 1 display unit for percent sliders).
     `onWheel(dir)` overrides this for non-linear sliders (e.g. log-scale zoom). */
  useWheelStep(ref, (dir) => {
    if (onWheel) { onWheel(dir); return; }
    const st = step || 0.01;
    let nv = value + dir * st;
    nv = Math.round(nv / st) * st; // snap to step grid, avoid float drift
    nv = Math.max(min, Math.min(max, nv));
    if (nv === value) return;
    if (onBeforeChange) onBeforeChange();
    onChange(nv);
  });
  return (
    <div className="sleek" ref={ref} onMouseDown={onDown} style={{ width }}>
      <div className="strack" />
      {Array.from({ length: ticks }).map((_, i) => (
        <span key={i} className="stick" style={{ left: `${(i / (ticks - 1)) * 100}%` }} />
      ))}
      <div className="sfill" style={{ width: `${frac * 100}%` }} />
      <div className="sthumb" style={{ left: `${frac * 100}%` }} />
    </div>
  );
}

// Dropdown that switches the Advanced Effect window between its modules
// `current` is the module shown in this window.
// v2.13.7 — same order and names as the main menu ▸ Advanced Effects (app.jsx advancedItems):
// it used to read "Spatial Field · Ambience · Equalizer" (사용자 요청 2026-12-04).
const ADVANCED_VIEWS = [
  { key: "ambience", label: "Ambience" },
  { key: "pan", label: "Auto Panning" },
  { key: "eq", label: "Equalizer Setup" },
];
function AdvancedViewMenu({ current }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); };
  }, [open]);
  const currentLabel = (ADVANCED_VIEWS.find((v) => v.key === current) || ADVANCED_VIEWS[0]).label;
  const choose = (key) => {
    setOpen(false);
    if (key === current) return;
    if (window.electronAPI && window.electronAPI.navigateAdvanced) window.electronAPI.navigateAdvanced(key);
  };
  return (
    <div className="aef-viewmenu" ref={ref}>
      <button className={"aef-viewmenu-btn" + (open ? " open" : "")} onClick={() => setOpen((o) => !o)} aria-haspopup="listbox" aria-expanded={open}>
        <span>{currentLabel}</span>
        <svg className="aef-viewmenu-caret" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true"><polyline points="6 9 12 15 18 9" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {open && (
        <div className="aef-viewmenu-list" role="listbox">
          {ADVANCED_VIEWS.map((v) => (
            <button key={v.key} role="option" aria-selected={v.key === current}
              className={"aef-viewmenu-item" + (v.key === current ? " active" : "")}
              onClick={() => choose(v.key)}>
              {v.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

Object.assign(window, { Icon, IC, useTick, Knob, Fader, Meter, SoloBtn, MuteBtn, Seg, SleekSlider, fmtTime, fmtDb,
  useWheelStep, nudgeGainDb, AdvancedViewMenu,
  useState, useEffect, useRef, useCallback, useMemo });
