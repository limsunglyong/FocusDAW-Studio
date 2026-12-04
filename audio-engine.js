/* ============================================================
   FocusDAW — Web Audio engine
   Real audio graph, demo-stem synthesis, transport, per-track
   FX (filter / reverb / echo), master EQ + fade, metering,
   and sample-accurate volume automation.
   ============================================================ */
(function () {
  "use strict";

  const DEMO_STEP = 0.5;
  const DEMO_SECTION = 4;
  const DEMO_SECTIONS = 4;
  const DURATION = DEMO_SECTIONS * DEMO_SECTION; // 16s demo loop
  const PROJECT_SCHEMA_VERSION = 2;

  // v2.8.4 — **빈 프로젝트**에만 쓰는 표시용 최소 길이.
  //
  // 🔴 `DURATION`(데모 루프 16초)과 갈라놓는 것이 이 상수의 존재 이유다. 둘은 뜻이
  // 다른데 한 상수가 두 역할을 하다가 결함이 됐다 — `_projectClipDuration()` 이
  // `Math.max(DURATION, …)` 으로 돌려주는 바람에 **11.9초 클립을 실어도 타임라인이
  // 16초**가 됐다(B-Project-MinDuration). 그 하한은 설계가 아니라 v0.16.16 에서
  // 이미 고쳤던 결함이 v1.17.15 의 새 함수로 되살아난 것이었다.
  //
  // 이제 하한은 **아무것도 없을 때만** 쓴다. 클립이 하나라도 있으면 길이는 내용이
  // 정한다. 값이 16인 것은 빈 화면의 눈금이 예전과 같아 보이게 하려는 것뿐이고,
  // 데모 길이와는 무관하다 — 바꾸고 싶으면 여기만 바꾸면 된다.
  const PROJECT_MIN_SEC = 16;

  // v2.7.3 — the clip-wide pitch-correction defaults. `strength` and `keepVibrato` live in TWO
  // places by design: HERE, as the value every note of the clip takes unless the user says
  // otherwise, and in clip.pitch.edits[] for the notes that DO say otherwise.
  //
  // 🔴 The split is not tidiness. The editor's "is this note untouched?" test compares a note
  // against these defaults, and two things hang off that answer: what gets written to edits[],
  // and which notes are drawn in the "you moved this" colour (v2.7.1). Fold a global strength
  // change into per-note entries instead and both break at once — ~300 edits on a 3-minute
  // take, carried in every undo snapshot, and a roll where every note reads as moved.
  //
  // Projects written before v2.7.3 have no `defaults` block and read as the shipped values,
  // which is exactly what they were built under.
  // v2.7.5 — the spans whose note BOUNDARIES the user owns (설계 §4-2). A split is a span
  // with cut points inside it; a merge is a span with none. Re-analysis throws away the new
  // segmentation inside these and re-lays the user's boundaries instead.
  //
  // 🔴 Boundaries only — no target/strength/keepVibrato. Those stay in edits[], anchored by
  // overlap. Storing values here too would put the same value in two places and let them fight
  // over one note, which is exactly the defect pair v2.7.1 had to invent peRewriteEdits to fix.
  function pitchLayout(list) {
    const out = [];
    for (const sp of Array.isArray(list) ? list : []) {
      const t0 = Number(sp && sp.t0), t1 = Number(sp && sp.t1);
      if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) continue;
      const cuts = [];
      for (const c of Array.isArray(sp.cuts) ? sp.cuts : []) {
        const v = Number(c);
        // A cut on or outside the edge says nothing — the span already ends there.
        if (Number.isFinite(v) && v > t0 && v < t1) cuts.push(v);
      }
      cuts.sort((a, b) => a - b);
      out.push({ t0, t1, cuts });
    }
    return out;
  }

  const PITCH_DEFAULTS = { strength: 1, keepVibrato: true };
  function pitchDefaults(d) {
    // 🔴 `Number(d && d.strength)` 로 쓰면 안 된다 — d 가 null 일 때 Number(null) 은 NaN 이
    // 아니라 **0** 이고, 0 은 유한하므로 아래 검사를 통과해 버린다. 그러면 defaults 를 한 번도
    // 쓰지 않은 클립이 strength 0(= 보정 안 함)으로 열린다. 하네스 ⑦이 잡은 결함이다.
    const s = d ? Number(d.strength) : NaN;
    return {
      strength: Number.isFinite(s) ? Math.min(1, Math.max(0, s)) : PITCH_DEFAULTS.strength,
      keepVibrato: d && d.keepVibrato !== undefined ? d.keepVibrato !== false : PITCH_DEFAULTS.keepVibrato,
    };
  }

  // v2.11.2 — 트랙의 소스 중 **지금 쓰이는 것**의 id. 소스를 가리키는 길은 셋뿐이다:
  // 주 소스(sources[0], 트랙 자체의 파일) · 클립의 sourceId(테이크·comp 도 결국 클립을
  // 거친다) · 클립 pitch 의 baseSourceId / printedSourceId(Revert 와 재편집이 쓴다).
  //
  // 왜 필요한가 — Pitch Editor 의 Apply 는 새 보정본을 소스로 **추가**하고, 옛 보정본은
  // Undo 가 되살릴 수 있어 목록에 남긴다. 그 목록이 저장 파일로 그대로 나가 재열기마다 전부
  // 읽혔다(사용자 보고: Audio In 소스 19개 중 17개가 아무도 안 쓰는 옛 보정본, 42 MB × 17).
  // Clean Up Unused Recordings 도 "목록에 있으면 쓰는 중" 으로 판정해 영영 못 지웠다.
  //
  // 🔴 Undo 스냅샷에는 쓰지 않는다 — 스냅샷의 옛 소스는 Undo 가 실제로 되살리는 것이다.
  // 쓰는 곳은 저장(exportProject) · 열기(importProject) · Clean Up 판정뿐이다.
  function liveSourceIds(sources, clips) {
    const ids = new Set();
    const s0 = sources && sources[0];
    if (s0 && s0.id) ids.add(s0.id);
    for (const c of (clips || [])) {
      if (!c) continue;
      if (c.sourceId) ids.add(c.sourceId);
      const p = c.pitch;
      if (p && p.baseSourceId) ids.add(p.baseSourceId);
      if (p && p.printedSourceId) ids.add(p.printedSourceId);
    }
    return ids;
  }

  function makeCtx() {
    const C = window.AudioContext || window.webkitAudioContext;
    return new C();
  }

  // ---------- synthesis helpers --------------------------------
  function noise(len) {
    const a = new Float32Array(len);
    for (let i = 0; i < len; i++) a[i] = Math.random() * 2 - 1;
    return a;
  }
  function adsr(i, len, a, d, s, r, sus) {
    // returns env value at sample i over a note of `len` samples
    const t = i / len;
    const at = a, dt = a + d, rt = 1 - r;
    if (t < at) return t / at;
    if (t < dt) return 1 - (1 - s) * ((t - at) / d);
    if (t < rt) return s;
    return s * (1 - (t - rt) / r);
  }

  // build one mono Float32 buffer of DURATION using a render fn
  function renderMono(ctx, fn) {
    const sr = ctx.sampleRate;
    const len = Math.floor(DURATION * sr);
    const buf = ctx.createBuffer(1, len, sr);
    const ch = buf.getChannelData(0);
    fn(ch, sr, len);
    // soft clip / normalize a touch
    let peak = 0;
    for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(ch[i]));
    if (peak > 0.0001) {
      const g = 0.82 / peak;
      for (let i = 0; i < len; i++) ch[i] = Math.tanh(ch[i] * g * 1.05);
    }
    return buf;
  }

  function addNote(ch, sr, startSec, durSec, freq, type, amp) {
    const start = Math.floor(startSec * sr);
    const len = Math.floor(durSec * sr);
    for (let i = 0; i < len; i++) {
      const idx = start + i;
      if (idx >= ch.length) break;
      const t = i / sr;
      let s;
      const ph = 2 * Math.PI * freq * t;
      if (type === "saw") {
        s = 0;
        for (let h = 1; h <= 8; h++) s += Math.sin(ph * h) / h;
        s *= 0.5;
      } else if (type === "square") {
        s = Math.sign(Math.sin(ph)) * 0.6;
      } else if (type === "tri") {
        s = (2 / Math.PI) * Math.asin(Math.sin(ph));
      } else {
        s = Math.sin(ph); // sine
      }
      const env = adsr(i, len, 0.02, 0.15, 0.6, 0.25, true);
      ch[idx] += s * env * amp;
    }
  }

  function synthDrums(ch, sr) {
    const step = DEMO_STEP;
    for (let section = 0; section < DEMO_SECTIONS; section++) {
      const b0 = section * DEMO_SECTION;
      [0, 2, 3.5].forEach((bt) => kick(ch, sr, b0 + bt));
      [1, 3].forEach((bt) => snare(ch, sr, b0 + bt));
      for (let h = 0; h < 8; h++) hat(ch, sr, b0 + h * step);
      hat(ch, sr, b0 + 3.75, 0.18);
    }
  }
  function kick(ch, sr, at) {
    const len = Math.floor(0.32 * sr), s0 = Math.floor(at * sr);
    for (let i = 0; i < len; i++) {
      const idx = s0 + i; if (idx >= ch.length) break;
      const t = i / sr;
      const f = 120 * Math.exp(-t * 30) + 42;
      const env = Math.exp(-t * 9);
      ch[idx] += Math.sin(2 * Math.PI * f * t) * env * 0.95;
    }
  }
  function snare(ch, sr, at) {
    const len = Math.floor(0.2 * sr), s0 = Math.floor(at * sr);
    const n = noise(len);
    for (let i = 0; i < len; i++) {
      const idx = s0 + i; if (idx >= ch.length) break;
      const t = i / sr;
      const env = Math.exp(-t * 22);
      const tone = Math.sin(2 * Math.PI * 180 * t) * 0.3;
      ch[idx] += (n[i] * 0.7 + tone) * env * 0.6;
    }
  }
  function hat(ch, sr, at, amp = 0.12) {
    const len = Math.floor(0.05 * sr), s0 = Math.floor(at * sr);
    const n = noise(len);
    for (let i = 0; i < len; i++) {
      const idx = s0 + i; if (idx >= ch.length) break;
      const t = i / sr;
      const env = Math.exp(-t * 90);
      ch[idx] += n[i] * env * amp;
    }
  }

  const N = {
    C2: 65.41, D2: 73.42, E2: 82.41, F2: 87.31, G2: 98.0, A2: 110.0,
    C3: 130.81, D3: 146.83, E3: 164.81, F3: 174.61, G3: 196.0, A3: 220.0, B3: 246.94,
    C4: 261.63, D4: 293.66, E4: 329.63, F4: 349.23, G4: 392.0, A4: 440.0, B4: 493.88,
    C5: 523.25, D5: 587.33, E5: 659.25, F5: 698.46, G5: 783.99, A5: 880.0,
  };

  // chord progression C - G - Am - F
  const PROG = [
    { bass: N.C2, fifth: N.G2, chord: [N.C4, N.E4, N.G4], guitar: [N.C4, N.E4, N.G4, N.C5] },
    { bass: N.G2, fifth: N.D3, chord: [N.B3, N.D4, N.G4], guitar: [N.G3, N.B3, N.D4, N.G4] },
    { bass: N.A2, fifth: N.E3, chord: [N.A3, N.C4, N.E4], guitar: [N.A3, N.C4, N.E4, N.A4] },
    { bass: N.F2, fifth: N.C3, chord: [N.A3, N.C4, N.F4], guitar: [N.F3, N.A3, N.C4, N.F4] },
  ];

  function synthBass(ch, sr) {
    PROG.forEach((p, section) => {
      const b0 = section * DEMO_SECTION;
      [0, 1.5, 2, 3].forEach((beat, i) => {
        const f = i === 1 ? p.fifth : p.bass;
        addNote(ch, sr, b0 + beat, 0.75, f, "saw", 0.36);
      });
    });
  }
  function synthPiano(ch, sr) {
    PROG.forEach((p, section) => {
      const b0 = section * DEMO_SECTION;
      [0, 1.5, 2.5].forEach((beat, hit) => {
        p.chord.forEach((f) => addNote(ch, sr, b0 + beat, hit === 0 ? 1.25 : 0.9, f, "tri", 0.18));
        addNote(ch, sr, b0 + beat, 1.0, p.bass * 2, "sine", 0.1);
      });
    });
  }
  function synthGuitar(ch, sr) {
    const step = DEMO_STEP;
    PROG.forEach((p, section) => {
      const b0 = section * DEMO_SECTION;
      for (let i = 0; i < 8; i++) {
        const f = p.guitar[i % p.guitar.length];
        addNote(ch, sr, b0 + i * step, 0.34, f, "tri", i % 2 ? 0.12 : 0.16);
      }
    });
  }
  function synthLead(ch, sr) {
    const step = DEMO_STEP;
    const mel = [
      [N.E5, N.D5, N.C5, N.G4, N.C5, N.D5, N.E5, N.G5],
      [N.D5, N.B4, N.G4, N.D5, N.E5, N.D5, N.B4, N.G4],
      [N.C5, N.E5, N.A5, N.G5, N.E5, N.C5, N.D5, N.E5],
      [N.A4, N.C5, N.F5, N.E5, N.C5, N.A4, N.G4, N.C5],
    ];
    mel.forEach((section, si) => {
      const b0 = si * DEMO_SECTION;
      section.forEach((f, ni) =>
        addNote(ch, sr, b0 + ni * step, step * 0.78, f, "square", 0.11)
      );
    });
  }

  // impulse response for reverb
  function makeIR(ctx, seconds, decay) {
    const sr = ctx.sampleRate, len = Math.floor(seconds * sr);
    const ir = ctx.createBuffer(2, len, sr);
    for (let c = 0; c < 2; c++) {
      const d = ir.getChannelData(c);
      for (let i = 0; i < len; i++)
        d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
    }
    return ir;
  }

  // Procedural impulse response for the Ambience (Sound Environment / room type)
  // bus. Builds pre-delay + a diffuse decaying tail with HF damping (distance /
  // material absorption) + a few early reflections, with controllable stereo
  // width. Shared by realtime playback and offline (Export) render so both
  // reflect the chosen room identically. `spec` = a ROOM_PRESETS entry.
  // Slap-echo tap times (seconds, relative to pre-delay end) for a given size —
  // shared by the engine IR and the UI graph so both agree. base ~90ms × size.
  function roomEchoTaps(spec) {
    const echo = spec.echo || 0;
    if (echo <= 0) return [];
    const base = 0.09 * (0.5 + (spec.size == null ? 0.5 : spec.size)); // ~45..135ms
    const taps = [];
    for (let n = 1; n <= 3; n++) taps.push({ t: base * n, g: echo * Math.pow(0.55, n - 1) });
    return taps;
  }

  function makeRoomIR(ctx, spec) {
    const sr = ctx.sampleRate;
    const sizeScale = 0.5 + (spec.size == null ? 0.5 : spec.size); // 0.5..1.5 spatial scale
    const pre = Math.max(0, Math.floor(((spec.preDelay || 0) / 1000) * sr));
    const tail = Math.max(1, Math.floor((spec.decay || 0.001) * sr));
    const taps = roomEchoTaps(spec);
    const echoSpan = taps.length ? Math.ceil((taps[taps.length - 1].t + 0.02) * sr) : 0;
    const len = pre + Math.max(tail, echoSpan);
    const ir = ctx.createBuffer(2, len, sr);
    const damp = Math.min(spec.damp || 20000, sr / 2);
    const lpCoef = Math.exp(-2 * Math.PI * damp / sr);          // 1-pole LP retention
    const width = spec.width == null ? 1 : spec.width;
    const stereo = Math.max(0, Math.min(1, width / 1.5));        // 0 = mono .. 1 = decorrelated
    const L = ir.getChannelData(0), R = ir.getChannelData(1);
    let lpM = 0, lpL = 0, lpR = 0;
    for (let i = 0; i < tail; i++) {
      const env = Math.pow(1 - i / tail, spec.shape || 2);
      const nM = (Math.random() * 2 - 1) * env;
      const nL = (Math.random() * 2 - 1) * env;
      const nR = (Math.random() * 2 - 1) * env;
      lpM = lpCoef * lpM + (1 - lpCoef) * nM;
      lpL = lpCoef * lpL + (1 - lpCoef) * nL;
      lpR = lpCoef * lpR + (1 - lpCoef) * nR;
      L[pre + i] = (1 - stereo) * lpM + stereo * lpL;
      R[pre + i] = (1 - stereo) * lpM + stereo * lpR;
    }
    // early reflections (discrete taps) — give the space its initial signature.
    // Tap times scale with room size; erGain scales their prominence (lower for
    // distant/diffuse spaces so the tail reads as "distance").
    const er = spec.erGain == null ? 1 : spec.erGain;
    const earlies = [[0.007, 0.8], [0.013, -0.6], [0.019, 0.5], [0.029, -0.4], [0.041, 0.3]];
    for (const [t, g] of earlies) {
      const idx = pre + Math.floor(t * sizeScale * sr);
      if (idx < len) { L[idx] += g * er; R[idx] += g * er * (0.85 + 0.3 * stereo); }
    }
    // discrete slap echo(es) — distinct repeats independent of the diffuse tail
    for (const tap of taps) {
      const idx = pre + Math.floor(tap.t * sr);
      if (idx < len) { L[idx] += tap.g; R[idx] += tap.g * (0.9 + 0.2 * stereo); }
    }
    return ir;
  }

  // ---------- DynamicsCompressorNode latency (v2.13.4) ----------
  // Chromium's compressor delays its output by a fixed look-ahead (measured 2026-12-03:
  // 264 samples @44.1k, 288 @48k = 6 ms) — even at ratio 1 / threshold 0 (bypass). In the
  // offline render only vocal-strip tracks carry one, so they landed 6 ms late against every
  // other track in Merge / Convert to Bounce / web Export. Measured, not assumed: an impulse
  // through a fresh node, once per sample rate.
  const _compLatencyCache = new Map();
  async function compressorLatencySamples(sr) {
    if (_compLatencyCache.has(sr)) return _compLatencyCache.get(sr);
    let lat = 0;
    try {
      const n = Math.max(2048, Math.ceil(sr * 0.05));
      const off = new OfflineAudioContext(1, n, sr);
      const b = off.createBuffer(1, n, sr); b.getChannelData(0)[0] = 1;
      const s = off.createBufferSource(); s.buffer = b;
      const c = off.createDynamicsCompressor(); c.threshold.value = 0; c.ratio.value = 1;
      s.connect(c); c.connect(off.destination); s.start(0);
      const o = (await off.startRendering()).getChannelData(0);
      let peak = 0;
      for (let i = 0; i < o.length; i++) if (Math.abs(o[i]) > Math.abs(o[peak])) peak = i;
      // The node scales an impulse even at ratio 1 (1.0 came out as 0.198), so judge the
      // SHAPE, not the size: one clean delayed spike, everything else ≥ 20 dB below it.
      const pv = Math.abs(o[peak]);
      let rest = 0;
      for (let i = 0; i < o.length; i++) if (i !== peak) rest = Math.max(rest, Math.abs(o[i]));
      lat = pv > 1e-6 && rest < pv * 0.1 ? peak : 0;   // not a clean spike -> don't guess
    } catch (e) { lat = 0; }
    _compLatencyCache.set(sr, lat);
    return lat;
  }

  // ---------- peaks for waveform drawing -----------------------
  function computePeaks(buffer, buckets) {
    const ch = buffer.getChannelData(0);
    const block = Math.floor(ch.length / buckets);
    const peaks = new Float32Array(buckets * 2);
    for (let b = 0; b < buckets; b++) {
      let min = 1, max = -1;
      const s = b * block, e = Math.min(s + block, ch.length);
      for (let i = s; i < e; i++) {
        const v = ch[i];
        if (v < min) min = v;
        if (v > max) max = v;
      }
      peaks[b * 2] = min;
      peaks[b * 2 + 1] = max;
    }
    return peaks;
  }

  // Largest absolute sample peak from a computePeaks() array (interleaved min,max).
  // Used to flag track saturation (peak * volume > 1.0) for the waveform red overlay
  // and the Advanced Pan gain slider glow.
  function maxAbsPeak(peaksArr) {
    if (!peaksArr || !peaksArr.length) return 0;
    let m = 0;
    for (let i = 0; i < peaksArr.length; i++) {
      const a = Math.abs(peaksArr[i]);
      if (a > m) m = a;
    }
    return m;
  }

  // ---------- sample-rate handling (v2.13.0) ------------------
  // 원칙: **원본 트랙은 파일의 레이트 그대로** 메모리에 둔다(디코드 때 장치 레이트로 바꾸지 않는다).
  //   재생은 네이티브(JUCE TrackAudioSource)·웹(AudioBufferSourceNode) 모두 실시간으로 장치에 맞추고,
  //   Export 는 네이티브가 원본 파일에서 한 번만 변환한다. Merge 는 소스 중 가장 높은 레이트로 렌더.
  //   클립을 굽거나 이어붙여 만드는 버퍼는 레이트가 섞이면 장치 레이트로 맞춘다(사용자 결정 2026-12-03).

  // 파일 헤더에서 샘플레이트를 읽는다. 모르는 포맷(m4a/aac 등)·손상 → null(호출부가 장치 레이트로 디코드).
  function sniffSampleRate(arrayBuffer) {
    try {
      const b = new Uint8Array(arrayBuffer);
      const n = b.length;
      const ascii = (o, len) => { let s = ""; for (let i = 0; i < len && o + i < n; i++) s += String.fromCharCode(b[o + i]); return s; };
      const u32le = (o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
      const u32be = (o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
      const sane = (r) => (Number.isFinite(r) && r >= 3000 && r <= 768000 ? Math.round(r) : null);
      // WAV / RF64 / W64-less: chunks after "WAVE"
      if ((ascii(0, 4) === "RIFF" || ascii(0, 4) === "RF64") && ascii(8, 4) === "WAVE") {
        let o = 12;
        while (o + 8 <= n) {
          const id = ascii(o, 4), sz = u32le(o + 4);
          if (id === "fmt ") return sane(u32le(o + 12));
          o += 8 + sz + (sz & 1);
        }
        return null;
      }
      // AIFF / AIFC: COMM chunk, rate = 80-bit IEEE extended (big-endian)
      if (ascii(0, 4) === "FORM" && (ascii(8, 4) === "AIFF" || ascii(8, 4) === "AIFC")) {
        let o = 12;
        while (o + 8 <= n) {
          const id = ascii(o, 4), sz = u32be(o + 4);
          if (id === "COMM") {
            const e = o + 16;                       // channels(2) frames(4) bits(2) → rate
            const exp = ((b[e] & 0x7f) << 8) | b[e + 1];
            const hi = u32be(e + 2), lo = u32be(e + 6);
            return sane((hi * 2 ** 32 + lo) * 2 ** (exp - 16383 - 63));
          }
          o += 8 + sz + (sz & 1);
        }
        return null;
      }
      // FLAC: STREAMINFO is always the first metadata block; 20-bit rate at byte 18
      if (ascii(0, 4) === "fLaC") return sane((b[18] << 12) | (b[19] << 4) | (b[20] >> 4));
      // Ogg: Vorbis identification header, or Opus (always decodes at 48 kHz)
      if (ascii(0, 4) === "OggS") {
        for (let o = 0; o + 16 < Math.min(n, 4096); o++) {
          if (b[o] === 1 && ascii(o + 1, 6) === "vorbis") return sane(u32le(o + 12));
          if (b[o] === 0x4f && ascii(o, 8) === "OpusHead") return 48000;
        }
        return null;
      }
      // MP4 / M4A: the audio track's mdhd timescale is its sample rate (the mp4a entry's
      // 16.16 field overflows past 65535 Hz, so not that). moov may sit at the end — scan all.
      if (ascii(4, 4) === "ftyp") {
        for (let p = 8; p + 32 < n; p++) {
          if (b[p] === 0x6d && ascii(p, 4) === "mdhd") {
            const ver = b[p + 4];
            const r = sane(u32be(p + (ver === 1 ? 24 : 16)));
            // a video track's mdhd comes first in some files — keep looking for a plausible rate
            if (r && [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000, 176400, 192000].includes(r)) return r;
          }
        }
        return null;
      }
      // MP3: skip ID3v2, find the first plausible frame header (confirmed by the next one)
      let o = 0;
      if (ascii(0, 3) === "ID3" && n > 10) {
        o = 10 + (((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f)) + ((b[5] & 0x10) ? 10 : 0);
      }
      const BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];   // MPEG1 L3
      const BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];      // MPEG2/2.5 L3
      const frameAt = (p) => {
        if (p + 4 > n || b[p] !== 0xff || (b[p + 1] & 0xe0) !== 0xe0) return null;
        const ver = (b[p + 1] >> 3) & 3, layer = (b[p + 1] >> 1) & 3;
        const bri = (b[p + 2] >> 4) & 15, sri = (b[p + 2] >> 2) & 3, pad = (b[p + 2] >> 1) & 1;
        if (ver === 1 || layer !== 1 || bri === 0 || bri === 15 || sri === 3) return null;   // Layer III only
        const base = [44100, 48000, 32000][sri];
        const rate = ver === 3 ? base : ver === 2 ? base / 2 : base / 4;
        const kbps = (ver === 3 ? BR1 : BR2)[bri];
        const len = Math.floor((ver === 3 ? 144000 : 72000) * kbps / rate) + pad;
        return { rate, len };
      };
      for (const end = Math.min(n - 4, o + 65536); o < end; o++) {
        const f = frameAt(o);
        if (f && f.len > 4) { const g = frameAt(o + f.len); if (g && g.rate === f.rate) return sane(f.rate); }
      }
      return null;
    } catch (e) { return null; }
  }

  // AudioBuffer → 다른 레이트의 AudioBuffer (동기). Kaiser 창 sinc 보간(영교차 16개, β 8.6) —
  // 브라우저 AudioBufferSourceNode 의 선형 보간보다 훨씬 깨끗하다. 같은 레이트면 그대로 돌려준다.
  //   cache=true 는 같은 raw 를 같은 레이트로 다시 요청할 때(굽기는 편집마다 다시 돈다) 재사용.
  const _rateCache = new WeakMap();
  function conformRate(buffer, targetRate, cache) {
    if (!buffer || !targetRate || buffer.sampleRate === targetRate) return buffer;
    if (cache) {
      const m = _rateCache.get(buffer);
      if (m && m.has(targetRate)) return m.get(targetRate);
    }
    const inRate = buffer.sampleRate, ratio = targetRate / inRate;
    const inLen = buffer.length, outLen = Math.max(1, Math.round(inLen * ratio));
    const chN = buffer.numberOfChannels;
    const fc = Math.min(1, ratio) * 0.97;            // cutoff, relative to the INPUT Nyquist
    const ZC = 16, W = ZC / fc;                       // half-width in input samples
    const RES = 256, tLen = Math.ceil(W * RES) + 2;
    const i0 = (x) => { let s = 1, t = 1; for (let k = 1; k < 30; k++) { t *= (x / (2 * k)) * (x / (2 * k)); s += t; } return s; };
    const beta = 8.6, ib = i0(beta);
    const table = new Float32Array(tLen);
    for (let i = 0; i < tLen; i++) {
      const d = i / RES;
      if (d >= W) { table[i] = 0; continue; }
      const x = Math.PI * fc * d;
      const sinc = d === 0 ? 1 : Math.sin(x) / x;
      const r = d / W;
      table[i] = fc * sinc * i0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / ib;
    }
    const out = (ctx || new OfflineAudioContext(1, 1, targetRate)).createBuffer(chN, outLen, targetRate);
    const ins = [], outs = [];
    for (let c = 0; c < chN; c++) { ins.push(buffer.getChannelData(c)); outs.push(out.getChannelData(c)); }
    const span = Math.ceil(W);
    const wts = new Float32Array(2 * span + 2);
    for (let j = 0; j < outLen; j++) {
      const t = j / ratio, base = Math.floor(t);
      const k0 = Math.max(0, base - span + 1), k1 = Math.min(inLen - 1, base + span);
      for (let k = k0; k <= k1; k++) {
        const p = Math.abs(t - k) * RES, ip = p | 0;
        wts[k - k0] = ip + 1 < tLen ? table[ip] + (table[ip + 1] - table[ip]) * (p - ip) : 0;
      }
      for (let c = 0; c < chN; c++) {
        const x = ins[c]; let s = 0;
        for (let k = k0; k <= k1; k++) s += x[k] * wts[k - k0];
        outs[c][j] = s;
      }
    }
    if (cache) {
      let m = _rateCache.get(buffer);
      if (!m) { m = new Map(); _rateCache.set(buffer, m); }
      m.set(targetRate, out);
    }
    return out;
  }

  // 무압축 WAV / AIFF 를 직접 읽어 AudioBuffer 로 (v2.13.1). 지원 밖(ADPCM · µ-law 등) → null →
  // 호출부가 Chromium decodeAudioData 로 넘긴다.
  //   왜 직접 읽나: ① Chromium 은 AIFF 를 아예 디코드하지 못한다("Unable to decode audio data").
  //   ② Chromium 은 정수 PCM 을 비대칭으로 바꾼다 — 양수 ÷(2^(n-1)−1), 음수 ÷2^(n-1)(16-bit 실측:
  //      16384 → 0.5000153). 네이티브 엔진(JUCE AudioData)·ffmpeg 는 대칭 ÷2^(n-1) 이라, 같은 파일이
  //      웹(Merge · 편집 결과)과 네이티브(재생 · Export)에서 1~2 LSB 달랐다(T-2.13.0-1 널 −104 dBFS).
  //   ③ 파일 레이트 그대로(리샘플 없음).
  function decodePcmFile(arrayBuffer) {
    try {
      const b = new Uint8Array(arrayBuffer), n = b.length, dv = new DataView(arrayBuffer);
      const ascii = (o, len) => { let s = ""; for (let i = 0; i < len && o + i < n; i++) s += String.fromCharCode(b[o + i]); return s; };
      let fmt = null, dataOff = -1, dataLen = 0;
      const isWav = (ascii(0, 4) === "RIFF" || ascii(0, 4) === "RF64") && ascii(8, 4) === "WAVE";
      const isAiff = ascii(0, 4) === "FORM" && (ascii(8, 4) === "AIFF" || ascii(8, 4) === "AIFC");
      if (!isWav && !isAiff) return null;
      let o = 12;
      while (o + 8 <= n) {
        const id = ascii(o, 4);
        let sz = isWav ? dv.getUint32(o + 4, true) : dv.getUint32(o + 4, false);
        const body = o + 8;
        if (isWav && id === "fmt ") {
          let tag = dv.getUint16(body, true);
          if (tag === 0xfffe && sz >= 40) tag = dv.getUint16(body + 24, true);   // EXTENSIBLE → sub-format
          fmt = { tag, ch: dv.getUint16(body + 2, true), rate: dv.getUint32(body + 4, true),
                  bits: dv.getUint16(body + 14, true), little: true };
        } else if (isAiff && id === "COMM") {
          const ch = dv.getUint16(body, false), bits = dv.getUint16(body + 6, false);
          const e = body + 8, exp = ((b[e] & 0x7f) << 8) | b[e + 1];
          const rate = (dv.getUint32(e + 2, false) * 2 ** 32 + dv.getUint32(e + 6, false)) * 2 ** (exp - 16383 - 63);
          const comp = ascii(8, 4) === "AIFC" && sz >= 22 ? ascii(body + 18, 4) : "NONE";
          // NONE/twos = big-endian int, sowt = little-endian int, fl32/fl64 = float (BE)
          const map = { NONE: [1, false], twos: [1, false], sowt: [1, true], fl32: [3, false], FL32: [3, false], fl64: [3, false], FL64: [3, false] };
          if (!map[comp]) return null;
          fmt = { tag: map[comp][0], ch, rate: Math.round(rate), bits, little: map[comp][1] };
        } else if ((isWav && id === "data") || (isAiff && id === "SSND")) {
          const skip = isAiff ? 8 + dv.getUint32(body, false) : 0;            // SSND: offset + blockSize
          dataOff = body + skip;
          // 0 / 0xFFFFFFFF (streamed · RF64) or a size past EOF → whatever the file actually holds
          dataLen = (sz === 0 || sz === 0xffffffff || body + sz > n) ? n - dataOff : sz - skip;
          if (fmt) break;
          if (sz === 0 || sz === 0xffffffff) break;
        }
        if (sz === 0xffffffff) break;
        o = body + sz + (sz & 1);
      }
      if (!fmt || dataOff < 0 || !fmt.ch || fmt.ch > 32) return null;
      const { tag, ch, rate, bits, little } = fmt;
      if (!(rate >= 3000 && rate <= 768000)) return null;
      const intOk = tag === 1 && (bits === 8 || bits === 16 || bits === 24 || bits === 32);
      const fltOk = tag === 3 && (bits === 32 || bits === 64);
      if (!intOk && !fltOk) return null;
      const bps = bits / 8, frame = bps * ch, frames = Math.floor(Math.max(0, dataLen) / frame);
      if (frames < 1) return null;
      const out = (ctx || new OfflineAudioContext(1, 1, rate)).createBuffer(ch, frames, rate);
      const chans = []; for (let c = 0; c < ch; c++) chans.push(out.getChannelData(c));
      let p = dataOff;
      if (fltOk) {
        for (let i = 0; i < frames; i++) for (let c = 0; c < ch; c++, p += bps)
          chans[c][i] = bits === 32 ? dv.getFloat32(p, little) : dv.getFloat64(p, little);
      } else if (bits === 8) {
        // WAV 8-bit is unsigned (128 = 0); AIFF 8-bit is signed
        for (let i = 0; i < frames; i++) for (let c = 0; c < ch; c++, p++)
          chans[c][i] = (isWav ? b[p] - 128 : (b[p] << 24 >> 24)) / 128;
      } else if (bits === 16) {
        for (let i = 0; i < frames; i++) for (let c = 0; c < ch; c++, p += 2) chans[c][i] = dv.getInt16(p, little) / 32768;
      } else if (bits === 24) {
        for (let i = 0; i < frames; i++) for (let c = 0; c < ch; c++, p += 3) {
          const v = little ? (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16)) : (b[p + 2] | (b[p + 1] << 8) | (b[p] << 16));
          chans[c][i] = ((v << 8) >> 8) / 8388608;
        }
      } else {
        for (let i = 0; i < frames; i++) for (let c = 0; c < ch; c++, p += 4) chans[c][i] = dv.getInt32(p, little) / 2147483648;
      }
      return out;
    } catch (e) { return null; }
  }

  // Pre-compute 3 resolution levels: coarse(512), medium(2048), fine(duration-based).
  // choosePeaks() in ui-tracks.jsx selects the level that best matches the current zoom.
  function computePeakLevels(buffer) {
    const fineN = Math.max(1600, Math.floor(buffer.duration * 200));
    return {
      coarse: computePeaks(buffer, 512),
      medium: computePeaks(buffer, 2048),
      fine:   computePeaks(buffer, fineN),
    };
  }

  // ============================================================
  //  ENGINE
  // ============================================================
  const TRACK_DEFS = [
    { name: "Piano", type: "keys", color: "#9bbf7a", synth: synthPiano },
    { name: "Guitar", type: "guitar", color: "#d98a55", synth: synthGuitar },
    { name: "Bass", type: "bass", color: "#7fb0c9", synth: synthBass },
    { name: "Drums", type: "drums", color: "#e8b04b", synth: synthDrums },
    { name: "Synth", type: "lead", color: "#c98fb0", synth: synthLead },
  ];

  let ctx = null;
  let convolver = null;
  let masterBus, eqNodes = [], masterFade, masterVol, masterMix, masterAnalyser, mRevSend, mEchoSend, mDelay, mFb, mConv;
  let masterOutputGain; // last stage before ctx.destination — muted while the native engine is the active output
  let ambSend, ambConv; // dedicated Ambience (room type) bus
  let mSatDry, mSatWet, mSatShaper, mSatOut;
  let mWidSplit, mWidMerge, mWidLL, mWidRL, mWidLR, mWidRR, mWidOut;
  let mExcHPF, mExcShaper, mExcWet, mExcOut;
  let masterMeterSplit, masterAnalyserL, masterAnalyserR;
  const EQ_FREQS = [60, 150, 320, 640, 1200, 2400, 4800, 9000, 15000]; // 3 low / 3 mid / 3 high
  // recommended 9-band EQ presets (dB per band, range -12..+12), aligned to EQ_FREQS
  const EQ_PRESETS = {
    Flat:    [0, 0, 0, 0, 0, 0, 0, 0, 0],
    Pop:     [3, 1.5, 0, -1, -1.5, -1, 0.5, 2.5, 3.5],
    Classic: [3, 2, 1, 0, 0, -1, -0.5, 2, 3],
    HipHop:  [6, 4, 2, 0.5, -0.5, 0, 0.5, 1.5, 2.5],
  };
  // Ambience (Sound Environment / room type) presets — drive the dedicated
  // ambience convolver bus. decay(s) · shape(decay curve) · preDelay(ms) ·
  // wet(send gain 0..1) · damp(HF absorption LP Hz) · width(stereo spread) ·
  // echo(discrete slap level 0..1) · size(room size 0..1; scales ER/echo spacing).
  // `none` = dry (default; existing projects unaffected).
  const ROOM_PRESETS = {
    none:    { decay: 0.001, shape: 1,   preDelay: 0,  wet: 0,    damp: 20000, width: 1.0, echo: 0,    size: 0.30 },
    studio:  { decay: 0.35,  shape: 1.6, preDelay: 5,  wet: 0.12, damp: 9000,  width: 0.8, echo: 0.05, size: 0.18 },
    home:    { decay: 0.7,   shape: 2.2, preDelay: 8,  wet: 0.20, damp: 5500,  width: 0.9, echo: 0.07, size: 0.32 },
    concert: { decay: 3.0,   shape: 2.8, preDelay: 40, wet: 0.38, damp: 7000,  width: 1.4, echo: 0.10, size: 0.85 },
    // Far field — distant source: almost no reverb tail, just a light slap echo.
    far:     { decay: 0.35,  shape: 3.0, preDelay: 60, wet: 0.32, damp: 3500,  width: 1.2, echo: 0.14, size: 0.70, erGain: 0.30 },
    tunnel:  { decay: 2.6,   shape: 1.4, preDelay: 30, wet: 0.45, damp: 4000,  width: 0.7, echo: 0.24, size: 0.60 },
  };
  const Engine = {
    // v2.13.0 — 하네스용 노출(tools/sample-rate-harness.html). 앱 코드는 쓰지 않는다.
    _srSniff: sniffSampleRate,
    _srConform: conformRate,
    ctx: null,
    duration: DURATION,
    EQ_FREQS,
    EQ_PRESETS,
    ROOM_PRESETS,
    tracks: [],
    loopEnabled: true,
    loopRange: null,
    repeatPlayEnabled: false,
    tempo: { projectBpm: null, playbackBpm: null, variBpm: false, key: null, keyShift: 0, variKey: false, detectedKey: null },
    master: { volume: 0.9, bands: [0, 0, 0, 0, 0, 0, 0, 0, 0], eqPreset: null, reverb: 0, echo: 0, reverbStored: 0.4, echoStored: 0.35, widener: 0.0, saturation: 0.0, exciter: 0.0, fadeIn: 0.0, fadeOut: 0.0, room: 'none', roomParams: { ...ROOM_PRESETS.none } },
    isPlaying: false,
    _startTime: 0,
    _offset: 0,
    _sources: [],
    _tickCbs: [],
    _autoSchedTimer: null,
    _decodedCache: new Map(),
    _decodedCacheOrder: [],
    _decodedCacheLimit: 8,
    _renderCacheKey: null,
    _renderCacheBuffer: null,
    _stretchPreviewPreparing: false,
    _stretchPreviewDoneSeq: 0,
    _tempoRestartTimer: null,
    _playToken: 0,
    _outputMuted: false, // true while the native engine is the active output (web stays silent)
    _clipCounter: 0,
    // Clip ids must be unique: a duplicate makes two clips select together (the UI matches
    // by id) and DELETE together (deleteClip filters by id), which is how a clip lost its
    // waveform and left an empty rectangle behind.
    // The counter alone can't guarantee that — clips restored from a project file or an
    // undo snapshot keep their original 'cN' names while the counter restarts at 0, so the
    // next split/paste/duplicate re-issues an id that is still live. Skipping ids already
    // in use is self-healing: it can't be defeated by a load path that forgets to seed the
    // counter (_sourceId has no such problem — it is random).
    _clipIdInUse(id) {
      return (this.tracks || []).some(t => (t.clips || []).some(c => c && c.id === id));
    },
    _cid() {
      let id;
      do { id = 'c' + (++this._clipCounter); } while (this._clipIdInUse(id));
      return id;
    },
    _sourceId() { return "src_" + Math.random().toString(36).slice(2, 10); },
    _takeId() { return "take_" + Math.random().toString(36).slice(2, 10); },
    // "Take A", "Take B", … "Take Z", "Take AA" — spreadsheet-column labelling so a long
    // loop session keeps readable names. index is 0-based.
    _takeLabel(index) {
      let n = Math.max(0, index | 0), s = "";
      do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0);
      return "Take " + s;
    },
    // The active take is the one lane whose clips bake / play / export. A track with no
    // takes (file/bounce, or a legacy Audio In from before Stage 3) has none, and then
    // EVERY clip is live — so non-audioIn tracks and old projects are unaffected.
    _activeTakeId(track) {
      if (track && track.activeTakeId && (track.takes || []).some(t => t.id === track.activeTakeId)) {
        return track.activeTakeId;
      }
      return null;
    },
    // A clip is "live" when it belongs to the take its REGION currently selects, OR carries
    // no takeId at all (file/bounce clips, consolidations, anything predating takes) — those
    // are shared across lanes and must always render. Only a clip tagged with a take that its
    // own region did not select is hidden from bake/overlap/playback.
    //
    // v1.46.0 — "selected" is per Take Group (per clip/region), not per track. The old rule
    // was a single track-wide activeTakeId, so choosing take C of the 2nd clip silenced the
    // 1st and 3rd clips' takes entirely (수정요청 3). With one group the two rules agree, so
    // single-region tracks and every old project behave exactly as before.
    _isActiveClip(track, clip) {
      if (!clip.takeId) return true;
      const sel = this._selectedTakeIdSet(track);
      if (!sel) return true;                 // no takes / no take clips → nothing to hide
      return sel.has(clip.takeId);
    },
    _activeClips(track) {
      return (track.clips || []).filter(c => this._isActiveClip(track, c));
    },
    // Timeline span the Takes occupy (loop/punch Takes all share [loopStart,loopEnd]).
    // Used to seed a comp and to clamp swipes. null when the track has no Take clips.
    _takeRegion(track) {
      let lo = Infinity, hi = -Infinity;
      for (const c of (track.clips || [])) {
        if (!c.takeId) continue;
        const s = c.start || 0, e = s + (c.duration || 0);
        if (s < lo) lo = s;
        if (e > hi) hi = e;
      }
      return hi > lo ? { start: lo, end: hi } : null;
    },

    // ---- Take Groups (v1.46.0) --------------------------------------------
    // A Take Group is "one clip's set of alternatives": the takes whose timeline spans
    // overlap each other. Re-recording a region (punch / loop-punch) adds takes to that
    // region's group, so a track with three recorded spots has three independent groups
    // and each one picks its own take. Groups are DERIVED from the clips — nothing extra
    // is stored or serialized, so old projects group themselves correctly on load.
    // Returns groups in timeline order; each group's takes stay in recording order.
    // `clips` overrides track.clips — used by _shiftInactiveTakeClips to group by the
    // positions the clips had BEFORE the move it is compensating for.
    _takeGroups(track, clips) {
      const takes = (track && track.takes) || [];
      if (!takes.length) return [];
      const spans = new Map();               // takeId → { start, end } across its clips
      for (const c of (clips || track.clips || [])) {
        if (!c.takeId) continue;
        const s = c.start || 0, e = s + (c.duration || 0);
        const cur = spans.get(c.takeId);
        if (!cur) spans.set(c.takeId, { start: s, end: e });
        else { cur.start = Math.min(cur.start, s); cur.end = Math.max(cur.end, e); }
      }
      const rank = new Map(takes.map((t, i) => [t.id, i]));   // recording order
      const ordered = takes
        .filter(t => spans.has(t.id))
        .map(t => ({ take: t, ...spans.get(t.id) }))
        .sort((a, b) => (a.start - b.start) || (a.end - b.end));
      const groups = [];
      for (const item of ordered) {
        const g = groups[groups.length - 1];
        // Overlapping spans are alternatives for the same spot; a span that starts after the
        // running group ends is a different spot and opens a new group.
        if (g && item.start < g.end - 1e-3) {
          g.start = Math.min(g.start, item.start);
          g.end = Math.max(g.end, item.end);
          g.takes.push(item.take);
        } else {
          groups.push({ start: item.start, end: item.end, takes: [item.take] });
        }
      }
      groups.forEach((g, i) => {
        g.index = i;
        g.takes.sort((a, b) => rank.get(a.id) - rank.get(b.id));
      });
      return groups;
    },
    // Which take a group currently plays: the take covering most of the group's region in
    // the comp (a swipe comp can split a group), else the track's last-touched take if it
    // belongs here, else the group's newest take.
    _groupSelection(track, group) {
      const comp = Array.isArray(track.comp) ? track.comp : null;
      if (comp && comp.length) {
        const acc = new Map();
        for (const s of comp) {
          if (!s || !s.takeId || !group.takes.some(t => t.id === s.takeId)) continue;
          const a = Math.max(s.start, group.start), b = Math.min(s.end, group.end);
          if (b - a <= 1e-4) continue;
          acc.set(s.takeId, (acc.get(s.takeId) || 0) + (b - a));
        }
        let best = null, bestLen = 0;
        acc.forEach((len, id) => { if (len > bestLen) { best = id; bestLen = len; } });
        if (best) return best;
      }
      const act = track.activeTakeId;
      if (act && group.takes.some(t => t.id === act)) return act;
      // No explicit choice for this group: fall back the way a recording itself would — the
      // last COMPLETE pass, not a short trailing fragment. `activeTakeId` can only point at
      // one group, so every other group lands here; picking the newest take blindly made a
      // partial take take over as soon as the user punched somewhere else (T-1.46.0-3).
      for (let i = group.takes.length - 1; i >= 0; i--) {
        if (!group.takes[i].partial) return group.takes[i].id;
      }
      return group.takes[group.takes.length - 1].id;
    },
    // The take ids that are on top right now — one per group. null when the track has no
    // takes at all, which callers read as "nothing to hide".
    _selectedTakeIdSet(track) {
      const groups = this._takeGroups(track);
      if (!groups.length) return null;
      return new Set(groups.map(g => this._groupSelection(track, g)));
    },
    // UI-facing (main lane draws exactly the lanes marked active in getTakeLanes).
    getSelectedTakeIds(trackId) {
      const t = this.tracks.find(x => x.id === trackId);
      return t ? this._selectedTakeIdSet(t) : null;
    },
    // Recording a new take somewhere else must not disturb what the OTHER clips are playing.
    // A group's choice can live purely in `activeTakeId` (never explicitly picked, so nothing
    // is stored), and the new take is about to claim that field — so freeze every group's
    // current selection into the comp, then let the new take win in its own group. Called by
    // the punch paths with the comp captured BEFORE they touched the track (v1.46.1).
    _applyPinnedSelections(track, pinned, newTakeId) {
      const groups = this._takeGroups(track);
      if (groups.length < 2) return;          // one group: activeTakeId already says it all
      const live = new Set((track.takes || []).map(t => t.id));
      const newGroup = newTakeId ? groups.find(g => g.takes.some(t => t.id === newTakeId)) : null;
      const segs = (Array.isArray(pinned) ? pinned : [])
        // Drop takes that no longer exist, and anything covering the group the new take
        // joined — that region is decided by the take just recorded.
        .filter(s => live.has(s.takeId)
          && !(newGroup && s.start < newGroup.end - 1e-3 && s.end > newGroup.start + 1e-3))
        .map(s => ({ ...s }));
      if (newGroup && newTakeId) segs.push({ start: newGroup.start, end: newGroup.end, takeId: newTakeId });
      segs.sort((a, b) => a.start - b.start);
      track.comp = segs.length ? segs : null;
    },
    // The comp actually used for rendering: the stored comp where it says something, plus a
    // full-region segment for every group it does not cover. Without this fill-in, a swipe on
    // ONE region left the other regions uncovered and they rendered silence.
    _effectiveComp(track) {
      const groups = this._takeGroups(track);
      if (!groups.length) return null;
      const stored = Array.isArray(track.comp) ? track.comp : null;
      const out = [];
      for (const g of groups) {
        const sel = this._groupSelection(track, g);
        const inside = (stored || [])
          .filter(s => s && s.takeId && g.takes.some(t => t.id === s.takeId))
          .map(s => ({ start: Math.max(s.start, g.start), end: Math.min(s.end, g.end), takeId: s.takeId }))
          .filter(s => s.end - s.start > 1e-4)
          .sort((a, b) => a.start - b.start);
        let cursor = g.start;
        for (const s of inside) {
          if (s.start > cursor + 1e-4) out.push({ start: cursor, end: s.start, takeId: sel });
          out.push(s);
          cursor = Math.max(cursor, s.end);
        }
        if (cursor < g.end - 1e-4) out.push({ start: cursor, end: g.end, takeId: sel });
      }
      out.sort((a, b) => a.start - b.start);
      return out.length ? out : null;
    },
    // Comp Lane (Phase 7). `track.comp` is a sorted, gap-free, non-overlapping list of
    // { start, end, takeId } segments tiling the take region: each region plays the audio
    // of its assigned Take, SLICED to the segment. This is the one comp-aware clip source —
    // bake, the volume curve, and Flatten all read it, so a comp renders/plays/exports/
    // commits identically. Without a comp it degrades to _activeClips (single active lane).
    // The seams between differing takes are picked up by _planClipEdges as normal butt
    // joints and get the equal-power crossfade (v1.38.0) for free.
    _renderClips(track) {
      // v1.46.0: the EFFECTIVE comp — the stored comp plus a segment for every Take Group it
      // does not mention — so each clip/region contributes its own selected take.
      const comp = track && this._effectiveComp(track);
      if (!Array.isArray(comp) || !comp.length) return this._activeClips(track);
      // Base clips (takeId=null: file audio, consolidations, pre-take clips) always render —
      // a comp only chooses among TAKE audio, never hides the shared base.
      const out = (track.clips || []).filter(c => !c.takeId);
      for (const seg of comp) {
        if (!seg || !seg.takeId || !((seg.end - seg.start) > 1e-4)) continue;
        for (const c of (track.clips || [])) {
          if (c.takeId !== seg.takeId) continue;
          const cStart = c.start || 0, cEnd = cStart + (c.duration || 0);
          const a = Math.max(seg.start, cStart), b = Math.min(seg.end, cEnd);
          if (b - a <= 1e-4) continue;
          const off = (c.sourceOffset != null ? c.sourceOffset : (c.offset || 0)) + (a - cStart);
          out.push({ ...c, id: (c.id || "clip") + "__c" + Math.round(a * 1000),
            start: a, end: b, offset: off, sourceOffset: off, duration: b - a });
        }
      }
      return out.sort((x, y) => (x.start || 0) - (y.start || 0));
    },
    _trackKindFor({ kind = null, isDemo = false } = {}) {
      if (kind === "audioIn" || kind === "bounce" || kind === "file") return kind;
      return isDemo ? "file" : "file";
    },
    _sourceFromTrack(track, overrides = {}) {
      const buffer = overrides.buffer || track.buffer || null;
      return {
        id: overrides.id || (track.sources && track.sources[0] && track.sources[0].id) || this._sourceId(),
        filePath: overrides.filePath !== undefined ? overrides.filePath : (track.filePath || null),
        fileName: overrides.fileName !== undefined ? overrides.fileName : (track.fileName || track.name || null),
        duration: overrides.duration !== undefined ? overrides.duration : (buffer ? buffer.duration : (track.duration || 0)),
        sampleRate: overrides.sampleRate !== undefined ? overrides.sampleRate : (buffer ? buffer.sampleRate : null),
        channels: overrides.channels !== undefined ? overrides.channels : (buffer ? buffer.numberOfChannels : null),
        needsAudio: overrides.needsAudio !== undefined ? !!overrides.needsAudio : !!track.needsAudio,
      };
    },
    _normalizeClip(clip, sourceId, sourceDuration = 0) {
      const start = Number.isFinite(clip && clip.start) ? clip.start : 0;
      const sourceOffset = Number.isFinite(clip && clip.sourceOffset)
        ? clip.sourceOffset
        : (Number.isFinite(clip && clip.offset) ? clip.offset : 0);
      const duration = Number.isFinite(clip && clip.duration)
        ? clip.duration
        : Math.max(0, (Number.isFinite(clip && clip.end) ? clip.end : (start + (sourceDuration || 0))) - start);
      const end = Number.isFinite(clip && clip.end) ? clip.end : start + duration;
      return {
        id: (clip && clip.id) || this._cid(),
        sourceId,
        start,
        end,
        offset: sourceOffset,
        sourceOffset,
        duration: Math.max(0, duration || (end - start) || 0),
        gain: Number.isFinite(clip && clip.gain) ? clip.gain : 1.0,
        muted: !!(clip && clip.muted),
        takeId: (clip && clip.takeId) || null,
        // Phase 6 Stage 5 — the timeline position where this take was ORIGINALLY placed at
        // record time (offset-compensated). Kept as a fixed anchor so the UI can show how far
        // the user has since nudged the clip (recordedStart - start), turning a manual
        // alignment into an empirical input-latency reading. null on non-recording/derived
        // clips (import, duplicate, paste, or a split/trim that moved the start off origin).
        recordedStart: Number.isFinite(clip && clip.recordedStart) ? clip.recordedStart : null,
        // Phase 6 Stage 5-B (v1.34.2) — the Recording offset (ms) that was IN EFFECT when this
        // take was recorded. Fixed at record time and never rewritten, so "Recording Offset
        // Cal." can base its new value on the take's own record-time offset (recordedOffsetMs −
        // shift), not the current global offset — otherwise re-calibrating a take compounds the
        // offset (e.g. 110 + 90 = 200 instead of 10 + 90 = 100). null on derived clips.
        recordedOffsetMs: Number.isFinite(clip && clip.recordedOffsetMs) ? clip.recordedOffsetMs : null,
        params: clip && clip.params ? { ...clip.params } : null,
        automation: clip && clip.automation ? clip.automation.map(p => ({ ...p })) : null,
        // v2.0.0 Pitch Editor — note-level pitch editing state. THIS WHITELIST IS THE SAVE
        // FORMAT: a field not copied here is silently dropped on every load/normalize, so
        // `pitch` must be listed even though only the editor writes it.
        // { baseSourceId, printedSourceId, notes[], analysis } — 피치-에디터-설계.md §2.
        // baseSourceId is the ORIGINAL audio and never changes, so re-editing re-renders from
        // the original instead of stacking artefacts on a previous print.
        pitch: clip && clip.pitch ? {
          baseSourceId: clip.pitch.baseSourceId || null,
          printedSourceId: clip.pitch.printedSourceId || null,
          // v2.8.3 — **무엇을 프린트했는가**의 지문. 에디터가 만든 불투명한 문자열이고
          // 엔진은 그대로 보관만 한다 — 양쪽이 각자 만들면 키 순서 하나로 어긋나므로
          // 만드는 쪽을 하나로 두었다. 이것이 있어야 "화면과 소리가 같은가"를 물을 수
          // 있고, Apply 를 **다를 때만** 켤 수 있다(v2.8.2 는 프린트만 되어 있으면 늘 켰다).
          printedSig: clip.pitch.printedSig || null,
          notes: Array.isArray(clip.pitch.notes) ? clip.pitch.notes.map(n => ({ ...n })) : [],
          // Stage D (설계 §4-1). The USER's edits, anchored to a time span rather than to a
          // note id: note ids are only unique inside one segmentation run, and the
          // segmentation is rebuilt every time the clip is re-analysed (the curve is not
          // persisted, so reopening a project always re-analyses), whenever the NOTES
          // division changes, and again the day the segmenter itself is fixed.
          edits: Array.isArray(clip.pitch.edits) ? clip.pitch.edits.map(e => ({ ...e })) : [],
          // v2.7.3 — the clip-wide defaults the edits are departures FROM. Kept out of
          // edits[] on purpose: folding a global strength change into per-note entries would
          // write one edit per note (~300 on a 3-minute take, in every snapshot) and would
          // mark every note as "moved" on screen, which is the one signal v2.7.1 added.
          defaults: pitchDefaults(clip.pitch.defaults),
          // v2.7.5 — 설계 §4-2. Note BOUNDARIES the user owns (split / merge); the values in
          // those spans still come from edits[] above.
          layout: pitchLayout(clip.pitch.layout),
          analysis: clip.pitch.analysis ? { ...clip.pitch.analysis } : null,
        } : null,
      };
    },
    _normalizeTrackLayout(track) {
      if (!track) return track;
      track.kind = this._trackKindFor(track);
      track.lockedToZero = track.lockedToZero !== undefined ? !!track.lockedToZero : track.kind === "file";
      const primary = (track.sources && track.sources[0])
        ? { ...track.sources[0] }
        : this._sourceFromTrack(track);
      primary.filePath = primary.filePath || track.filePath || null;
      primary.fileName = primary.fileName || track.fileName || track.name || null;
      primary.duration = primary.duration || (track.buffer ? track.buffer.duration : 0);
      primary.sampleRate = primary.sampleRate || (track.buffer ? track.buffer.sampleRate : null);
      primary.channels = primary.channels || (track.buffer ? track.buffer.numberOfChannels : null);
      primary.needsAudio = !!track.needsAudio;
      track.sources = [primary, ...(track.sources || []).slice(1).map(s => ({ ...s }))];
      if (!track.clips || !track.clips.length) {
        track.clips = [this._normalizeClip({ start: 0, end: primary.duration || 0, offset: 0 }, primary.id, primary.duration || 0)];
      } else {
        track.clips = track.clips.map(c => this._normalizeClip(c, c.sourceId || primary.id, primary.duration || 0));
      }
      track.takes = Array.isArray(track.takes) ? track.takes.map(t => ({ ...t })) : [];
      if (track.activeTakeId === undefined) track.activeTakeId = null;
      // --- Take hygiene: deterministic, gap-free numbering ---
      // Undo/redo across track delete + re-add (the undo stack still holds the old track's
      // takes), or deleting a take's clip, could leave `takes` out of sync with the clips
      // actually present — orphan take entries no clip references, or a non-contiguous index
      // that makes a fresh 1st recording label itself "Take C". This runs on every serialize/
      // snapshot/import/undo-apply, so keep the take list == the takes the clips actually use,
      // in recording (append) order, and renumber labels A, B, C… with no gaps. The next
      // recording is then always the next letter and no phantom take can reappear.
      if (track.takes.length || (track.clips || []).some(c => c.takeId)) {
        const referenced = new Set((track.clips || []).map(c => c.takeId).filter(Boolean));
        const rebuilt = track.takes.filter(t => referenced.has(t.id));  // keep append order
        const liveIds = new Set(rebuilt.map(t => t.id));
        // A clip pointing at a take that no longer exists (dangling id — never a real entry,
        // or dropped above) would be hidden forever by _isActiveClip. Detach it (takeId=null)
        // so it stays visible as a shared clip instead of vanishing.
        for (const c of (track.clips || [])) { if (c.takeId && !liveIds.has(c.takeId)) c.takeId = null; }
        rebuilt.forEach((t, i) => { t.index = i; });
        track.takes = rebuilt;
        // "Original" takes (pre-punch audio parked by _parkDisplacedAsTakes, v1.40.0) keep a
        // name instead of a letter, and are skipped by the A/B/C counter so the recorded
        // passes still read Take A, B, C… — the live record badge predicts those letters.
        //
        // v1.46.0 — numbering is PER TAKE GROUP (per clip/region): every clip's own takes read
        // Take A, B, C… so "clip 2의 Take C"는 클립 2 안에서만 세면 된다. A track with a single
        // group numbers exactly as before. Groups are derived from the clips just rebuilt above.
        const groups = this._takeGroups(track);
        const numbered = new Set();
        for (const g of groups) {
          let passIdx = 0, origIdx = 0;
          for (const t of g.takes) {
            if (t.kind === "original") { t.name = origIdx === 0 ? "Original" : `Original ${origIdx + 1}`; origIdx++; }
            else t.name = this._takeLabel(passIdx++);
            numbered.add(t.id);
          }
        }
        // Defensive: a take with no clip span can't land in a group (shouldn't happen — the
        // rebuild above keeps only referenced takes) — leave its existing name rather than blank.
        rebuilt.forEach((t) => { if (!numbered.has(t.id) && !t.name) t.name = this._takeLabel(t.index || 0); });
      }
      // Drop a dangling activeTakeId (points at a take that no longer exists) so
      // _activeTakeId() falls back sensibly instead of hiding every clip.
      if (track.activeTakeId && !track.takes.some(t => t.id === track.activeTakeId)) {
        track.activeTakeId = track.takes.length ? track.takes[track.takes.length - 1].id : null;
      }
      // Comp hygiene (Phase 7): clamp segments to the current take region and DROP any that
      // name a deleted take. Collapses to null when it degenerates to one take/no takes.
      // v1.46.0 — dropping (rather than re-pointing at a track-wide fallback) is what makes
      // this correct with Take Groups: the fallback take usually has no audio in the orphaned
      // segment's region, so it would render silence. A dropped segment leaves a hole that
      // _effectiveComp refills with that region's OWN selection.
      if (Array.isArray(track.comp) && track.comp.length) {
        const region = this._takeRegion(track);
        if (!region || !track.takes.length) {
          track.comp = null;
        } else {
          const liveTakeIds = new Set(track.takes.map(t => t.id));
          const cleaned = track.comp
            .filter(s => s && liveTakeIds.has(s.takeId))
            .map(s => ({ start: Math.max(region.start, s.start), end: Math.min(region.end, s.end), takeId: s.takeId }))
            .filter(s => s.end - s.start > 1e-3)
            .sort((a, b) => a.start - b.start);
          track.comp = this._coalesceComp(cleaned, region);
        }
      } else if (track.comp != null) {
        track.comp = null;
      }
      return track;
    },
    // v2.11.2 — app.jsx 의 Clean Up 판정이 스냅샷의 트랙에도 같은 규칙을 쓰도록 연다(읽기 전용).
    liveSourceIds(sources, clips) { return liveSourceIds(sources, clips); },

    _serializedSources(track) {
      this._normalizeTrackLayout(track);
      return (track.sources || []).map(s => ({
        id: s.id,
        filePath: s.filePath || null,
        fileName: s.fileName || null,
        duration: s.duration || 0,
        sampleRate: s.sampleRate || null,
        channels: s.channels || null,
        needsAudio: !!s.needsAudio,
        sourceTrackIds: Array.isArray(s.sourceTrackIds) ? [...s.sourceTrackIds] : [],
      }));
    },
    _serializedClips(track) {
      this._normalizeTrackLayout(track);
      return (track.clips || []).map(c => ({
        id: c.id,
        sourceId: c.sourceId || (track.sources && track.sources[0] && track.sources[0].id) || null,
        start: c.start,
        end: c.end,
        offset: c.offset,
        sourceOffset: c.sourceOffset,
        duration: c.duration,
        gain: c.gain,
        muted: !!c.muted,
        takeId: c.takeId || null,
        recordedStart: Number.isFinite(c.recordedStart) ? c.recordedStart : null,
        recordedOffsetMs: Number.isFinite(c.recordedOffsetMs) ? c.recordedOffsetMs : null,
        params: c.params ? { ...c.params } : null,
        automation: c.automation ? c.automation.map(p => ({ ...p })) : null,
        // 🔴 v2.7.0 — this was MISSING. _normalizeClip has carried clip.pitch since Stage A,
        // but the serializer that BOTH exportProject and getSnapshot use did not copy it, so
        // pitch data was silently dropped on save AND on every undo snapshot. Nothing wrote
        // clip.pitch before Stage D, which is why it never showed: the bug was waiting for
        // the first feature that actually stored something here.
        pitch: c.pitch ? {
          baseSourceId: c.pitch.baseSourceId || null,
          printedSourceId: c.pitch.printedSourceId || null,
          printedSig: c.pitch.printedSig || null,
          notes: Array.isArray(c.pitch.notes) ? c.pitch.notes.map(n => ({ ...n })) : [],
          edits: Array.isArray(c.pitch.edits) ? c.pitch.edits.map(e => ({ ...e })) : [],
          defaults: pitchDefaults(c.pitch.defaults),
          layout: pitchLayout(c.pitch.layout),
          analysis: c.pitch.analysis ? { ...c.pitch.analysis } : null,
        } : null,
      }));
    },
    _projectClipDuration() {
      const maxClipEnd = this.tracks.reduce((m, t) => {
        const clips = Array.isArray(t.clips) ? t.clips : [];
        const clipEnd = clips.reduce((cm, c) => Math.max(cm, (c.start || 0) + (c.duration || ((c.end || 0) - (c.start || 0)) || 0)), 0);
        const bufferEnd = (t.buffer && !t.needsAudio) ? t.buffer.duration : 0;
        return Math.max(m, clipEnd, bufferEnd);
      }, 0);
      // 🔴 하한은 **내용이 아무것도 없을 때만**. 클립이 있으면 그 끝이 곧 길이다.
      //    여기에 DURATION 을 섞던 것이 B-Project-MinDuration 의 원인이었다.
      return maxClipEnd > 0 ? maxClipEnd : PROJECT_MIN_SEC;
    },
    _displayName(fileName) {
      return (fileName || "").replace(/\.(mp3|wav|aiff?|m4a|ogg|flac)$/i, "");
    },

    init() {
      if (ctx) return;
      ctx = makeCtx();
      this.ctx = ctx;
      // Re-apply a device selection made before the context existed (startup restore).
      if (this._outputDeviceLabel) this.setOutputDevice(this._outputDeviceLabel);
      convolver = ctx.createConvolver();
      convolver.buffer = makeIR(ctx, 2.4, 2.6);

      // master chain
      masterBus = ctx.createGain();
      // 9-band graphic EQ (3 low / 3 mid / 3 high)
      eqNodes = EQ_FREQS.map((f, i) => {
        const b = ctx.createBiquadFilter();
        b.type = "peaking"; b.frequency.value = f; b.Q.value = 1.1; b.gain.value = this.master.bands[i] || 0;
        return b;
      });
      masterFade = ctx.createGain();
      masterVol = ctx.createGain(); masterVol.gain.value = this.master.volume;
      // master FX (reverb + echo) inserted post-volume
      mConv = ctx.createConvolver(); mConv.buffer = makeIR(ctx, 2.8, 3.0);
      mRevSend = ctx.createGain(); mRevSend.gain.value = this.master.reverb;
      mDelay = ctx.createDelay(1.2); mDelay.delayTime.value = 0.3;
      mFb = ctx.createGain(); mFb.gain.value = 0.36;
      mEchoSend = ctx.createGain(); mEchoSend.gain.value = this.master.echo;
      masterMix = ctx.createGain();
      
      // ==========================================
      // Tape Saturation Nodes
      // ==========================================
      mSatDry = ctx.createGain(); mSatDry.gain.value = 1.0;
      mSatWet = ctx.createGain(); mSatWet.gain.value = 0.0;
      mSatShaper = ctx.createWaveShaper();
      mSatOut = ctx.createGain();
      
      const satCurve = new Float32Array(44100);
      const satK = 4.0;
      const satComp = 1.0 / Math.tanh(satK);
      for (let i = 0; i < 44100; ++i) {
          const x = (i * 2) / 44099 - 1;
          satCurve[i] = Math.tanh(satK * x) * satComp;
      }
      mSatShaper.curve = satCurve;
      mSatShaper.connect(mSatWet);
      
      // ==========================================
      // Stereo Widener Nodes
      // ==========================================
      mWidSplit = ctx.createChannelSplitter(2);
      mWidMerge = ctx.createChannelMerger(2);
      mWidLL = ctx.createGain();
      mWidRL = ctx.createGain();
      mWidLR = ctx.createGain();
      mWidRR = ctx.createGain();
      mWidOut = ctx.createGain();
      
      mWidSplit.connect(mWidLL, 0);
      mWidSplit.connect(mWidLR, 0);
      mWidSplit.connect(mWidRL, 1);
      mWidSplit.connect(mWidRR, 1);
      
      mWidLL.connect(mWidMerge, 0, 0);
      mWidRL.connect(mWidMerge, 0, 0);
      mWidLR.connect(mWidMerge, 0, 1);
      mWidRR.connect(mWidMerge, 0, 1);
      mWidMerge.connect(mWidOut);
      
      const wInit = 1.0;
      mWidLL.gain.value = 0.5 * (1.0 + wInit);
      mWidRR.gain.value = 0.5 * (1.0 + wInit);
      mWidRL.gain.value = 0.5 * (1.0 - wInit);
      mWidLR.gain.value = 0.5 * (1.0 - wInit);
      
      // ==========================================
      // Exciter / Enhancer Nodes
      // ==========================================
      mExcHPF = ctx.createBiquadFilter();
      mExcHPF.type = "highpass";
      mExcHPF.frequency.value = 3000;
      mExcHPF.Q.value = 0.707;
      
      mExcShaper = ctx.createWaveShaper();
      const excCurve = new Float32Array(44100);
      for (let i = 0; i < 44100; ++i) {
          const x = (i * 2) / 44099 - 1;
          excCurve[i] = x + 0.35 * x * x;
      }
      mExcShaper.curve = excCurve;
      
      mExcWet = ctx.createGain(); mExcWet.gain.value = 0.0;
      mExcOut = ctx.createGain();
      
      mExcHPF.connect(mExcShaper);
      mExcShaper.connect(mExcWet);

      const masterComp = ctx.createDynamicsCompressor();
      masterComp.threshold.value = -2; masterComp.knee.value = 4; masterComp.ratio.value = 12;
      masterComp.attack.value = 0.003; masterComp.release.value = 0.18;
      masterAnalyser = ctx.createAnalyser(); masterAnalyser.fftSize = 1024;

      // chain EQ bands in series
      let node = masterBus;
      eqNodes.forEach((b) => { node.connect(b); node = b; });
      node.connect(masterFade); masterFade.connect(masterVol);
      masterVol.connect(masterMix);                                                            // dry
      masterVol.connect(mRevSend); mRevSend.connect(mConv); mConv.connect(masterMix);          // master reverb
      masterVol.connect(mEchoSend); mEchoSend.connect(mDelay); mDelay.connect(mFb); mFb.connect(mDelay); mDelay.connect(masterMix); // master echo
      // dedicated Ambience (Sound Environment / room type) bus — independent of master reverb
      const _room0 = this.master.roomParams || ROOM_PRESETS[this.master.room] || ROOM_PRESETS.none;
      ambConv = ctx.createConvolver(); ambConv.buffer = makeRoomIR(ctx, _room0);
      ambSend = ctx.createGain(); ambSend.gain.value = _room0.wet;
      masterVol.connect(ambSend); ambSend.connect(ambConv); ambConv.connect(masterMix);        // ambience

      // Route through Saturation -> Widener -> Exciter -> Compressor
      masterMix.connect(mSatDry);
      masterMix.connect(mSatShaper);
      mSatDry.connect(mSatOut);
      mSatWet.connect(mSatOut);
      
      mSatOut.connect(mWidSplit);
      
      mWidOut.connect(mExcOut);
      mWidOut.connect(mExcHPF);
      mExcWet.connect(mExcOut);
      
      mExcOut.connect(masterComp);
      masterComp.connect(masterAnalyser);
      // Dedicated output-mute gain (last stage before the speakers). When the native
      // JUCE engine is connected it becomes the sole audio output, so the web engine
      // must stay silent to avoid double playback (two engines, same tracks, drifting
      // clocks → phasing/comb-filtering). Muting here cuts only the speaker feed; the
      // analyser above still receives signal so meters keep working. Kept separate from
      // masterVol because importProject/snapshot restores rewrite masterVol.gain from
      // master.volume and would otherwise un-mute the web output unexpectedly.
      masterOutputGain = ctx.createGain();
      masterOutputGain.gain.value = this._outputMuted ? 0 : 1;
      masterAnalyser.connect(masterOutputGain);
      masterOutputGain.connect(ctx.destination);

      // Stereo L/R metering tap (post-pan/comp) — true per-channel levels for the master meter
      masterMeterSplit = ctx.createChannelSplitter(2);
      masterAnalyserL = ctx.createAnalyser(); masterAnalyserL.fftSize = 1024;
      masterAnalyserR = ctx.createAnalyser(); masterAnalyserR.fftSize = 1024;
      masterComp.connect(masterMeterSplit);
      masterMeterSplit.connect(masterAnalyserL, 0);
      masterMeterSplit.connect(masterAnalyserR, 1);

      // per-track reverb return (pre-EQ bus)
      const revReturn = ctx.createGain(); revReturn.gain.value = 0.9;
      convolver.connect(revReturn); revReturn.connect(masterBus);
      this._revReturn = revReturn;

      // build demo tracks
      TRACK_DEFS.forEach((def, i) => {
        const buffer = renderMono(ctx, (ch, sr) => def.synth(ch, sr));
        this._addTrack({
          name: def.name, type: def.type, color: def.color, buffer, isDemo: true,
          params: { volume: 0.5 },
        });
      });
    },

    _addTrack({ name, type, color, buffer, peaks = null, isDemo = false, fileName = null, filePath = null, needsAudio = false, kind = null, lockedToZero = undefined, sources = null, clips = null, takes = null, activeTakeId = null, comp = null, params = null }) {
      const id = "t" + (this.tracks.length + 1) + "_" + Math.random().toString(36).slice(2, 6);
      // persistent nodes
      const fader = ctx.createGain();
      const autoGain = ctx.createGain();
      const panner = ctx.createStereoPanner();
      const meter = ctx.createAnalyser(); meter.fftSize = 512;
      const reverbSend = ctx.createGain(); reverbSend.gain.value = 0;
      const echoSend = ctx.createGain(); echoSend.gain.value = 0;
      // Per-track echo — kept numerically identical to the native JUCE engine
      // (FeedbackDelay: 0.3s delay, 0.34 feedback, wet mix = send × 0.45). See AudioEngine.h.
      const delay = ctx.createDelay(1.0); delay.delayTime.value = 0.3;
      const fb = ctx.createGain(); fb.gain.value = 0.34;
      const echoReturn = ctx.createGain(); echoReturn.gain.value = 0.45;

      // Vocal channel-strip insert chain (pre-fader). Every track carries the nodes so the
      // graph stays uniform; they are neutral (EQ flat, comp 1:1, makeup 0 dB) unless the
      // track is vocal AND the strip is enabled — see _applyVocalFx. Sources connect to
      // fxIn (not fader) so the insert sits ahead of the track fader (보컬-채널-스트립-설계.md §2).
      const fxIn = ctx.createGain();
      // Stage D HPF (12 dB/oct). Off = 10 Hz corner (≈ transparent) so the node stays in the
      // graph; _applyVocalFx moves the corner to vfx.hpf.freq when enabled.
      const vocalHpf = ctx.createBiquadFilter();
      vocalHpf.type = "highpass"; vocalHpf.frequency.value = 10; vocalHpf.Q.value = 0.707;
      const vocalEq = EQ_FREQS.map((f) => {
        const b = ctx.createBiquadFilter();
        b.type = "peaking"; b.frequency.value = f; b.Q.value = 1.1; b.gain.value = 0;
        return b;
      });
      const vocalComp = ctx.createDynamicsCompressor();
      vocalComp.threshold.value = 0; vocalComp.knee.value = 6; vocalComp.ratio.value = 1;
      vocalComp.attack.value = 0.008; vocalComp.release.value = 0.12;
      const vocalMakeup = ctx.createGain(); vocalMakeup.gain.value = 1;
      // fxIn -> hpf -> eq0..eq8 -> comp -> makeup -> fader
      // (Noise Gate is native-authoritative; the web fallback does not gate — design §4-1.)
      let vNode = fxIn;
      vNode.connect(vocalHpf); vNode = vocalHpf;
      vocalEq.forEach((b) => { vNode.connect(b); vNode = b; });
      vNode.connect(vocalComp); vocalComp.connect(vocalMakeup); vocalMakeup.connect(fader);

      // graph: (source) -> fxIn -> [insert] -> fader -> autoGain -> panner -> meter & bus
      fader.connect(autoGain); autoGain.connect(panner);
      panner.connect(meter);
      panner.connect(masterBus);             // dry
      panner.connect(reverbSend); reverbSend.connect(convolver); // reverb send
      panner.connect(echoSend); echoSend.connect(delay);
      delay.connect(fb); fb.connect(delay); delay.connect(echoReturn); echoReturn.connect(masterBus); // echo (wet ×0.45)

      const { coarse, medium, fine } = peaks || (buffer ? computePeakLevels(buffer) : {
        coarse: new Float32Array(0), medium: new Float32Array(0), fine: new Float32Array(0),
      });
      const trackKind = this._trackKindFor({ kind, isDemo });
      const sourceId = (sources && sources[0] && sources[0].id) || this._sourceId();
      const sourceDuration = buffer ? buffer.duration : 0;
      const track = {
        id, name, type, color, buffer,
        kind: trackKind,
        lockedToZero: lockedToZero !== undefined ? !!lockedToZero : trackKind === "file",
        peaks: fine, peaksMedium: medium, peaksCoarse: coarse, peakAmp: maxAbsPeak(coarse),
        nodes: { fader, autoGain, panner, meter, reverbSend, echoSend, delay, fb, fxIn, vocalHpf, vocalEq, vocalComp, vocalMakeup },
        params: {
          volume: 1.0, pan: 0, mute: false, solo: false,
          reverb: 0, echo: 0,
          bpmSource: false,
          inputGain: 1.0, arm: false, monitor: false, limiter: true,
          inputChannel: 0, inputStereo: false,
          autoOn: false,
          autoCurve: false,
          automation: defaultAutomation(type),
          vocalFx: defaultVocalFx(),
        },
        sources: sources ? sources.map(s => ({ ...s })) : [{
          id: sourceId,
          filePath,
          fileName: fileName || name,
          duration: sourceDuration,
          sampleRate: buffer ? buffer.sampleRate : null,
          channels: buffer ? buffer.numberOfChannels : null,
          needsAudio: !!needsAudio,
        }],
        clips: clips ? clips.map(c => ({ ...c })) : [this._normalizeClip({ start: 0, end: sourceDuration, offset: 0 }, sourceId, sourceDuration)],
        takes: Array.isArray(takes) ? takes.map(t => ({ ...t })) : [],
        activeTakeId: activeTakeId || null,
        comp: Array.isArray(comp) && comp.length ? comp.map(s => ({ ...s })) : null,
        isDemo, fileName, filePath, needsAudio, audioRev: 0,
        _meterBuf: new Float32Array(meter.fftSize),
      };
      if (params && typeof params === "object") {
        track.params = {
          ...track.params,
          ...params,
          automation: params.automation || track.params.automation,
          vocalFx: params.vocalFx || track.params.vocalFx,
        };
      }
      this._normalizeTrackLayout(track);
      // A track handed both a primary source AND its buffer must register that buffer as the
      // source's RAW (v2.5.1). track.buffer alone is only the timeline render — playback, peaks
      // and meters read it, but everything that works from the ORIGINAL audio goes through
      // _rawBufferForSource(): Pitch Editor (clipAudioInfo), Analyze, De-noise. Miss this and
      // those three report the clip as GONE while the waveform sits there looking fine.
      // addBounceTrack was doing exactly that, so Merge Tracks produced a track whose Pitch
      // Editor said "This clip is no longer available" until some UNRELATED action happened to
      // call _captureRawBuffers on it — copying a clip elsewhere, a re-bake, Learn Noise — which
      // is why it looked intermittent (사용자 보고 2026-09-08, 재현율 100%).
      // Seeding here rather than in addBounceTrack closes the class: every other creation path
      // (file decode, undo-snapshot restore, importProject) already seeds its own, and this is
      // the same guarded helper they use — _captureRawBuffers only fills an EMPTY slot and only
      // while the buffer is still a raw decode (!_layoutBaked), so re-seeding is a no-op there.
      // ⚠️ NEVER seed from a placeholder. importProject hands us a SILENT buffer sized to the
      // saved duration plus sources flagged needsAudio, and _normalizeTrackLayout runs just
      // above — so without this guard a reopened project would register that silence as the
      // source's raw. _rawBufferForSource checks _rawBuffers BEFORE it checks needsAudio, so
      // the seeded silence would win and the "wait for hydration" guard right below it would
      // never fire: clips would bake to silence instead of being skipped until the reconnect
      // lands (the failure mode v2.4.8 was about). Real audio arrives via hydrateSource /
      // addFileBuffer, which register the decoded buffer themselves.
      const rawSeed = track.sources && track.sources[0];
      if (track.buffer && !track.needsAudio && rawSeed && !rawSeed.needsAudio) this._captureRawBuffers(track);
      // Keep file/demo tracks grouped ahead of Audio In tracks: a new file track
      // is inserted before the first Audio In track (not appended after it), so the
      // array stays [file tracks…, audio-in tracks…]. Audio In tracks append at the
      // end. Track references are by id, so reordering the array is display-only.
      if (track.kind === "audioIn") {
        this.tracks.push(track);
      } else {
        const firstInputIdx = this.tracks.findIndex((t) => t.kind === "audioIn");
        if (firstInputIdx === -1) this.tracks.push(track);
        else this.tracks.splice(firstInputIdx, 0, track);
      }
      this._applyMix();
      this._applyVocalFx(track);
      return track;
    },

    // Push track.params.vocalFx onto the web insert nodes. The strip is neutral (EQ flat,
    // comp 1:1, makeup unity) unless the track is vocal (audioIn/bounce) AND vocalFx.enabled.
    // Individual eq.on/comp.on gate each stage. Native mirrors this via flattened commands.
    _applyVocalFx(track) {
      if (!track || !track.nodes || !track.nodes.vocalEq) return;
      const vfx = track.params.vocalFx || (track.params.vocalFx = defaultVocalFx());
      const isVocal = track.kind === "audioIn" || track.kind === "bounce";
      const strip = isVocal && !!vfx.enabled;
      // HPF (12 dB/oct): off parks the corner at 10 Hz (≈ transparent). Native mirrors this
      // and additionally applies the Noise Gate, which the web fallback does not (design §4-1).
      if (track.nodes.vocalHpf) {
        const hpfActive = strip && vfx.hpf && vfx.hpf.on;
        ramp(track.nodes.vocalHpf.frequency, hpfActive ? Math.max(20, Math.min(Number(vfx.hpf.freq) || 90, 400)) : 10);
      }
      const eqActive = strip && vfx.eq.on;
      for (let i = 0; i < track.nodes.vocalEq.length; i++) {
        ramp(track.nodes.vocalEq[i].gain, eqActive ? (Number(vfx.eq.geq[i]) || 0) : 0);
      }
      const c = track.nodes.vocalComp;
      const compActive = strip && vfx.comp.on;
      if (compActive) {
        ramp(c.threshold, vfx.comp.threshold);
        try { c.ratio.value = Math.max(1, vfx.comp.ratio); } catch (e) {}
        try { c.attack.value = Math.max(0, (vfx.comp.attack || 0) / 1000); } catch (e) {}
        try { c.release.value = Math.max(0, (vfx.comp.release || 0) / 1000); } catch (e) {}
        ramp(track.nodes.vocalMakeup.gain, Math.pow(10, (vfx.comp.makeup || 0) / 20));
      } else {
        ramp(c.threshold, 0);
        try { c.ratio.value = 1; } catch (e) {}
        ramp(track.nodes.vocalMakeup.gain, 1);
      }
    },

    // Flattened vocal-FX setter (keys shared with the bridge/native). val is numeric;
    // on/enabled flags are 0/1. Updates the canonical nested track.params.vocalFx (so
    // wholesale save/restore just works) then re-applies the web nodes.
    _setVocalFxParam(track, key, val) {
      const vfx = track.params.vocalFx || (track.params.vocalFx = defaultVocalFx());
      switch (key) {
        case "vocalEnabled": vfx.enabled = val > 0.5; break;
        case "vocalEqOn": vfx.eq.on = val > 0.5; break;
        case "vocalCompOn": vfx.comp.on = val > 0.5; break;
        case "vocalCompThreshold": vfx.comp.threshold = val; break;
        case "vocalCompRatio": vfx.comp.ratio = val; break;
        case "vocalCompAttack": vfx.comp.attack = val; break;
        case "vocalCompRelease": vfx.comp.release = val; break;
        case "vocalCompMakeup": vfx.comp.makeup = val; break;
        case "vocalHpfOn": vfx.hpf.on = val > 0.5; break;
        case "vocalHpfFreq": vfx.hpf.freq = val; break;
        case "vocalGateOn": vfx.gate.on = val > 0.5; break;
        case "vocalGateThreshold": vfx.gate.threshold = val; break;
        case "vocalGateRatio": vfx.gate.ratio = val; break;
        case "vocalGateAttack": vfx.gate.attack = val; break;
        case "vocalGateRelease": vfx.gate.release = val; break;
        case "vocalDeEssOn": vfx.deEss.on = val > 0.5; break;
        case "vocalDeEssFreq": vfx.deEss.freq = val; break;
        case "vocalDeEssThreshold": vfx.deEss.threshold = val; break;
        case "vocalDeEssAmount": vfx.deEss.amount = val; break;
        default: {
          const m = /^vocalEq([0-8])$/.exec(key);
          if (m) vfx.eq.geq[+m[1]] = val;
        }
      }
      this._applyVocalFx(track);
    },

    addAudioInTrack(name = "Audio In") {
      this.init();
      const palette = ["#e8b04b", "#d98a55", "#9bbf7a", "#c98fb0", "#7fb0c4", "#cf6f5c"];
      return this._addTrack({
        name, type: "audio", color: palette[this.tracks.length % palette.length],
        buffer: null, kind: "audioIn", lockedToZero: false, needsAudio: false,
        sources: [], clips: [],
      });
    },

    async attachRecording(trackId, name, arrayBuffer, options = {}) {
      const track = this.tracks.find((t) => t.id === trackId && t.kind === "audioIn");
      if (!track) throw new Error("Audio In track was not found.");
      const decoded = await this._decodeAudio(arrayBuffer, null);
      const sourceId = this._sourceId();
      // Stage 3 — each recording APPENDS a Take instead of replacing the track's audio.
      // The pre-Stage-3 code reset track._rawBuffers/_layoutBaked/sources here (a take was
      // the whole track, so the previous one had to be torn down). Now every take is kept:
      // _registerSource adds this source + its raw buffer additively (see _captureRawBuffers),
      // the take is tagged onto its clip, and _ensureBaked bakes only the ACTIVE take's
      // clips. So we must NOT clear those maps — doing so would drop earlier takes' raws.
      this._captureRawBuffers(track);   // preserve the current primary raw before we grow
      this._registerSource(track, {
        id: sourceId, filePath: options.filePath || null, fileName: name,
        duration: decoded.buffer.duration, sampleRate: decoded.buffer.sampleRate,
        channels: decoded.buffer.numberOfChannels, needsAudio: false,
      }, decoded.buffer);
      // Track-level fileName/filePath identify the PRIMARY (first) take/source — the one
      // importProject reloads as sources[0]. Only stamp them on the first recording so a
      // reopened project's track identity stays pinned to Take A, not the latest take.
      if (!track.fileName) track.fileName = name;
      if (!track.filePath) track.filePath = options.filePath || null;
      // Re-recording onto a reopened (placeholder) Audio In track must clear the
      // track-level needsAudio too. Leaving it true keeps the NO AUDIO badge and
      // makes setTrackParam drop Solo/Mute/bpmSource (audio-engine setTrackParam /
      // audio-bridge gate), even though the buffer now plays fine.
      track.needsAudio = false;
      const start = Math.max(0, options.start || 0);
      const limitEnd = Number(options.end) > start ? Number(options.end) : 0;
      const clipEnd = limitEnd ? Math.min(start + decoded.buffer.duration, limitEnd) : start + decoded.buffer.duration;
      const clipDuration = Math.max(0, clipEnd - start);
      // A plain re-record REPLACES THE WHOLE TRACK (user decision, v1.40.2) — the pre-Stage-3a
      // behaviour. "Re-record" means "do this take again", not "comp it": the new recording
      // stands alone and Undo is the way back.
      //
      // Stage 3a (v1.29.x) had made it append a Take instead. That LOOKED like replacement
      // because the previous take went inactive and was hidden — until Comp Flatten (v1.39.0)
      // started producing base clips (takeId=null), which _isActiveClip always renders, so the
      // old audio and the new recording sounded together. v1.40.1 then only cleared the span
      // the new take covered, which left the old audio split around it (3 clips instead of 1).
      // Clearing everything is what the user expects and what the app did originally.
      //
      // Take-based recording still exists where it is the point: Loop-Take (attachLoopRecording)
      // and Punch (attachPunchRecording / attachLoopPunchRecording).
      track.clips = [this._normalizeClip({ start, end: clipEnd, offset: 0, duration: clipDuration,
        takeId: null, recordedStart: start,
        recordedOffsetMs: Number.isFinite(options.recordedOffsetMs) ? options.recordedOffsetMs : 0 },
        sourceId, decoded.buffer.duration)];
      track.activeTakeId = null;
      this._normalizeTrackLayout(track);   // no clip references the old takes → they are pruned
      // A take punched in past 0 (record-while-playing, pre-roll, mid-song count-in) is a
      // NON-trivial layout — its audio belongs at clip.start, not at 0 — so it MUST be
      // baked, per the 전략 B invariant. Without this bake, track.buffer stays a raw decode
      // (audio at sample 0) while the bridge's trackIsBakedLayout() still reports "baked"
      // (it keys off !_isTrivialLayout, and start>0 is already non-trivial). syncTrackToNative
      // then pushes the RAW pcm with startSeconds=0, so the take sounds at 0:00 while its
      // waveform sits at clip.start — a visible clip with no sound where it is. Baking makes
      // track.buffer the timeline-indexed layout (leading silence + take) so native gets it
      // right. A take at 0 stays trivial here and keeps the cheap filePath fast-path.
      this._ensureBaked(track);
      // limitEnd 는 펀치 구간의 끝 — 녹음이 그보다 짧아도 구간만큼은 남겨 둔다.
      // 그 밖에는 내용이 길이를 정한다(방금 붙인 클립이 이미 clips 에 있다).
      this.duration = limitEnd ? Math.max(limitEnd, this._projectClipDuration()) : this._projectClipDuration();
      this._applyMix();
      this._startHotAddedTrack(track);
      return track;
    },

    // Phase 6 Stage 6 — Punch recording. Instead of stacking a Take, REPLACE the [in, out]
    // span inside the ACTIVE take: empty that span among the active take's clips (same
    // split/trim rules as deleteRange, but scoped to active clips so inactive takes are left
    // intact) and splice the new recording in as one clip tagged to the active take. The rest
    // of the arrangement is untouched. options.start/end are the (offset-compensated) in/out
    // points the record flow captured; a source is registered additively like attachRecording.
    async attachPunchRecording(trackId, name, arrayBuffer, options = {}) {
      const track = this.tracks.find((t) => t.id === trackId && t.kind === "audioIn");
      if (!track) throw new Error("Audio In track was not found.");
      const decoded = await this._decodeAudio(arrayBuffer, null);
      const sourceId = this._sourceId();
      this._captureRawBuffers(track);
      this._registerSource(track, {
        id: sourceId, filePath: options.filePath || null, fileName: name,
        duration: decoded.buffer.duration, sampleRate: decoded.buffer.sampleRate,
        channels: decoded.buffer.numberOfChannels, needsAudio: false,
      }, decoded.buffer);
      if (!track.fileName) track.fileName = name;
      if (!track.filePath) track.filePath = options.filePath || null;
      track.needsAudio = false;

      const inPt = Math.max(0, options.start || 0);
      const outPt = Number(options.end) > inPt ? Number(options.end) : inPt + decoded.buffer.duration;
      const clipEnd = Math.min(inPt + decoded.buffer.duration, outPt);
      const clipDuration = Math.max(0, clipEnd - inPt);
      // The punch clip joins the active take — but only when the punch actually lands in THAT
      // take's region (v1.46.0). Takes are grouped per clip/region now, so punching somewhere
      // else must not extend a take that lives elsewhere: that is exactly what produced takes
      // spanning several clips and made per-clip selection impossible (수정요청 3).
      let activeId = this._activeTakeId(track);
      if (activeId) {
        const g = this._takeGroups(track).find(x => x.takes.some(k => k.id === activeId));
        const overlaps = g && inPt < g.end - 1e-3 && outPt > g.start + 1e-3;
        if (!overlaps) activeId = null;
      }
      // What every clip is playing right now, frozen before we touch anything (v1.46.1).
      const pinnedSelections = this._effectiveComp(track);

      // Split the ACTIVE clips at the punch span. Pieces outside stay exactly as they were
      // (still on the active take); pieces inside are parked as a take instead of being
      // discarded, so the pre-punch audio remains selectable (v1.40.0).
      const sliced = this._sliceActiveAtRegion(track, inPt, outPt);
      const parked = this._parkDisplacedAsTakes(track, sliced.inside, { separate: true });
      // The punch clip joins the active take. When the track had NO takes at all, the punch
      // clip would be base (takeId=null → always rendered) while the parked original sits on
      // a take — both would sound in the region at once. Give the punch its own take so the
      // two are proper alternatives, and make it the active one.
      let punchTakeId = activeId;
      if (!punchTakeId && parked) {
        punchTakeId = this._takeId();
        track.takes = [...(track.takes || []), { id: punchTakeId, name: this._takeLabel(0), index: (track.takes || []).length }];
      }
      // Both `outside` (untouched live clips) and `remnants` (the punched clip's leading /
      // trailing pieces) keep their takeId here — single punch replaces a span inside the
      // active take, it does not create shared base material.
      const next = [...sliced.untouched, ...sliced.outside, ...sliced.remnants, ...(parked ? parked.clips : [])];
      // Splice the punch clip in (tagged to the punch take so it plays/bakes/exports with it).
      next.push(this._normalizeClip({ start: inPt, end: clipEnd, offset: 0, duration: clipDuration, takeId: punchTakeId,
        recordedStart: inPt, recordedOffsetMs: Number.isFinite(options.recordedOffsetMs) ? options.recordedOffsetMs : 0 },
        sourceId, decoded.buffer.duration));
      track.clips = next;
      if (punchTakeId) track.activeTakeId = punchTakeId;   // the new punch is what you hear
      this._normalizeTrackLayout(track);   // name the parked "Original", renumber the passes
      this._applyPinnedSelections(track, pinnedSelections, punchTakeId);
      this._reindexClips(track);
      this._ensureBaked(track);
      this.duration = this._projectClipDuration();
      this._applyMix();
      this._startHotAddedTrack(track);
      return track;
    },

    // Phase 6 Stage 3b — loop-Take recording. One continuous WAV was captured across N
    // Repeat iterations (native records the input straight through; LoopAudioSource makes
    // every iteration exactly floor((end-start)*rate) samples, so the passes are equal
    // length). Instead of writing one file per pass on the audio thread, we register the
    // WHOLE recording as ONE source and cut it into Takes by sourceOffset: Take k reads
    // [k*passDur, (k+1)*passDur) of that source and is placed at loopStart. All Takes share
    // one source + one file, so reopen reloads them with the existing single-source path.
    // The active-lane model (Stage 3a) already bakes/plays only the active Take, and the
    // alternates (same start, same source, different offset) are legal because overlap is
    // judged per-lane.
    async attachLoopRecording(trackId, name, arrayBuffer, options = {}) {
      const track = this.tracks.find((t) => t.id === trackId && t.kind === "audioIn");
      if (!track) throw new Error("Audio In track was not found.");
      const decoded = await this._decodeAudio(arrayBuffer, null);
      const buf = decoded.buffer;
      const loopStart = Math.max(0, options.loopStart || 0);
      const loopEnd = Number(options.loopEnd) > loopStart ? Number(options.loopEnd) : loopStart + buf.duration;
      const passDur = Math.max(0.05, loopEnd - loopStart);
      const total = buf.duration;
      // Whole passes + a trailing partial. A tail under ~50ms is dropped as capture slop;
      // a recording shorter than one pass is kept as a single (partial) Take, not lost.
      const EPS = 0.02;
      let nFull = Math.max(0, Math.floor((total + EPS) / passDur));
      const tail = total - nFull * passDur;
      const hasPartial = tail > 0.05;
      if (nFull === 0 && !hasPartial) { nFull = 1; }

      // One source = the whole recording; every Take slices it via sourceOffset.
      this._captureRawBuffers(track);
      const sourceId = this._sourceId();
      this._registerSource(track, {
        id: sourceId, filePath: options.filePath || null, fileName: name,
        duration: buf.duration, sampleRate: buf.sampleRate, channels: buf.numberOfChannels, needsAudio: false,
      }, buf);
      if (!track.fileName) track.fileName = name;
      if (!track.filePath) track.filePath = options.filePath || null;
      track.needsAudio = false;

      // Loop-Take recording REPLACES the track (user decision, v1.40.3) — same rule as a plain
      // re-record: recording with Punch OFF means "record this track again", so the previous
      // content goes and the passes become Take A, B, C… in recording order. Appending instead
      // left the old audio in place, and any base clip (takeId=null) renders on EVERY lane, so
      // the previous track and Take A sounded together. Punch is the mode that keeps what was
      // there (attachPunchRecording / attachLoopPunchRecording park it as a selectable take).
      track.clips = [];
      track.takes = [];
      track.activeTakeId = null;

      const addTake = (offset, dur, partial) => {
        const takeId = this._takeId();
        const idx = (track.takes || []).length;
        track.takes = [...(track.takes || []), {
          id: takeId, name: this._takeLabel(idx), index: idx, sourceId, partial: !!partial,
        }];
        track.clips = [...track.clips, this._normalizeClip(
          { start: loopStart, end: loopStart + dur, offset, sourceOffset: offset, duration: dur, takeId, recordedStart: loopStart, recordedOffsetMs: Number.isFinite(options.recordedOffsetMs) ? options.recordedOffsetMs : 0 },
          sourceId, buf.duration)];
        return takeId;
      };
      let lastFull = null;
      for (let i = 0; i < nFull; i++) lastFull = addTake(i * passDur, passDur, false);
      const partialId = hasPartial ? addTake(nFull * passDur, tail, true) : null;
      // Land on the last COMPLETE pass (a full-length take), or the partial if that is all
      // there is. The user can switch lanes once Stage 4 ships.
      track.activeTakeId = lastFull || partialId;

      this._normalizeTrackLayout(track);   // keep take numbering/pruning on the shared path
      this._ensureBaked(track);
      this.duration = this._projectClipDuration();
      this._applyMix();
      this._startHotAddedTrack(track);
      return track;
    },

    // Phase 7 Stage 1 — Loop-Punch Comp. Punch ON + Repeat ON records N passes across the
    // Repeat region in one continuous WAV (native loops the input straight through — same
    // capture as attachLoopRecording). This is the intersection of single Punch (v1.35.0) and
    // loop-Take (v1.30.0): unlike single Punch (one clip merged into the active take) or plain
    // loop-Take (region takes that hide any prior full take), it KEEPS the base outside [in,out]:
    //   (1) empty [in,out] among the currently-active clips (deleteRange's split/trim rules) and
    //       DETACH THE CUT-OFF PIECES to takeId=null so they always render — that is the shared
    //       base, common to every pass. (v1.46.1: only the pieces of the clip the region actually
    //       cut; clips elsewhere on the track keep their takes — see _sliceActiveAtRegion.)
    //   (2) slice the recording into one [in,out]-scoped Take per pass (active = last full pass).
    // _isActiveClip then renders base(null) + the active pass only, so Take Lanes switches passes
    // by swapping just the region clip — no re-splice. options.loopStart/loopEnd are the (offset-
    // shifted) in/out points, matching attachLoopRecording.
    async attachLoopPunchRecording(trackId, name, arrayBuffer, options = {}) {
      const track = this.tracks.find((t) => t.id === trackId && t.kind === "audioIn");
      if (!track) throw new Error("Audio In track was not found.");
      const decoded = await this._decodeAudio(arrayBuffer, null);
      const buf = decoded.buffer;
      const inPt = Math.max(0, options.loopStart || 0);
      const outPt = Number(options.loopEnd) > inPt ? Number(options.loopEnd) : inPt + buf.duration;
      const passDur = Math.max(0.05, outPt - inPt);
      const total = buf.duration;
      // Whole passes + a trailing partial (same accounting as attachLoopRecording).
      const EPS = 0.02;
      let nFull = Math.max(0, Math.floor((total + EPS) / passDur));
      const tail = total - nFull * passDur;
      const hasPartial = tail > 0.05;
      if (nFull === 0 && !hasPartial) { nFull = 1; }

      // One source = the whole recording; every pass Take slices it via sourceOffset.
      this._captureRawBuffers(track);
      const sourceId = this._sourceId();
      this._registerSource(track, {
        id: sourceId, filePath: options.filePath || null, fileName: name,
        duration: buf.duration, sampleRate: buf.sampleRate, channels: buf.numberOfChannels, needsAudio: false,
      }, buf);
      if (!track.fileName) track.fileName = name;
      if (!track.filePath) track.filePath = options.filePath || null;
      track.needsAudio = false;

      // What every clip is playing right now, frozen before we touch anything (v1.46.1).
      const pinnedSelections = this._effectiveComp(track);

      // (1) Split the ACTIVE clips at the region. Pieces OUTSIDE become the shared base
      // (takeId=null → always rendered, per _isActiveClip). Pieces INSIDE are no longer
      // discarded (v1.40.0): they are parked as a take so the pre-punch audio stays
      // selectable next to the recorded passes. Inactive takes are left untouched.
      const sliced = this._sliceActiveAtRegion(track, inPt, outPt);
      const parked = this._parkDisplacedAsTakes(track, sliced.inside);
      track.clips = [
        ...sliced.untouched,
        // Live clips the punch region never touched belong to OTHER clips/Take Groups — they
        // keep their takeId (v1.46.1; detaching them stole other groups' selected takes).
        ...sliced.outside,
        // Only the pieces cut off the punched clip become the shared base for every pass.
        ...sliced.remnants.map(c => ({ ...c, takeId: null })),
        ...(parked ? parked.clips : []),
      ];


      // (2) One region-scoped Take per pass, sliced from the single source by sourceOffset.
      const addTake = (offset, dur, partial) => {
        const takeId = this._takeId();
        const idx = (track.takes || []).length;
        track.takes = [...(track.takes || []), {
          id: takeId, name: this._takeLabel(idx), index: idx, sourceId, partial: !!partial,
        }];
        track.clips = [...track.clips, this._normalizeClip(
          { start: inPt, end: inPt + dur, offset, sourceOffset: offset, duration: dur, takeId,
            recordedStart: inPt, recordedOffsetMs: Number.isFinite(options.recordedOffsetMs) ? options.recordedOffsetMs : 0 },
          sourceId, buf.duration)];
        return takeId;
      };
      let lastFull = null;
      for (let i = 0; i < nFull; i++) lastFull = addTake(i * passDur, passDur, false);
      const partialId = hasPartial ? addTake(nFull * passDur, tail, true) : null;
      track.activeTakeId = lastFull || partialId;

      this._reindexClips(track);
      // The base's active take was CONSUMED here (its region clip removed, its outside clips
      // detached to takeId=null), so it now references no clip and is an orphan. Normalize
      // prunes it and renumbers the passes from Take A (deleteTake does the same after removing
      // a take). Without this the orphan lingers as a phantom empty Take lane and the passes
      // label from B onward until an autosave/reopen normalizes — the record-time badge
      // (v1.36.1) reads takeBase to match this same numbering.
      this._normalizeTrackLayout(track);
      this._applyPinnedSelections(track, pinnedSelections, track.activeTakeId);
      this._ensureBaked(track);
      this.duration = this._projectClipDuration();
      this._applyMix();
      this._startHotAddedTrack(track);
      return track;
    },

    // ---- Phase 6 Stage 4 — Take Lanes -------------------------------------
    // Make a different Take the live one. Only the active Take bakes/plays/exports
    // (Stage 3a), so this re-bakes and the bridge re-syncs native.
    // v1.46.0 — group-scoped. Picking a take now changes ONLY the clip/region that take
    // belongs to; the other regions keep whatever they were playing. With a single group
    // this is the pre-v1.46.0 behaviour (activeTakeId + comp dropped) unchanged.
    setActiveTake(trackId, takeId) {
      const t = this.tracks.find(x => x.id === trackId); if (!t) return false;
      if (!(t.takes || []).some(k => k.id === takeId)) return false;
      const groups = this._takeGroups(t);
      if (groups.length <= 1) {
        if (t.activeTakeId === takeId && !t.comp) return false;
        t.activeTakeId = takeId;
        // Switching the active lane wholesale abandons any per-region comp — the comp was a
        // choice AMONG takes, and "make this the only take" supersedes it.
        t.comp = null;
        this._ensureBaked(t);
        return true;
      }
      const g = groups.find(x => x.takes.some(k => k.id === takeId));
      if (!g) return false;
      const sig = (segs) => (segs || []).map(s => `${s.start.toFixed(4)}:${s.end.toFixed(4)}:${s.takeId}`).join("|");
      const before = sig(this._effectiveComp(t));
      // Replace this group's whole region with the chosen take; every other group's segments
      // survive untouched, which is exactly "each clip keeps its own selection".
      const next = (this._effectiveComp(t) || [])
        .filter(s => s.end <= g.start + 1e-4 || s.start >= g.end - 1e-4)
        .concat([{ start: g.start, end: g.end, takeId }])
        .sort((a, b) => a.start - b.start);
      if (sig(next) === before) return false;      // no-op → caller drops the undo entry
      t.comp = next;
      t.activeTakeId = takeId;                     // last-touched take (badge + fallback)
      this._ensureBaked(t);
      return true;
    },
    // Comp Lane (Phase 7) — assign timeline region [start,end] to `takeId` (a swipe on the
    // Take lane). The comp is seeded from the EFFECTIVE comp (v1.46.0: every Take Group's
    // current selection), so it always tiles gap-free across ALL regions; each swipe then
    // splits/re-assigns part of the take's own group. A comp that collapses back to one take
    // over the whole region is stored as no comp (that take simply becomes active).
    // Undoable via the same snapshot path as setActiveTake.
    setCompRegion(trackId, start, end, takeId) {
      const t = this.tracks.find(x => x.id === trackId); if (!t) return false;
      if (!(t.takes || []).some(k => k.id === takeId)) return false;
      const region = this._takeRegion(t); if (!region) return false;
      // Clamp the swipe to the take's OWN group (v1.46.0): a take only has audio inside its
      // own clip's region, so a swipe that overshoots must not claim a neighbouring clip's
      // region and silence it.
      const groups = this._takeGroups(t);
      const g = groups.find(x => x.takes.some(k => k.id === takeId));
      const bounds = g ? { start: g.start, end: g.end } : region;
      const a = Math.max(bounds.start, Math.min(start, end));
      const b = Math.min(bounds.end, Math.max(start, end));
      if (b - a <= 1e-3) return false;
      // Seed from the EFFECTIVE comp so every other group keeps its selection — seeding from
      // one whole-region segment (pre-v1.46.0) blanked the regions the seed take had no audio in.
      let segs = this._effectiveComp(t);
      if (!segs) segs = [{ start: region.start, end: region.end, takeId: t.activeTakeId || takeId }];
      segs = segs.map(s => ({ ...s }));
      // Interval-replace: trim/split any segment overlapping [a,b], then insert [a,b]→takeId.
      const next = [];
      for (const s of segs) {
        if (s.end <= a + 1e-4 || s.start >= b - 1e-4) { next.push(s); continue; }
        if (s.start < a) next.push({ start: s.start, end: a, takeId: s.takeId });
        if (s.end > b) next.push({ start: b, end: s.end, takeId: s.takeId });
      }
      next.push({ start: a, end: b, takeId });
      next.sort((x, y) => x.start - y.start);
      t.comp = this._coalesceComp(next, region);
      // A single-take comp is just that take active — reflect it so the lane UI agrees.
      if (!t.comp) t.activeTakeId = takeId;
      this._ensureBaked(t);
      return true;
    },
    // Merge touching same-take segments; return null when the result is one take spanning the
    // whole region (i.e. no comp). Keeps the seam list minimal → fewer crossfades.
    _coalesceComp(segs, region) {
      const merged = [];
      for (const s of segs) {
        if (!(s.end - s.start > 1e-4)) continue;
        const last = merged[merged.length - 1];
        if (last && last.takeId === s.takeId && Math.abs(last.end - s.start) < 1e-3) last.end = s.end;
        else merged.push({ ...s });
      }
      if (merged.length <= 1 && (!merged.length ||
          (merged[0].start <= region.start + 1e-3 && merged[0].end >= region.end - 1e-3))) {
        return null;
      }
      return merged;
    },
    // "Clear" drops the SWIPE SPLITS and leaves each clip playing one whole take. With several
    // Take Groups the comp is also where the per-clip selections live (v1.46.0), so clearing it
    // outright would throw those away too — collapse to one segment per group instead.
    clearComp(trackId) {
      const t = this.tracks.find(x => x.id === trackId); if (!t) return false;
      const groups = this._takeGroups(t);
      if (groups.length > 1) {
        const next = groups.map(g => ({ start: g.start, end: g.end, takeId: this._groupSelection(t, g) }));
        const sig = (segs) => (segs || []).map(s => `${s.start.toFixed(4)}:${s.end.toFixed(4)}:${s.takeId}`).join("|");
        if (sig(t.comp) === sig(next)) return false;   // already one take per clip
        t.comp = next;
        this._ensureBaked(t);
        return true;
      }
      if (!t.comp) return false;
      t.comp = null;
      this._ensureBaked(t);
      return true;
    },
    // UI-facing: the EFFECTIVE comp (v1.46.0) — one segment per Take Group plus any swipe
    // splits inside them. The lane highlights then cover every clip's region, and the caller
    // can tell a plain per-clip selection (segments === groups) from a real sub-region comp
    // (more segments than groups) without knowing how the comp is stored.
    getComp(trackId) {
      const t = this.tracks.find(x => x.id === trackId);
      if (!t) return null;
      const eff = this._effectiveComp(t);
      return eff && eff.length ? eff.map(s => ({ ...s })) : null;
    },
    // Repoint a source's stored file path (Save As collect, Phase 7): after the project's
    // audio is copied into the project folder, the source must reference the NEW location so
    // reopen reconnects from there. Audio-only metadata — the loaded buffer is untouched. Also
    // mirrors onto track.filePath/fileName when it is the primary source (reconnect reads that).
    setSourcePath(trackId, sourceId, filePath, fileName) {
      const t = this.tracks.find(x => x.id === trackId); if (!t) return false;
      const src = (t.sources || []).find(s => s.id === sourceId); if (!src) return false;
      src.filePath = filePath || null;
      if (fileName) src.fileName = fileName;
      if (t.sources[0] && t.sources[0].id === sourceId) {
        t.filePath = filePath || null;
        if (fileName) t.fileName = fileName;
      }
      return true;
    },
    // Delete one Take and its clips. _normalizeTrackLayout then prunes/renumbers the rest
    // (Take hygiene) and drops the source's raw if nothing references it anymore.
    deleteTake(trackId, takeId) {
      const t = this.tracks.find(x => x.id === trackId); if (!t) return false;
      if (!(t.takes || []).some(k => k.id === takeId)) return false;
      const goneSources = new Set((t.clips || []).filter(c => c.takeId === takeId).map(c => c.sourceId));
      // Group membership must be read BEFORE the clips go — a take with no clips has no span
      // and so belongs to no group.
      const group = this._takeGroups(t).find(g => g.takes.some(k => k.id === takeId));
      t.clips = (t.clips || []).filter(c => c.takeId !== takeId);
      if (t.activeTakeId === takeId) {
        // Prefer another take from the SAME group (v1.46.0) — falling back to the track's
        // newest take would move the "last touched" marker to a different clip.
        const sameGroup = group ? group.takes.filter(k => k.id !== takeId) : [];
        const remain = sameGroup.length ? sameGroup : (t.takes || []).filter(k => k.id !== takeId);
        t.activeTakeId = remain.length ? remain[remain.length - 1].id : null;
      }
      t.takes = (t.takes || []).filter(k => k.id !== takeId);
      // Drop now-unreferenced source metadata + raw so it can't linger or be re-baked.
      for (const sid of goneSources) {
        if (!(t.clips || []).some(c => c.sourceId === sid)) {
          t.sources = (t.sources || []).filter((s, i) => i === 0 || s.id !== sid); // never drop primary
          if (t._rawBuffers) delete t._rawBuffers[sid];
          if (t._sourcePeaks) delete t._sourcePeaks[sid];
        }
      }
      this._normalizeTrackLayout(t);
      this._ensureBaked(t);
      this._applyMix();
      return true;
    },
    // Peaks for a source's RAW buffer, cached per source. Take lanes render inactive Takes
    // (not in the baked buffer) by sampling their source raw at the clip's sourceOffset.
    _sourcePeaksFor(track, sourceId) {
      const raw = this._rawBufferForSource(track, sourceId);
      if (!raw) return null;
      track._sourcePeaks = track._sourcePeaks || {};
      const cached = track._sourcePeaks[sourceId];
      if (cached && cached.buffer === raw) return cached;
      const pk = computePeakLevels(raw);
      const entry = { buffer: raw, peaks: pk.fine, peaksMedium: pk.medium, peaksCoarse: pk.coarse,
        peakAmp: maxAbsPeak(pk.coarse) };
      track._sourcePeaks[sourceId] = entry;
      return entry;
    },
    // UI-facing: one entry per Take with everything the lane needs to draw + label.
    // `render` is a pseudo-track (source raw buffer + peaks, layoutBaked=false) so the
    // existing Waveform can draw it by sampling clip.offset (source-indexed).
    // v1.46.0 — lanes come back grouped: clip/region order first, recording order within a
    // group, each carrying its group's index/span/size so the UI can head each clip's takes
    // with its own label. `active` is the group's selection (what the main lane draws), not a
    // single track-wide flag.
    getTakeLanes(trackId) {
      const t = this.tracks.find(x => x.id === trackId);
      if (!t || !(t.takes || []).length) return [];
      const groups = this._takeGroups(t);
      const selected = new Set(groups.map(g => this._groupSelection(t, g)));
      const lanes = [];
      groups.forEach((g) => {
        g.takes.forEach((tk) => {
          const clips = (t.clips || []).filter(c => c.takeId === tk.id);
          const sp = clips.length ? this._sourcePeaksFor(t, clips[0].sourceId) : null;
          lanes.push({
            id: tk.id, name: tk.name, index: tk.index, partial: !!tk.partial,
            active: selected.has(tk.id), clips,
            groupIndex: g.index, groupCount: groups.length,
            groupStart: g.start, groupEnd: g.end, groupSize: g.takes.length,
            render: sp ? {
              buffer: sp.buffer, peaks: sp.peaks, peaksMedium: sp.peaksMedium,
              peaksCoarse: sp.peaksCoarse, peakAmp: sp.peakAmp, color: t.color,
              _layoutBaked: false, recording: false, audioRev: t.audioRev || 0,
            } : null,
          });
        });
      });
      return lanes;
    },

    // Remove a single track from the live graph. Splicing the tracks array (as the
    // UI used to do) left the running BufferSource connected through the track's
    // fader → masterBus, so a deleted track kept sounding during playback. Here we
    // stop that source and disconnect the track's persistent nodes so it goes
    // silent immediately, whether or not transport is playing.
    removeTrack(id) {
      const i = this.tracks.findIndex((t) => t.id === id);
      if (i < 0) return;
      const t = this.tracks[i];
      if (t._liveSource) {
        try { t._liveSource.stop(); } catch (e) {}
        try { t._liveSource.disconnect(); } catch (e) {}
        const si = this._sources.indexOf(t._liveSource);
        if (si >= 0) this._sources.splice(si, 1);
        t._liveSource = null;
      }
      if (t.nodes) {
        Object.values(t.nodes).forEach((n) => { try { n.disconnect(); } catch (e) {} });
      }
      this.tracks.splice(i, 1);
      this._spectrum = null; this._specCache = {};
      // When the project becomes empty, reset the tempo so Project/Playback BPM
      // return to the uninitialized "---" state (matches a fresh project), and
      // STOP the transport — otherwise isPlaying/offset linger and the next
      // loaded track would resume playing from the stale position.
      if (this.tracks.length === 0) {
        this.tempo = { projectBpm: null, playbackBpm: null, variBpm: false, key: null, keyShift: 0, variKey: false, detectedKey: null };
        this.loopRange = null;
        this.repeatPlayEnabled = false;
        this.stop();
      }
      this._applyMix();
    },

    _decodedCacheKeyForFile(file) {
      if (!file) return null;
      const size = Number.isFinite(file.size) ? file.size : "unknown";
      const modified = Number.isFinite(file.lastModified) ? file.lastModified : 0;
      return `file:${file.name}:${size}:${modified}`;
    },

    _decodedCacheKeyForBuffer(name, arrayBuffer, options = {}) {
      if (options.cacheKey) return options.cacheKey;
      const size = Number.isFinite(options.fileSize) ? options.fileSize : (arrayBuffer ? arrayBuffer.byteLength : "unknown");
      const modified = Number.isFinite(options.fileMtimeMs) ? Math.round(options.fileMtimeMs) : 0;
      if (options.filePath) return `path:${options.filePath}:${size}:${modified}`;
      return `buffer:${name}:${size}`;
    },

    _rememberDecodedAudio(key, buffer) {
      if (!key || !buffer) return null;
      if (this._decodedCache.has(key)) {
        this._decodedCacheOrder = this._decodedCacheOrder.filter((x) => x !== key);
      }
      const entry = { buffer, peaks: computePeakLevels(buffer) };
      this._decodedCache.set(key, entry);
      this._decodedCacheOrder.push(key);
      while (this._decodedCacheOrder.length > this._decodedCacheLimit) {
        const old = this._decodedCacheOrder.shift();
        this._decodedCache.delete(old);
      }
      return entry;
    },

    async _decodeAudio(arrayBuffer, cacheKey) {
      if (cacheKey && this._decodedCache.has(cacheKey)) {
        return this._decodedCache.get(cacheKey);
      }
      // v2.13.0 — decode at the FILE's rate, not the device rate. ctx.decodeAudioData always
      // resamples to ctx.sampleRate (48 kHz stems became 44.1 kHz buffers, and every Merge /
      // edit built on them inherited the conversion). An OfflineAudioContext at the file's
      // rate decodes without resampling. Unknown header → the old path (device rate).
      // v2.13.1 — uncompressed WAV / AIFF: our own reader (exact JUCE/ffmpeg scaling, and AIFF,
      // which Chromium cannot decode at all). Compressed formats fall through to Chromium.
      let buffer = decodePcmFile(arrayBuffer);
      // v2.13.4 — 압축 포맷: 데스크톱에서는 ffmpeg → float32 WAV → 같은 리더.
      //   Chromium 은 파일 레이트 디코드에서 ±1.0 으로 잘라 0 dBFS 초과분이 사라진다(클리핑 표시가 안 뜨던 원인).
      //   네이티브 엔진도 ffmpeg 로 디코드하므로 길이·값이 두 엔진에서 같아진다. 실패 → 종전 Chromium 경로.
      if (!buffer && typeof window !== "undefined" && window.electronAPI && window.electronAPI.decodeAudioFloat) {
        try {
          const wav = await window.electronAPI.decodeAudioFloat(arrayBuffer);
          if (wav) buffer = decodePcmFile(wav);
        } catch (e) {
          console.warn("[decode] ffmpeg float decode failed — falling back to Chromium", String(e && e.message || e));
        }
      }
      const fileRate = buffer ? buffer.sampleRate : sniffSampleRate(arrayBuffer);
      if (!buffer && fileRate && fileRate !== ctx.sampleRate) {
        try {
          // decodeAudioData detaches its input — keep the original for the fallback below.
          buffer = await new OfflineAudioContext(1, 1, fileRate).decodeAudioData(arrayBuffer.slice(0));
        } catch (e) {
          console.warn("[decode] native-rate decode failed — falling back to device rate", { fileRate, err: String(e && e.message || e) });
          buffer = null;
        }
      }
      if (!buffer) buffer = await ctx.decodeAudioData(arrayBuffer);
      return this._rememberDecodedAudio(cacheKey, buffer) || { buffer, peaks: computePeakLevels(buffer) };
    },

    _assignDecodedToTrack(track, decoded) {
      track.buffer = decoded.buffer;
      track.peaks = decoded.peaks.fine;
      track.peaksMedium = decoded.peaks.medium;
      track.peaksCoarse = decoded.peaks.coarse;
      track.peakAmp = maxAbsPeak(decoded.peaks.coarse);
      track.needsAudio = false;
      this._normalizeTrackLayout(track);
      if (track.sources && track.sources[0]) {
        track.sources[0].duration = decoded.buffer.duration;
        track.sources[0].sampleRate = decoded.buffer.sampleRate;
        track.sources[0].channels = decoded.buffer.numberOfChannels;
        track.sources[0].needsAudio = false;
        track.sources[0].filePath = track.filePath || track.sources[0].filePath || null;
        track.sources[0].fileName = track.fileName || track.sources[0].fileName || track.name || null;
      }
      // Stretch the lone clip to the freshly decoded PRIMARY audio — the untouched
      // "one clip == whole file" case, where the saved duration may be stale.
      // Guard on the clip actually BELONGING to the primary source: after a Consolidate
      // (or a non-contiguous Join) a track can legitimately hold exactly one clip at 0
      // that points at a CONSOLIDATED source. Rewriting that to sources[0] re-pointed the
      // clip at the original audio and stretched it to the original length, so reopening
      // showed the pre-consolidation clip and silently discarded the merge (v1.37.0 field
      // report: "재열기하면 원래 clip 1개만 남아있음").
      //
      // …and NOT when that lone clip is the EMPTY PLACEHOLDER deleteClip leaves behind. Emptying
      // a recording track keeps one zero-length clip at 0 pointing at the primary source ("keep
      // at least an empty placeholder clip"), which matches this guard exactly — so reopening
      // stretched that placeholder back over the whole recording and the deleted take returned,
      // audible, every single time (사용자 보고 2026-08-31: "삭제하고 재실행하면 예전에 녹음했던
      // 클립이 살아나 있음"). Save and import were both innocent; the clip was resurrected here,
      // at audio reconnect.
      //
      // The test is duration <= 0 AND clip-editable, not duration alone: a LEGACY stem whose
      // saved source duration is 0/unknown legitimately relies on this stretch, and stems are
      // not clip-editable, so they keep it. Only audioIn/bounce — the only tracks deleteClip
      // will act on — can own a deliberate empty placeholder.
      const primaryId = track.sources && track.sources[0] && track.sources[0].id;
      const lone = track.clips && track.clips.length === 1 ? track.clips[0] : null;
      const emptied = !!lone && !(lone.duration > 0) && this._clipEditable(track);
      if (lone && !emptied && lone.start === 0 && (!lone.sourceId || lone.sourceId === primaryId)) {
        track.clips[0] = this._normalizeClip({ ...lone, end: decoded.buffer.duration, duration: decoded.buffer.duration }, primaryId, decoded.buffer.duration);
      }
      track.audioRev = (track.audioRev || 0) + 1;
      track._stretchPreview = null;
      track._keyShiftPreview = null;
      // A reopened project may restore a moved/trimmed Audio In / Bounce layout. The
      // decoded audio above is the raw source; re-bake so t.buffer matches the clip
      // layout (timeline-indexed) exactly as it was during live editing (전략 B).
      // Trivial layouts (file tracks, un-edited recordings) keep the raw buffer.
      if (!this._isTrivialLayout(track)) this._ensureBaked(track);
      else track._layoutBaked = false;
    },

    async addFileBuffer(name, arrayBuffer, options = {}) {
      this.init();
      const cacheKey = this._decodedCacheKeyForBuffer(name, arrayBuffer, options);
      const decoded = await this._decodeAudio(arrayBuffer, cacheKey);
      const buffer = decoded.buffer;
      // v2.8.4 — 여기 있던 `isDemo` 갈래를 지웠다.
      //
      // v0.16.16 이 "5초 파일을 실어도 8초가 된다"를 고치려고 넣은 것인데, 🔴 **이미
      // 죽은 코드였다** — 아래에서 `this.duration = this._projectClipDuration()` 이 곧바로
      // 덮어쓰고, 그 함수가 `Math.max(DURATION, …)` 로 하한을 도로 씌웠다. 그래서 수정이
      // 있으나 마나였고 증상이 되살아나 있었다(B-Project-MinDuration).
      //
      // 이제 하한이 없으니 길이는 내용이 정한다. **데모 트랙 보존도 저절로 된다** —
      // 데모 버퍼가 16초이므로 `_projectClipDuration()` 이 그것을 그대로 센다.
      const filePath = options.filePath || null;
      const displayName = options.displayName || this._displayName(name);
      const reconnectTrackId = options.reconnectTrackId || null;
      const ph = this.tracks.find(t => t.needsAudio && (
        (reconnectTrackId && t.id === reconnectTrackId) ||
        (filePath && t.filePath === filePath)
      ));
      if (ph) {
        ph.fileName = ph.fileName || name;
        ph.filePath = filePath || ph.filePath || null;
        // Runtime-only absolute path for the native engine (it loads by path and can't
        // resolve the relative filePath a collected/reopened project stores). Not serialized
        // — exportProject whitelists fields, so the saved filePath stays relative/portable.
        if (options.absPath) ph._nativePath = options.absPath;
        ph._forceNativeTemp = !!options.forceNativeTemp;
        this._assignDecodedToTrack(ph, decoded);
        this._applyMix();
        this._startHotAddedTrack(ph);
        return ph;
      }
      // Reconnect mode (reconnectTrackId set) but no placeholder matched: the target track is
      // gone or was ALREADY reconnected (needsAudio cleared) — e.g. a reopen superseded a
      // still-running boot auto-restore reconnect, so two reconnect loops raced over the same
      // tracks. Materializing a track here is what duplicated the whole project on reopen.
      // Do nothing instead. Normal imports (no reconnectTrackId) still add a fresh track.
      if (reconnectTrackId) return null;
      const palette = ["#e8b04b", "#d98a55", "#9bbf7a", "#c98fb0", "#7fb0c4", "#cf6f5c"];
      const color = palette[this.tracks.length % palette.length];
      const t = this._addTrack({ name: displayName, type: "audio", color, buffer, peaks: decoded.peaks, fileName: name, filePath, params: options.params });
      t._forceNativeTemp = !!options.forceNativeTemp;
      this.duration = this._projectClipDuration();
      this._startHotAddedTrack(t);
      return t;
    },

    // Reload a NON-primary source's audio (a second/third Take) after a project reopen.
    // addFileBuffer/_assignDecodedToTrack only reconnect sources[0]; the extra Takes each
    // have their own recording WAV, so the reconnect flow calls this per source. We drop the
    // decoded buffer into _rawBuffers[sourceId], clear the source's needsAudio, and re-bake
    // so the active lane (which may BE this source) picks it up.
    async hydrateSource(trackId, sourceId, arrayBuffer, options = {}) {
      const track = this.tracks.find(t => t.id === trackId);
      if (!track) return null;
      const src = (track.sources || []).find(s => s.id === sourceId);
      if (!src) return null;
      const cacheKey = this._decodedCacheKeyForBuffer(src.fileName || track.name, arrayBuffer, { filePath: src.filePath });
      const decoded = await this._decodeAudio(arrayBuffer, cacheKey);
      track._rawBuffers = track._rawBuffers || {};
      track._rawBuffers[sourceId] = decoded.buffer;
      // 🔴 v2.11.4 — RE-RESOLVE the source after the await (the same trap persistConsolidated-
      // Sources fell into in v1.37.0). _normalizeTrackLayout rebuilds track.sources as fresh
      // COPIES on every serialize/snapshot — autosave alone runs it every 1.5 s — and decoding a
      // long take takes longer than that. Writing to `src` then lands on an orphan: the live
      // source stays needsAudio forever, the bridge's trackAudioReady never passes, and the
      // track is NEVER sent to the native engine. The web engine still plays it (the raw buffer
      // is keyed by id), so it sounds fine until the handover mutes the web output — then only
      // that track goes silent (user report 2026-09-30, Audio In 1, caught by the diagnostics).
      const liveTrack = this.tracks.find(t => t.id === trackId) || track;
      const live = (liveTrack.sources || []).find(s => s.id === sourceId) || src;
      live.needsAudio = false;
      live.duration = decoded.buffer.duration;
      live.sampleRate = decoded.buffer.sampleRate;
      live.channels = decoded.buffer.numberOfChannels;
      this._ensureBaked(track);
      this._applyMix();
      this._startHotAddedTrack(track);
      return track;
    },

    async addFile(file) {
      this.init();
      const cacheKey = this._decodedCacheKeyForFile(file);
      let decoded = cacheKey && this._decodedCache.get(cacheKey);
      if (!decoded) {
        const arr = await file.arrayBuffer();
        decoded = await this._decodeAudio(arr, cacheKey);
      }
      const buffer = decoded.buffer;
      const fileName = file.name;
      const name = this._displayName(fileName);
      const filePath = file.path || null;
      // v2.8.4 — 여기 있던 `isDemo` 갈래를 지웠다.
      //
      // v0.16.16 이 "5초 파일을 실어도 8초가 된다"를 고치려고 넣은 것인데, 🔴 **이미
      // 죽은 코드였다** — 아래에서 `this.duration = this._projectClipDuration()` 이 곧바로
      // 덮어쓰고, 그 함수가 `Math.max(DURATION, …)` 로 하한을 도로 씌웠다. 그래서 수정이
      // 있으나 마나였고 증상이 되살아나 있었다(B-Project-MinDuration).
      //
      // 이제 하한이 없으니 길이는 내용이 정한다. **데모 트랙 보존도 저절로 된다** —
      // 데모 버퍼가 16초이므로 `_projectClipDuration()` 이 그것을 그대로 센다.
      // Browser File objects usually do not expose absolute paths. Without an exact
      // path, keep imports as new tracks instead of guessing by file name.
      const ph = this.tracks.find(t => t.needsAudio && filePath && t.filePath === filePath);
      if (ph) {
        ph.fileName = ph.fileName || fileName;
        ph.filePath = filePath || ph.filePath || null;
        this._assignDecodedToTrack(ph, decoded);
        this._applyMix();
        this._startHotAddedTrack(ph);
        return ph;
      }
      const palette = ["#e8b04b", "#d98a55", "#9bbf7a", "#c98fb0", "#7fb0c4", "#cf6f5c"];
      const color = palette[this.tracks.length % palette.length];
      const t = this._addTrack({ name, type: "audio", color, buffer, peaks: decoded.peaks, fileName, filePath });
      this.duration = this._projectClipDuration();
      this._startHotAddedTrack(t);
      return t;
    },

    addBounceTrack(name, buffer, options = {}) {
      this.init();
      if (!buffer) throw new Error("Bounce buffer is empty.");
      const fileName = options.fileName || `${name || "Bounce"}.wav`;
      const filePath = options.filePath || null;
      const displayName = options.displayName || this._displayName(name || fileName) || "Bounce";
      const palette = ["#e8b04b", "#d98a55", "#9bbf7a", "#c98fb0", "#7fb0c4", "#cf6f5c"];
      const color = options.color || palette[this.tracks.length % palette.length];
      const sourceId = this._sourceId();
      const source = {
        id: sourceId,
        filePath,
        fileName,
        duration: buffer.duration,
        sampleRate: buffer.sampleRate,
        channels: buffer.numberOfChannels,
        needsAudio: false,
        sourceTrackIds: Array.isArray(options.sourceTrackIds) ? [...options.sourceTrackIds] : [],
      };
      const t = this._addTrack({
        name: displayName,
        type: "audio",
        color,
        buffer,
        peaks: computePeakLevels(buffer),
        fileName,
        filePath,
        kind: "bounce",
        lockedToZero: false,
        sources: [source],
        clips: [this._normalizeClip({ start: 0, end: buffer.duration, offset: 0 }, sourceId, buffer.duration)],
      });
      this.duration = this._projectClipDuration();
      this._startHotAddedTrack(t);
      return t;
    },

    // v2.6.0 — turn an imported FILE track into a clip-editable BOUNCE track.
    //
    // Why this is a field flip and not a render: Phase 1 gave EVERY track the
    // sources[]/clips[] shape, so an imported file ALREADY carries sources[0], one
    // full-length clip and a decoded buffer. The only thing holding it read-only is the
    // pair (kind:"file", lockedToZero:true) that _clipEditable() tests — flipping those two
    // IS the conversion. No re-decode, no new WAV on disk, no change to what you hear.
    //
    // The point of it: a bounce track's clip can be copied onto an Audio In track
    // (copyToTrackTargets filters on _clipEditable), which is how an imported vocal gets
    // somewhere it can be comped and pitch-edited. Before this, that took a detour.
    //
    // 📌 The track does NOT jump anywhere on screen: ui-kit's isFileGroupTrack counts
    // "file" AND "bounce", so it stays in the File Tracks group exactly where it was.
    convertTrackToBounce(trackId) {
      const track = this.tracks.find((t) => t.id === trackId);
      if (!track) return null;
      if (track.kind === "bounce") return track;            // already there — idempotent
      if (track.kind && track.kind !== "file") return null;  // audioIn is not convertible
      // 🔴 Refuse while the audio is still a placeholder. importProject hands out a silent
      // buffer + needsAudio until reconnect finishes; baking that in would register silence
      // as the raw source and the clip would be printed silent (the v2.4.8 / v2.5.1 shape).
      if (track.needsAudio) return null;
      const primary = track.sources && track.sources[0];
      if (primary && primary.needsAudio) return null;

      track.kind = "bounce";
      track.lockedToZero = false;
      // Restore the invariant the clip editor depends on: buffer time == timeline time.
      // An imported file is already trivial (one clip at 0, offset 0) so this takes the
      // _isTrivialLayout fast path — no re-render — but it also SEEDS _rawBuffers via
      // _captureRawBuffers, which every later edit, Analyze and De-noise then read.
      this._ensureBaked(track);
      this.duration = this._projectClipDuration();
      return track;
    },

    // Merge Tracks → a Bounce track that LANDS ON THE TIMELINE next to its sources. Unlike
    // Export, it must therefore be rendered at the ORIGINAL tempo and key (v1.46.0): with
    // Vari BPM / Vari Key on, renderMix's defaults would bake the stretch and the transposition
    // into the bounce, so it would be a different length and pitch than the tracks it sits
    // beside — and would be stretched a SECOND time during playback. Rule: timeline audio is
    // always original; Vari BPM/Key belong to realtime playback and Export only.
    //
    // v2.12.2 — the same rule, applied to everything AFTER the track sum. A bounce replaces
    // its sources and is then played through the master chain like any other track, so it
    // must be the PRE-master sum, exactly:
    //   • timelineBounce → renderMix skips master EQ / reverb / echo / ambience / saturation /
    //     widener / exciter / fades. Baked in, they were applied a second time on playback —
    //     and once more per level of a chained Merge (Merge of Merges).
    //   • normalize:false → no soft clipper. Stems sum past 0 dBFS as a matter of course
    //     (9 SUNO stems peaked at +7.2 dBFS); the clipper's curve ends at 0.976, so every
    //     sample over 1.0 was cut flat. The caller writes the result as 32-bit float WAV,
    //     which keeps those samples. Headroom is the master's job (Master Volume, native
    //     Export limiter), not the bounce's.
    //   • no leading-silence trim (renderMix's Export-only polish): it shifts the content
    //     up to 50 ms EARLIER whenever the selected tracks open with silence, i.e. the
    //     bounce would no longer line up with the tracks it replaces.
    // All three are forced after ...options for the same reason as applyTempo/applyKey.
    async mergeTracks(trackIds, onProgress, options = {}) {
      const ids = Array.isArray(trackIds) ? trackIds.filter(Boolean) : [];
      if (ids.length < 2) throw new Error("Select at least two tracks to merge.");
      return this.renderMix(onProgress, {
        ...options,
        applyTempo: false, applyKey: false,   // not overridable by callers: see above
        timelineBounce: true, normalize: false,
        trackIds: ids, forceLocal: true,
      });
    },

    _anySolo() { return this.tracks.some((t) => t.params.solo && !t.needsAudio && t.buffer); },

    addDemoTracks() {
      this.init();
      TRACK_DEFS.forEach((def) => {
        const buffer = renderMono(ctx, (ch, sr) => def.synth(ch, sr));
        this._addTrack({ name: def.name, type: def.type, color: def.color, buffer, isDemo: true, params: { volume: 0.5 } });
      });
      this._spectrum = null; this._specCache = {};
    },
    clearTracks() {
      this.stop();
      this.tracks.length = 0;
      this.duration = PROJECT_MIN_SEC;
      this.loopRange = null;
      this.repeatPlayEnabled = false;
      this._spectrum = null; this._specCache = {};
      this.tempo = { projectBpm: null, playbackBpm: null, variBpm: false, key: null, keyShift: 0, variKey: false, detectedKey: null };
      this._renderCacheKey = null;
      this._renderCacheBuffer = null;
      this._stretchPreviewPreparing = false;
      clearTimeout(this._tempoRestartTimer);
      this._tempoRestartTimer = null;
      this.master = { volume: 0.9, bands: [0, 0, 0, 0, 0, 0, 0, 0, 0], reverb: 0, echo: 0, reverbStored: 0.4, echoStored: 0.35, widener: 0.0, saturation: 0.0, exciter: 0.0, fadeIn: 0.0, fadeOut: 0.0, room: 'none', roomParams: { ...ROOM_PRESETS.none } };
      if (ctx) {
        ramp(masterVol.gain, 0.9);
        ramp(mRevSend.gain, 0);
        ramp(mEchoSend.gain, 0);
        if (ambConv) { ambConv.buffer = makeRoomIR(ctx, ROOM_PRESETS.none); ramp(ambSend.gain, 0); }
        ramp(mSatWet.gain, 0);
        ramp(mSatDry.gain, 1.0);
        ramp(mExcWet.gain, 0);
        const wInit = 1.0;
        ramp(mWidLL.gain, 0.5 * (1.0 + wInit));
        ramp(mWidRR.gain, 0.5 * (1.0 + wInit));
        ramp(mWidRL.gain, 0.5 * (1.0 - wInit));
        ramp(mWidLR.gain, 0.5 * (1.0 - wInit));
        if (masterFade) {
          try {
            masterFade.gain.cancelScheduledValues(ctx.currentTime);
            masterFade.gain.setValueAtTime(1.0, ctx.currentTime);
          } catch (e) {}
        }
        for (let i = 0; i < EQ_FREQS.length; i++) {
          if (eqNodes[i]) ramp(eqNodes[i].gain, 0);
        }
      }
    },
    // Remove every audio track but PRESERVE all project-wide (master) settings —
    // master volume, reverb/echo, ambience/room, EQ, widener/saturation/exciter,
    // fades. Track-scoped settings (pan, per-track volume gain, etc.) disappear
    // with their tracks, as intended. Used by the Edit ▸ "Delete all tracks"
    // action so the user can swap in different stems while keeping the effect
    // chain. Tempo is reset to the uninitialised state to match an empty project
    // (the incoming stems will define a new tempo), mirroring removeTrack().
    clearTracksKeepMaster() {
      this.stop();
      this.tracks.length = 0;
      this.duration = PROJECT_MIN_SEC;
      this.loopRange = null;
      this.repeatPlayEnabled = false;
      this._spectrum = null; this._specCache = {};
      this.tempo = { projectBpm: null, playbackBpm: null, variBpm: false, key: null, keyShift: 0, variKey: false, detectedKey: null };
      this._renderCacheKey = null;
      this._renderCacheBuffer = null;
      this._stretchPreviewPreparing = false;
      clearTimeout(this._tempoRestartTimer);
      this._tempoRestartTimer = null;
      // NB: this.master and the master audio nodes are deliberately left untouched.
    },

    _applyMix() {
      const anySolo = this._anySolo();
      this.tracks.forEach((t) => {
        const p = t.params;
        const audible = p.mute ? 0 : (anySolo && !p.solo ? 0 : 1);
        const g = audible * p.volume;
        ramp(t.nodes.fader.gain, g);
        ramp(t.nodes.panner.pan ? null : null, 0); // noop guard
        try { t.nodes.panner.pan.value = p.pan; } catch (e) {}
        ramp(t.nodes.reverbSend.gain, p.reverb);
        ramp(t.nodes.echoSend.gain, p.echo);
      });
    },

    setTrackParam(id, key, val) {
      const t = this.tracks.find((x) => x.id === id);
      if (!t) return;
      if (typeof key === "string" && key.startsWith("vocal")) {
        this._setVocalFxParam(t, key, val);
        return;
      }
      if ((key === "solo" || key === "mute" || key === "bpmSource") && t.needsAudio) {
        t.params[key] = false;
        this._applyMix();
        return;
      }
      if (key === "bpmSource" && val) {
        this.tracks.forEach((track) => {
          if (track.id !== id) track.params.bpmSource = false;
        });
      }
      t.params[key] = val;
      // Solo/Mute are mutually exclusive on the same track
      if (key === "solo" && val) t.params.mute = false;
      else if (key === "mute" && val) t.params.solo = false;
      this._applyMix();
      if (key === "autoOn" || key === "automation") {
        // Coalesce rapid edits (e.g. dragging an automation point) so we don't
        // re-schedule every track × every loop on each mousemove.
        if (this.isPlaying) this._scheduleAutomationSoon();
      }
    },

    clearAllMuteSolo() {
      this.tracks.forEach((t) => {
        t.params.solo = false;
        t.params.mute = false;
      });
      this._applyMix();
    },

    _normalizeBpm(bpm) {
      if (bpm == null || bpm === "") return null;
      const n = Number(bpm);
      if (!Number.isFinite(n)) return null;
      return Math.max(20, Math.min(300, Math.round(n)));
    },

    setProjectBpm(bpm) {
      const next = this._normalizeBpm(bpm);
      if (!next) return false;
      this.tempo.projectBpm = next;
      if (!this.tempo.playbackBpm) this.tempo.playbackBpm = next;
      this._restartPlaybackForTempo();
      this._emit();
      return true;
    },

    setPlaybackBpm(bpm) {
      if (!this.tempo.projectBpm) return false;
      const next = this._normalizeBpm(bpm);
      if (!next) return false;
      this.tempo.playbackBpm = next;
      this._restartPlaybackForTempo();
      this._emit();
      return true;
    },

    adjustPlaybackBpm(delta) {
      const base = this.tempo.playbackBpm || this.tempo.projectBpm;
      if (!base) return false;
      return this.setPlaybackBpm(base + delta);
    },

    // Vari BPM 모드 on/off. on이면 재생 BPM 비율로 곡 전체 속도를 조정한다.
    //
    // v1.46.0 — Project BPM이 아직 측정되지 않았으면(표시기 `---`) 켜지지 않는다. 웹 엔진은
    // _projectRate()가 1을 돌려주므로 무해했지만, 네이티브 엔진은 "미측정"을 표현할 수 없어
    // (기본 120/120) 직전 프로젝트의 비율이 남아 있으면 그대로 적용해 버렸다. 여기서 막으면
    // 메뉴·복원·단축키 등 모든 진입점이 한 번에 안전해진다. 반환값 false = 켜지지 않음.
    setVariBpm(on) {
      if (on && !this.tempo.projectBpm) return false;
      this.tempo.variBpm = !!on;
      this._restartPlaybackForTempo();
      this._emit();
      return this.tempo.variBpm;
    },

    setVariKey(on) {
      this.tempo.variKey = !!on;
      this._restartPlaybackForKey();
      this._emit();
      return this.tempo.variKey;
    },

    getBpmSourceTrack() {
      return this.tracks.find((t) => t.params && t.params.bpmSource) || null;
    },

    detectBpmFromTrack(id) {
      const t = this.tracks.find((x) => x.id === id);
      if (!t || !t.buffer || t.needsAudio) return null;
      const bpm = estimateBpm(t.buffer);
      if (!bpm) return null;
      // 옥타브(2배) 오검출 보정: 결과가 180 이상으로 의심스러우면 곡 앞 1/3의
      // 중간 지점(len/6)에서 한 번 더 검출한다. 그 값이 충분히 낮으면(≈절반)
      // 처음 값의 1/2을 결과로 본다.
      if (bpm >= 180) {
        const frontCenter = Math.floor((t.buffer.length || 0) / 6); // 앞 1/3의 중간
        const frontBpm = estimateBpm(t.buffer, frontCenter);
        if (frontBpm && frontBpm < bpm * 0.75) {
          return Math.max(BPM_MIN, Math.min(BPM_MAX, Math.round(bpm / 2)));
        }
      }
      return bpm;
    },

    detectKeyFromTrack(id) {
      const t = this.tracks.find((x) => x.id === id);
      if (!t || !t.buffer || t.needsAudio) return null;
      return estimateKey(t.buffer);
    },

    // 키 검출은 BPM 소스 트랙 선택과 무관하게, 오디오가 있고 mute가 아닌 모든
    // 트랙의 화성 내용을 신뢰도 가중으로 합산해 추정한다. (mute 트랙은 제외)
    detectKeyFromAllTracks() {
      const included = [];
      const excluded = [];
      const anySolo = this._anySolo();
      this.tracks.forEach((t, i) => {
        const name = (t && (t.name || t.fileName || t.id)) || `Track ${i + 1}`;
        const p = t && t.params ? t.params : {};
        if (!t || !t.buffer) {
          excluded.push(`${name} (no audio)`);
        } else if (t.needsAudio) {
          excluded.push(`${name} (needs audio)`);
        } else if (p.mute) {
          excluded.push(`${name} (muted)`);
        } else if (anySolo && !p.solo) {
          excluded.push(`${name} (solo-muted)`);
        } else {
          included.push(t);
        }
      });
      console.log("[KeyDetection] Included tracks:", included.map((t) => t.name || t.fileName || t.id));
      console.log("[KeyDetection] Excluded tracks:", excluded);
      const buffers = included.map((t) => t.buffer);
      const labels = included.map((t) => t.name || t.fileName || t.id);
      if (!buffers.length) return null;
      return estimateKeyFromBuffers(buffers, labels);
    },

    // Restore keyShift for save/undo compat: use the stored integer when present,
    // otherwise derive it from detectedKey -> key, else 0.
    _resolveKeyShift(rawTempo, detectedKey, key) {
      if (rawTempo && rawTempo.keyShift != null) return this._normalizeKeyShift(rawTempo.keyShift);
      if (detectedKey && key) return this._normalizeKeyShift(semitoneDiff(detectedKey, key));
      return 0;
    },

    // Clamp a key-shift to an integer in -6..+6. Non-numeric → 0.
    _normalizeKeyShift(value) {
      const n = Math.round(Number(value));
      if (!Number.isFinite(n)) return 0;
      return Math.max(-6, Math.min(6, n));
    },

    // The semitone amount actually applied to audio: only when Vari Key is on and
    // an original key was detected. Otherwise 0 (play/export at original pitch).
    _keyShiftSemitones() {
      if (!this.tempo.variKey || !this.tempo.detectedKey) return 0;
      return this._normalizeKeyShift(this.tempo.keyShift);
    },

    // Primary entry point: store the semitone offset, recompute the applied key
    // string from the detected key, and (if transposing during playback) restart
    // with the same debounce as a tempo change.
    setKeyShift(semitones) {
      const next = this._normalizeKeyShift(semitones);
      this.tempo.keyShift = next;
      this.tempo.key = this.tempo.detectedKey ? shiftKeyString(this.tempo.detectedKey, next) : null;
      this._restartPlaybackForKey();
      this._emit();
      return this.tempo.keyShift;
    },

    // Kept for external/back-compat callers. Stores the applied key string but also
    // derives keyShift from the detected key so the integer stays the source of truth.
    setKey(key) {
      this.tempo.key = key || null;
      if (this.tempo.detectedKey && key) {
        this.tempo.keyShift = this._normalizeKeyShift(semitoneDiff(this.tempo.detectedKey, key));
      } else if (!key) {
        this.tempo.keyShift = 0;
      }
      this._emit();
      return this.tempo.key;
    },
    setDetectedKey(key) {
      this.tempo.detectedKey = key || null;
      // A new original key invalidates the previous transposition (per spec: reset).
      this.tempo.keyShift = 0;
      this.tempo.key = null;
      this._emit();
      return this.tempo.detectedKey;
    },

    _projectRate() {
      // Vari BPM 스위치가 꺼져 있으면 재생 BPM으로 곡 속도를 조정하지 않는다.
      if (!this.tempo.variBpm) return 1;
      const project = this.tempo.projectBpm;
      const playback = this.tempo.playbackBpm || project;
      if (!project || !playback) return 1;
      return Math.max(0.25, Math.min(4, playback / project));
    },

    _trackPlaybackRate() {
      // All tracks share the global tempo ratio (Playback BPM / Project BPM).
      return this._projectRate();
    },

    _shouldUseRealtimeStretch(rate = this._projectRate()) {
      return this.tempo.variBpm && Math.abs(rate - 1) > 0.001;
    },

    _stretchPreviewKey(track, rate) {
      const b = track && track.buffer;
      if (!b) return "";
      return [
        track.id,
        track.audioRev || 0,
        b.sampleRate || 0,
        b.numberOfChannels || 0,
        b.length || 0,
        Math.round(rate * 1000000),
      ].join(":");
    },

    async _prepareRealtimeStretch(rate = this._projectRate()) {
      if (!this._shouldUseRealtimeStretch(rate)) return false;
      this.init();
      this._stretchPreviewPreparing = true;
      this._emit();
      await waitForPaint();
      try {
        for (const t of this.tracks) {
          if (!t || !t.buffer || t.needsAudio) continue;
          const key = this._stretchPreviewKey(t, rate);
          if (t._stretchPreview && t._stretchPreview.key === key && t._stretchPreview.buffer) continue;
          await new Promise((resolve) => setTimeout(resolve, 0));
          const targetLength = Math.max(1, Math.ceil(t.buffer.length / rate));
          t._stretchPreview = {
            key,
            rate,
            buffer: timeStretchBuffer(ctx, t.buffer, rate, targetLength),
          };
        }
        return true;
      } finally {
        this._stretchPreviewPreparing = false;
        this._stretchPreviewDoneSeq = (this._stretchPreviewDoneSeq || 0) + 1;
        this._emit();
      }
    },

    // Semitones to pitch-shift for the WebAudio fallback PLAYBACK path. Only when the
    // web engine is the audible output (native disconnected → not muted): when native
    // is connected the web engine is silenced, so baking would be wasted work.
    _fallbackKeyShiftSemis() {
      if (this._outputMuted) return 0;
      if (!this.tempo.variKey || !this.tempo.detectedKey) return 0;
      return this._normalizeKeyShift(this.tempo.keyShift);
    },

    // Semitones for the EXPORT (offline render) path. Not gated on _outputMuted — an
    // export that falls back to the web renderer must apply the shift even while the
    // native engine is connected (it's the web render that produces the file).
    _exportKeyShiftSemis() {
      if (!this.tempo.variKey || !this.tempo.detectedKey) return 0;
      return this._normalizeKeyShift(this.tempo.keyShift);
    },

    // Pre-bake pitch-shifted buffers for the current key shift (async, yielding between
    // tracks so the UI can paint a "preparing" spinner). Bakes on top of the BPM
    // stretch preview when Vari BPM is also active, so the two combine.
    async _prepareKeyShift(rate = this._projectRate()) {
      const semis = this._fallbackKeyShiftSemis();
      if (semis === 0) return false;
      this.init();
      this._stretchPreviewPreparing = true;
      this._emit();
      await waitForPaint();
      try {
        for (const t of this.tracks) {
          if (!t || !t.buffer || t.needsAudio) continue;
          let base = t.buffer;
          if (this._shouldUseRealtimeStretch(rate)) {
            const pv = t._stretchPreview;
            if (pv && pv.rate === rate && pv.buffer) base = pv.buffer;
          }
          const kp = t._keyShiftPreview;
          if (kp && kp.semis === semis && kp.base === base && kp.buffer) continue;
          await new Promise((resolve) => setTimeout(resolve, 0));
          t._keyShiftPreview = { semis, base, buffer: pitchShiftBuffer(ctx, base, semis) };
        }
        return true;
      } finally {
        this._stretchPreviewPreparing = false;
        this._stretchPreviewDoneSeq = (this._stretchPreviewDoneSeq || 0) + 1;
        this._emit();
      }
    },

    _playbackBufferForTrack(track, rate = this._projectRate()) {
      let base = track.buffer;
      if (this._shouldUseRealtimeStretch(rate)) {
        const preview = track._stretchPreview;
        if (preview && preview.rate === rate && preview.buffer) base = preview.buffer;
      }
      const semis = this._fallbackKeyShiftSemis();
      if (semis !== 0) {
        const kp = track._keyShiftPreview;
        // Pitch shift preserves length, so the keyShift preview shares its base's
        // duration → _sourceOffsetForTrack math is unchanged.
        if (kp && kp.semis === semis && kp.base === base && kp.buffer) return kp.buffer;
      }
      return base;
    },

    _sourceOffsetForTrack(track, sourceBuffer, rate = this._projectRate()) {
      const offset = Math.max(0, this._offset || 0);
      if (!sourceBuffer || !sourceBuffer.duration) return 0;
      if (sourceBuffer !== track.buffer && this._shouldUseRealtimeStretch(rate)) {
        return Math.min(sourceBuffer.duration - 0.001, (offset / rate) % sourceBuffer.duration);
      }
      return offset % sourceBuffer.duration;
    },

    // Join a file that finished decoding while transport is already running.
    // During section Repeat it joins immediately too; the existing common seek at
    // the next loopRange.start then removes any residual sub-block alignment error.
    _startHotAddedTrack(track) {
      if (!ctx || !this.isPlaying || !track || !track.buffer || track.needsAudio) return;

      if (track._liveSource) {
        try { track._liveSource.stop(); } catch (e) {}
        const oldIndex = this._sources.indexOf(track._liveSource);
        if (oldIndex >= 0) this._sources.splice(oldIndex, 1);
        track._liveSource = null;
      }

      const rate = this._activePlaybackRate();
      const startAt = ctx.currentTime + 0.01;
      const projectPosition = this._projectPositionAt(startAt, rate);
      const sourceBuffer = this._playbackBufferForTrack(track, rate);
      if (!sourceBuffer || !sourceBuffer.duration) return;

      const src = ctx.createBufferSource();
      const joinGain = ctx.createGain();
      src.buffer = sourceBuffer;
      const usingStretchPreview = sourceBuffer !== track.buffer && this._shouldUseRealtimeStretch(rate);
      try { src.playbackRate.value = usingStretchPreview ? 1 : rate; } catch (e) {}
      src.connect(joinGain);
      joinGain.connect(track.nodes.fxIn);
      joinGain.gain.setValueAtTime(0, startAt);
      joinGain.gain.linearRampToValueAtTime(1, startAt + 0.008);

      const sourceOffset = usingStretchPreview
        ? (projectPosition / rate) % sourceBuffer.duration
        : projectPosition % sourceBuffer.duration;
      src.start(startAt, Math.max(0, Math.min(sourceBuffer.duration - 0.001, sourceOffset)));
      track._liveSource = src;
      this._sources.push(src);
      this._scheduleAutomation();
    },

    _scheduleRealtimeStretchRestart(oldRate, nextRate) {
      clearTimeout(this._tempoRestartTimer);
      this._stretchPreviewPreparing = true;
      this._emit();
      this._tempoRestartTimer = setTimeout(() => {
        this._tempoRestartTimer = null;
        if (!ctx || !this.isPlaying) {
          this._stretchPreviewPreparing = false;
          this._stretchPreviewDoneSeq = (this._stretchPreviewDoneSeq || 0) + 1;
          this._emit();
          return;
        }
        const raw = this._projectPositionAt(ctx.currentTime, oldRate);
        const pos = this.loopEnabled ? raw % this.duration : Math.min(raw, this.duration);
        this._offset = pos;
        this._stopSources();
        this.isPlaying = false;
        this.play({ skipFade: true });
      }, 500);
    },

    _activePlaybackRate() {
      const rate = this.isPlaying ? this._appliedRate : this._projectRate();
      return Number.isFinite(rate) && rate > 0 ? rate : 1;
    },

    _projectPositionAt(audioTime, rate = this._activePlaybackRate()) {
      return this._offset + (audioTime - this._startTime) * rate;
    },

    _renderCacheSignature(sampleRate, normalize, renderRate, preservePitch) {
      return JSON.stringify({
        sampleRate,
        normalize: normalize !== false,
        renderRate,
        preservePitch: !!preservePitch,
        duration: this.duration,
        tempo: this.tempo,
        master: { ...this.master, volume: 1 },
        tracks: this.tracks.map((t) => ({
          id: t.id,
          name: t.name,
          type: t.type,
          kind: t.kind || "file",
          lockedToZero: t.lockedToZero !== undefined ? !!t.lockedToZero : true,
          fileName: t.fileName || null,
          filePath: t.filePath || null,
          isDemo: !!t.isDemo,
          needsAudio: !!t.needsAudio,
          sources: this._serializedSources(t),
          buffer: t.buffer ? {
            duration: t.buffer.duration,
            sampleRate: t.buffer.sampleRate,
            channels: t.buffer.numberOfChannels,
            length: t.buffer.length,
          } : null,
          params: t.params,
          clips: this._serializedClips(t),
          takes: Array.isArray(t.takes) ? t.takes : [],
          activeTakeId: t.activeTakeId || null,
          comp: Array.isArray(t.comp) && t.comp.length ? t.comp.map(s => ({ ...s })) : null,
        })),
      });
    },

    _restartPlaybackForTempo() {
      if (!ctx || !this.isPlaying) return;
      // 실제 적용되는 재생 rate가 바뀌지 않으면 재시작하지 않는다.
      // (예: Vari BPM이 OFF인 상태에서 재생 BPM 값만 스크롤로 바꿀 때 → rate는 계속 1이므로
      //  소스를 재시작할 필요가 없고, 재시작하면 오히려 클릭/글리치가 발생함.)
      const oldRate = this._activePlaybackRate();
      const nextRate = this._projectRate();
      if (nextRate === oldRate) {
        clearTimeout(this._tempoRestartTimer);
        this._tempoRestartTimer = null;
        this._stretchPreviewPreparing = false;
        return;
      }
      if (this._shouldUseRealtimeStretch(nextRate)) {
        this._scheduleRealtimeStretchRestart(oldRate, nextRate);
        return;
      }
      clearTimeout(this._tempoRestartTimer);
      this._tempoRestartTimer = null;
      this._stretchPreviewPreparing = false;
      const raw = this._projectPositionAt(ctx.currentTime, oldRate);
      const pos = this.loopEnabled ? raw % this.duration : Math.min(raw, this.duration);
      this._offset = pos;
      this._stopSources();
      this.isPlaying = false;
      this.play({ skipFade: true });
    },

    // Re-bake + restart playback after a key change, debounced like the tempo restart.
    // No-op when the native engine is the audible output (web muted) — there the native
    // engine applies the pitch shift live and no web re-bake is needed.
    _restartPlaybackForKey() {
      if (!ctx || !this.isPlaying || this._outputMuted) return;
      clearTimeout(this._keyRestartTimer);
      this._stretchPreviewPreparing = true;
      this._emit();
      this._keyRestartTimer = setTimeout(async () => {
        this._keyRestartTimer = null;
        if (!ctx || !this.isPlaying) {
          this._stretchPreviewPreparing = false;
          this._stretchPreviewDoneSeq = (this._stretchPreviewDoneSeq || 0) + 1;
          this._emit();
          return;
        }
        const pos = this.getPlayhead();
        this._offset = this.loopEnabled ? (pos % this.duration) : Math.min(pos, this.duration);
        this._stopSources();
        this.isPlaying = false;
        await this.play({ skipFade: true });
      }, 250);
    },

    setMaster(key, val) {
      this.master[key] = val;
      if (!ctx) return;
      // While the Output FX EFFECT bypass is active, effect keys only update state —
      // the nodes stay neutral until the bypass is lifted (volume/fades pass through).
      if (this.masterFxBypassed && (key === "reverb" || key === "echo" || key === "widener" || key === "saturation" || key === "exciter")) return;
      if (key === "volume") ramp(masterVol.gain, val);
      if (key === "reverb") ramp(mRevSend.gain, val);
      if (key === "echo") ramp(mEchoSend.gain, val);
      if (key === "widener") {
        const w = 1.0 + val * 1.5;
        ramp(mWidLL.gain, 0.5 * (1.0 + w));
        ramp(mWidRR.gain, 0.5 * (1.0 + w));
        ramp(mWidRL.gain, 0.5 * (1.0 - w));
        ramp(mWidLR.gain, 0.5 * (1.0 - w));
      }
      if (key === "saturation") {
        ramp(mSatWet.gain, val * 0.8);
        ramp(mSatDry.gain, 1.0 - val * 0.4);
      }
      if (key === "exciter") {
        ramp(mExcWet.gain, val * 0.5);
      }
      if ((key === "fadeIn" || key === "fadeOut") && this.isPlaying) this._scheduleFade();
    },

    setLoopRange(range) {
      this.loopRange = range;
      this._emit();
    },

    // Accept a loop range only if it is usable on THIS project: finite, non-empty, and
    // inside the current duration. Guards a hand-edited/older .focus and a project whose
    // duration shrank since it was saved (a region past the end would draw off-timeline
    // and arm the native loop at an unreachable boundary). Call after `duration` is set.
    _sanitizeLoopRange(range) {
      if (!range) return null;
      const start = Number(range.start);
      const end = Number(range.end);
      if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
      const s = Math.max(0, Math.min(start, this.duration));
      const e = Math.max(0, Math.min(end, this.duration));
      return e > s ? { start: s, end: e } : null;
    },

    setRepeatPlayEnabled(on) {
      const on2 = !!on;
      // Read the true playhead before enabling — mirrors the bridge; snap into the
      // loop whenever the playhead is outside it, in both playing and stopped states.
      const phBefore = this.getPlayhead();
      this.repeatPlayEnabled = on2;
      if (on2 && this.loopRange &&
          (phBefore < this.loopRange.start || phBefore > this.loopRange.end)) {
        this.seek(this.loopRange.start);
      }
      this._emit();
    },

    // Ambience (Sound Environment / room type) — the dedicated bus IR + wet send
    // are driven by `master.roomParams` (effective spec). Reflected in realtime
    // and Export (both share makeRoomIR + roomParams).
    _applyRoom() {
      if (!ctx || !ambConv) return;
      const spec = this.master.roomParams || ROOM_PRESETS.none;
      ambConv.buffer = makeRoomIR(ctx, spec);
      ramp(ambSend.gain, this.masterFxBypassed ? 0 : spec.wet);
    },
    // Select a named preset — resets fine-tune params to that preset's values.
    setRoom(key) {
      const room = ROOM_PRESETS[key] ? key : 'none';
      this.master.room = room;
      this.master.roomParams = { ...ROOM_PRESETS[room] };
      this._applyRoom();
    },
    // Fine-tune a single ambience parameter (Mix/Pre-delay/Decay/Damping/Width).
    // Marks the room as 'custom'. `wet` only re-ramps the send (cheap); other
    // params rebuild the IR.
    setRoomParam(k, v) {
      const base = this.master.roomParams || ROOM_PRESETS[this.master.room] || ROOM_PRESETS.none;
      this.master.roomParams = { ...base, [k]: v };
      this.master.room = 'custom';
      if (!ctx || !ambConv) return;
      if (k === 'wet') ramp(ambSend.gain, this.masterFxBypassed ? 0 : v);
      else this._applyRoom();
    },

    // Temporary master-FX bypass (Output FX track's EFFECT button, for A/B
    // comparison). Silences every master effect at the NODE level — EQ bands,
    // reverb, delay(echo), widener, saturation, exciter, ambience wet — WITHOUT
    // touching this.master, so project data / undo / the mixer UI keep the real
    // values and lifting the bypass restores the exact sound. Master volume,
    // fades and Spatial Field are not effects and stay active. Offline export
    // (renderMix) builds its own graph from this.master, so it is unaffected.
    masterFxBypassed: false,
    setMasterFxBypass(bypassed) {
      this.masterFxBypassed = !!bypassed;
      this._applyMasterFxNodes();
      this._emit();
    },
    _applyMasterFxNodes() {
      if (!ctx) return;
      const byp = this.masterFxBypassed;
      const m = this.master;
      ramp(mRevSend.gain, byp ? 0 : m.reverb);
      ramp(mEchoSend.gain, byp ? 0 : m.echo);
      const w = 1.0 + (byp ? 0 : m.widener) * 1.5;
      ramp(mWidLL.gain, 0.5 * (1.0 + w));
      ramp(mWidRR.gain, 0.5 * (1.0 + w));
      ramp(mWidRL.gain, 0.5 * (1.0 - w));
      ramp(mWidLR.gain, 0.5 * (1.0 - w));
      const sat = byp ? 0 : m.saturation;
      ramp(mSatWet.gain, sat * 0.8);
      ramp(mSatDry.gain, 1.0 - sat * 0.4);
      ramp(mExcWet.gain, (byp ? 0 : m.exciter) * 0.5);
      for (let i = 0; i < EQ_FREQS.length; i++) {
        if (eqNodes[i]) ramp(eqNodes[i].gain, byp ? 0 : (m.bands[i] || 0));
      }
      if (ambSend) {
        const spec = m.roomParams || ROOM_PRESETS[m.room] || ROOM_PRESETS.none;
        ramp(ambSend.gain, byp ? 0 : (spec.wet || 0));
      }
    },

    setMasterBand(i, db) {
      this.master.bands[i] = db;
      if (eqNodes[i] && !this.masterFxBypassed) ramp(eqNodes[i].gain, db);
      this.master.eqPreset = null; // manual band edit → custom (no named preset)
    },
    setMasterGroup(group, db) { // 0=low 1=mid 2=high
      for (let i = group * 3; i < group * 3 + 3; i++) this.setMasterBand(i, db);
    },
    setMasterBands(arr) { // apply all 9 bands at once (e.g. a preset)
      for (let i = 0; i < EQ_FREQS.length; i++) this.setMasterBand(i, arr[i] || 0);
    },
    applyEQPreset(name) {
      const p = EQ_PRESETS[name];
      if (p) this.setMasterBands(p); // clears eqPreset via setMasterBand…
      this.master.eqPreset = (name === 'Flat') ? null : name; // …then tag the named preset (Flat/Reset = none)
    },
    getMasterGroup(group) {
      const b = this.master.bands;
      return (b[group * 3] + b[group * 3 + 1] + b[group * 3 + 2]) / 3;
    },

    exportProject(projectName) {
      return {
        version: "0.12",
        schemaVersion: PROJECT_SCHEMA_VERSION,
        projectName,
        duration: this.duration,
        // The Repeat region travels with the project. Only the region — Repeat itself
        // is deliberately NOT persisted; see importProject.
        loopRange: this.loopRange
          ? { start: this.loopRange.start, end: this.loopRange.end }
          : null,
        tempo: { ...this.tempo },
        master: { ...this.master, bands: [...this.master.bands] },
        tracks: this.tracks.map(t => ({
          id: t.id,
          name: t.name,
          type: t.type,
          kind: t.kind || "file",
          lockedToZero: t.lockedToZero !== undefined ? !!t.lockedToZero : true,
          color: t.color,
          isDemo: !!t.isDemo,
          fileName: t.fileName || null,
          filePath: t.filePath || null,
          // v2.11.2 — 쓰이지 않는 소스는 파일에 적지 않는다(liveSourceIds). 메모리의 목록은
          // 그대로 두므로 Undo 는 영향이 없다.
          sources: (() => {
            const clips = this._serializedClips(t);
            const live = liveSourceIds(t.sources, clips);
            return this._serializedSources(t).filter(s => live.has(s.id));
          })(),
          params: {
            ...t.params,
            automation: t.params.automation.map(p => ({ ...p })),
          },
          clips: this._serializedClips(t),
          takes: Array.isArray(t.takes) ? t.takes.map(take => ({ ...take })) : [],
          activeTakeId: t.activeTakeId || null,
          comp: Array.isArray(t.comp) && t.comp.length ? t.comp.map(s => ({ ...s })) : null,
        })),
      };
    },

    getSnapshot() {
      return {
        duration: this.duration,
        master: {
          volume: this.master.volume,
          reverb: this.master.reverb,
          echo: this.master.echo,
          fadeIn: this.master.fadeIn,
          fadeOut: this.master.fadeOut,
          room: this.master.room,
          roomParams: { ...this.master.roomParams },
        },
        eqBands: [...this.master.bands],
        tempo: { ...this.tempo },
        tracks: this.tracks.map(t => ({
          id: t.id,
          name: t.name,
          type: t.type,
          color: t.color,
          kind: t.kind || "file",
          lockedToZero: t.lockedToZero !== undefined ? !!t.lockedToZero : true,
          isDemo: !!t.isDemo,
          fileName: t.fileName || null,
          filePath: t.filePath || null,
          needsAudio: !!t.needsAudio,
          // Store the RAW source buffer, never the baked (timeline-indexed, truncated)
          // one. Otherwise an undo/redo could reinstate a baked buffer as the track's
          // "raw", and clips whose sourceOffset lies past its (shorter) end would vanish
          // on the next re-bake. _rawBufferForSource returns the raw when baked, else t.buffer.
          buffer: (this._rawBufferForSource(t, t.sources && t.sources[0] && t.sources[0].id) || t.buffer) || null,
          // Every source's raw buffer, by id (kept by reference — undo stack is in-memory).
          // Needed so non-primary Takes' audio survives undo/redo, not just the primary's.
          rawBuffers: t._rawBuffers ? { ...t._rawBuffers } : null,
          sources: this._serializedSources(t),
          // vocalFx is a NESTED object mutated in place by _setVocalFxParam; a shallow
          // {...params} would share its reference so an edit corrupts this snapshot →
          // undo could not revert vocal FX. Deep-copy it (small plain object).
          params: { ...t.params, automation: t.params.automation.map(p => ({ ...p })),
            vocalFx: t.params.vocalFx ? JSON.parse(JSON.stringify(t.params.vocalFx)) : undefined },
          clips: this._serializedClips(t),
          takes: Array.isArray(t.takes) ? t.takes.map(take => ({ ...take })) : [],
          activeTakeId: t.activeTakeId || null,
          comp: Array.isArray(t.comp) && t.comp.length ? t.comp.map(s => ({ ...s })) : null,
        })),
      };
    },

    applySnapshot(snap) {
      if (snap.master) {
        this.setMaster("volume", snap.master.volume ?? this.master.volume);
        this.setMaster("reverb", snap.master.reverb ?? this.master.reverb);
        this.setMaster("echo", snap.master.echo ?? this.master.echo);
        this.setMaster("fadeIn", snap.master.fadeIn ?? this.master.fadeIn);
        this.setMaster("fadeOut", snap.master.fadeOut ?? this.master.fadeOut);
        if (snap.master.roomParams) {
          this.master.room = snap.master.room ?? this.master.room;
          this.master.roomParams = { ...snap.master.roomParams };
          this._applyRoom();
        } else {
          this.setRoom(snap.master.room ?? this.master.room);
        }
      }
      if (snap.eqBands) this.setMasterBands(snap.eqBands);
      if (snap.tempo) {
        const detectedKey = snap.tempo.detectedKey ?? null;
        const key = snap.tempo.key ?? null;
        const snapProjectBpm = this._normalizeBpm(snap.tempo.projectBpm);
        this.tempo = {
          projectBpm: snapProjectBpm,
          playbackBpm: this._normalizeBpm(snap.tempo.playbackBpm),
          variBpm: !!snap.tempo.variBpm && !!snapProjectBpm,   // see importProject (v1.46.0)
          detectedKey,
          key,
          keyShift: this._resolveKeyShift(snap.tempo, detectedKey, key),
          variKey: !!snap.tempo.variKey,
        };
      }
      const snapTracks = Array.isArray(snap.tracks) ? snap.tracks : [];
      const snapIds = new Set(snapTracks.map(st => st && st.id).filter(Boolean));
      this.tracks.slice().forEach((t) => {
        if (!snapIds.has(t.id)) this.removeTrack(t.id);
      });
      for (const st of snapTracks) {
        let t = this.tracks.find(x => x.id === st.id);
        let bufferChanged = false;
        if (!t) {
          const source = Array.isArray(st.sources) && st.sources[0] ? st.sources[0] : null;
          const sourceDuration = (source && source.duration) || (st.buffer ? st.buffer.duration : this.duration);
          const buffer = st.buffer || ctx.createBuffer(1, Math.max(1, Math.ceil(sourceDuration * ctx.sampleRate)), ctx.sampleRate);
          t = this._addTrack({
            name: st.name || st.fileName || "Track",
            type: st.type || "audio",
            color: st.color,
            buffer,
            kind: st.kind || "file",
            lockedToZero: st.lockedToZero,
            sources: Array.isArray(st.sources) ? st.sources.map(s => ({ ...s })) : null,
            clips: Array.isArray(st.clips) ? st.clips.map(c => ({ ...c })) : null,
            takes: Array.isArray(st.takes) ? st.takes.map(take => ({ ...take })) : [],
            activeTakeId: st.activeTakeId || null,
            comp: Array.isArray(st.comp) ? st.comp.map(s => ({ ...s })) : null,
            isDemo: !!st.isDemo,
            fileName: st.fileName || (source && source.fileName) || null,
            filePath: st.filePath || (source && source.filePath) || null,
            needsAudio: !!st.needsAudio,
          });
          t.id = st.id;
        } else {
          if (st.name !== undefined) t.name = st.name;
          if (st.type !== undefined) t.type = st.type;
          if (st.color !== undefined) t.color = st.color;
          if (st.fileName !== undefined) t.fileName = st.fileName;
          if (st.filePath !== undefined) t.filePath = st.filePath;
          if (st.needsAudio !== undefined) t.needsAudio = !!st.needsAudio;
          // Peaks are THREE full scans of the audio, and this used to run for every track on
          // every undo — ~1 s of Ctrl+Z on a five-stem project (v2.3.3). Two reasons it was
          // wasted work:
          //   • Snapshots hold the SAME AudioBuffer object (the undo stack is in-memory), so
          //     an unchanged buffer has unchanged peaks by definition.
          //   • For a clip-edited track, _ensureBaked below replaces this buffer with the
          //     baked render and computes peaks for THAT — the pair computed here was
          //     thrown away a few lines later.
          // So: remember whether the object actually changed, and let the tail decide.
          if (st.buffer) {
            bufferChanged = t.buffer !== st.buffer;
            t.buffer = st.buffer;
          }
        }
        const { automation, ...rest } = st.params || {};
        Object.assign(t.params, rest);
        t.params.automation = Array.isArray(automation) ? automation.map(p => ({ ...p })) : defaultAutomation(t.type);
        t.params.vocalFx = normalizeVocalFx(t.params.vocalFx);
        this._applyVocalFx(t);
        if (st.kind) t.kind = st.kind;
        if (st.lockedToZero !== undefined) t.lockedToZero = !!st.lockedToZero;
        if (Array.isArray(st.sources)) t.sources = st.sources.map(s => ({ ...s }));
        if (Array.isArray(st.takes)) t.takes = st.takes.map(take => ({ ...take }));
        if (st.activeTakeId !== undefined) t.activeTakeId = st.activeTakeId || null;
        if (st.comp !== undefined) t.comp = Array.isArray(st.comp) ? st.comp.map(s => ({ ...s })) : null;
        if (Array.isArray(st.clips)) t.clips = st.clips.map(c => ({ ...c }));
        this._normalizeTrackLayout(t);
        // getSnapshot kept every source's RAW buffer by reference (snapshots live in the
        // in-memory undo stack, so holding AudioBuffers is fine). Restore the WHOLE map so
        // a non-primary Take's audio survives undo/redo — otherwise re-baking the active
        // lane after an undo would find its source missing and drop the clip.
        if (st.rawBuffers) t._rawBuffers = { ...st.rawBuffers };
        // Re-seat the primary raw from st.buffer too (corrects any baked buffer a prior
        // undo may have cached as "raw"), then re-derive the display buffer from the clip
        // layout — so undo/redo can never make a clip vanish by shrinking the raw.
        if (t.buffer && t.sources && t.sources[0]) {
          t._rawBuffers = t._rawBuffers || {};
          t._rawBuffers[t.sources[0].id] = t.buffer;
        }
        if (t.buffer && !this._isTrivialLayout(t)) {
          this._ensureBaked(t);     // bakes (or reuses its cache) AND computes peaks itself
        } else {
          t._layoutBaked = false;
          if (t.buffer && (bufferChanged || !t.peaks)) {
            const peaks = computePeakLevels(t.buffer);
            t.peaks = peaks.fine;
            t.peaksMedium = peaks.medium;
            t.peaksCoarse = peaks.coarse;
            t.peakAmp = maxAbsPeak(peaks.coarse);
          }
        }
      }
      if (snapTracks.length) {
        const order = new Map(snapTracks.map((st, i) => [st.id, i]));
        this.tracks.sort((a, b) => (order.get(a.id) ?? 999999) - (order.get(b.id) ?? 999999));
      }
      // 스냅샷의 길이가 아니라 **복원된 내용**이 길이를 정한다 — 클립을 지우고 Undo 하면
      // 길이도 함께 돌아와야 하고, 그 근거는 clips 다.
      this.duration = this._projectClipDuration();
      this._applyMix();
      if (this.isPlaying) this._scheduleAutomationSoon();
    },

    importProject(json) {
      this.init();
      this.stop();
      this.tracks.length = 0;
      this._spectrum = null; this._specCache = {};
      // 임포트 도중 길이를 읽는 코드가 있어 일단 채워 두지만, 마지막에 내용으로 다시
      // 계산한다(아래). 🔴 저장된 길이를 그대로 믿으면 옛 프로젝트의 16초 하한이 따라온다.
      this.duration = json.duration || PROJECT_MIN_SEC;
      // Restore the Repeat region, but open with Repeat OFF: a project that starts
      // looping a region the moment it opens would be a surprise, and the region is
      // right there to switch on. Projects saved before v1.24.1 have no loopRange
      // field at all — sanitize handles that (and a region past a now-shorter
      // duration) by returning null, so no migration is needed.
      this.loopRange = this._sanitizeLoopRange(json.loopRange);
      this.repeatPlayEnabled = false;
      const jt = json.tempo || {};
      const jtDetectedKey = jt.detectedKey ?? null;
      const jtKey = jt.key ?? null;
      const jtProjectBpm = this._normalizeBpm(jt.projectBpm);
      this.tempo = {
        projectBpm: jtProjectBpm,
        playbackBpm: this._normalizeBpm(jt.playbackBpm),
        // Vari BPM without a Project BPM has no ratio to apply (setVariBpm refuses that
        // combination since v1.46.0). A project saved in that state — or one whose BPM was
        // cleared — must open with the switch OFF, matching the "---" indicator.
        variBpm: !!jt.variBpm && !!jtProjectBpm,
        detectedKey: jtDetectedKey,
        key: jtKey,
        keyShift: this._resolveKeyShift(jt, jtDetectedKey, jtKey),
        variKey: !!jt.variKey,
      };
      if (json.master) {
        Object.assign(this.master, json.master);
        ramp(masterVol.gain, this.master.volume);
        ramp(mRevSend.gain, this.master.reverb || 0);
        ramp(mEchoSend.gain, this.master.echo || 0);
        if (this.master.widener !== undefined) this.setMaster("widener", this.master.widener);
        if (this.master.saturation !== undefined) this.setMaster("saturation", this.master.saturation);
        if (this.master.exciter !== undefined) this.setMaster("exciter", this.master.exciter);
        if (this.master.bands) { const ep = this.master.eqPreset; this.master.bands.forEach((db, i) => this.setMasterBand(i, db)); this.master.eqPreset = ep || null; }
        if (this.master.roomParams) this._applyRoom();
        else this.setRoom(this.master.room || 'none');
      }
      (json.tracks || []).forEach(td => {
        const primarySource = Array.isArray(td.sources) && td.sources[0] ? td.sources[0] : null;
        const fileName = td.fileName || (primarySource && primarySource.fileName) || null;
        const filePath = td.filePath || (primarySource && primarySource.filePath) || null;
        // "Placeholder" = audio that is on disk and has to be re-read (reconnectProjectAudio).
        // The test is the PATH, never the name (v2.4.8). A source with no filePath is not
        // missing audio — it is audio that was never written anywhere, and nothing can ever
        // re-read it: reconnectProjectAudio only visits tracks that HAVE a filePath, so the
        // flag it raises here can never be cleared. An Audio In track that holds no recording
        // of its own is exactly that case — _normalizeTrackLayout synthesises a primary source
        // from the track fields (`filePath: null`, `fileName: track.name`), a reopen promotes
        // that name to the track level (`fileName` below), and the name alone used to be enough
        // to mark the track "missing audio". The result was a permanent NO SRC badge on a track
        // that plays fine, plus Solo/Mute/bpmSource gated off (below) — 사용자 보고 2026-09-05.
        const isAudioPlaceholder = !td.isDemo && !!filePath;
        const sourceDuration = (primarySource && primarySource.duration) || this.duration;
        let buffer;
        if (td.isDemo) {
          const def = TRACK_DEFS.find(d => d.type === td.type || d.name === td.name);
          buffer = def
            ? renderMono(ctx, (ch, sr) => def.synth(ch, sr))
            : ctx.createBuffer(1, Math.ceil(this.duration * ctx.sampleRate), ctx.sampleRate);
        } else {
          buffer = ctx.createBuffer(1, Math.max(1, Math.ceil(sourceDuration * ctx.sampleRate)), ctx.sampleRate);
        }
        // Per SOURCE, same test — an extra Take is reloadable iff it has a path of its own
        // (reconnectProjectAudio's extras loop reads `s.needsAudio && s.filePath`). Stamping
        // the track-wide verdict here would strand the mixed case both ways: a pathless
        // primary would silence a perfectly reloadable Take beside it (the copied bounce clip
        // on the reported Audio In track), which is why this is computed per source and not
        // from isAudioPlaceholder. _normalizeTrackLayout re-stamps sources[0] from the track
        // flag and leaves the extras alone.
        let sources = Array.isArray(td.sources) && td.sources.length
          ? td.sources.map(s => ({ ...s, needsAudio: !td.isDemo && !!s.filePath }))
          : null;
        const primaryId = sources && sources[0] && sources[0].id;
        const clips = Array.isArray(td.clips)
          ? td.clips.map(c => ({ ...c, sourceId: c.sourceId || primaryId }))
          : null;
        // v2.11.2 — 쓰이지 않는 소스는 **열 때 목록에서 뺀다.** 열린 직후 Undo 기록은 비어
        // 있으므로 되살릴 길이 없다. 🔴 "건너뛰고 안 읽기"로는 안 된다 — 브리지의
        // trackAudioReady 는 needsAudio 인 소스가 하나라도 남으면 그 트랙을 네이티브에
        // 보내지 않는다. 목록에 남겨 두면 트랙이 영영 네이티브로 넘어가지 않는다.
        // v2.11.1 이전에 저장된 프로젝트(옛 보정본이 쌓인 것)가 여기서 정리된다.
        if (sources && clips) {
          const live = liveSourceIds(sources, clips);
          sources = sources.filter(s => live.has(s.id));
        }
        const track = this._addTrack({
          name: td.name, type: td.type, color: td.color, buffer,
          kind: td.kind || "file",
          lockedToZero: td.lockedToZero,
          sources,
          clips,
          takes: td.takes,
          activeTakeId: td.activeTakeId || null,
          comp: Array.isArray(td.comp) ? td.comp.map(s => ({ ...s })) : null,
          isDemo: !!td.isDemo, fileName, filePath,
          needsAudio: isAudioPlaceholder,
        });
        track.id = td.id;
        if (td.params) {
          Object.assign(track.params, td.params);
          if (td.params.automation) track.params.automation = td.params.automation.map(p => ({ ...p }));
        }
        track.params.vocalFx = normalizeVocalFx(track.params.vocalFx); // hydrate old/partial saves
        this._applyVocalFx(track);
        if (track.needsAudio) {
          track.params.solo = false;
          track.params.mute = false;
          track.params.bpmSource = false;
        }
        this._normalizeTrackLayout(track);
      });
      this.duration = this._projectClipDuration();
      this._applyMix();
    },

    splitClip(trackId, clipId, atSec) {
      // v2.13.5 — clip editing is Audio In / Bounce only (v1.21.0 design: stems stay
      // read-only). Every other clip edit checked this; split and join did not, so the
      // C / J tools cut plain file tracks (사용자 보고 2026-12-04).
      const t = this.tracks.find(x => x.id === trackId); if (!this._clipEditable(t)) return;
      const ci = t.clips.findIndex(c => c.id === clipId); if (ci < 0) return;
      const clip = t.clips[ci];
      if (atSec <= clip.start + 0.01 || atSec >= clip.end - 0.01) return;
      const sourceId = clip.sourceId || (t.sources && t.sources[0] && t.sources[0].id) || null;
      const leftDuration = atSec - clip.start;
      const rightDuration = clip.end - atSec;
      const left  = { id: this._cid(), start: clip.start, end: atSec,
        offset: clip.offset, sourceId, sourceOffset: clip.sourceOffset ?? clip.offset, duration: leftDuration,
        gain: clip.gain ?? 1.0, muted: !!clip.muted, takeId: clip.takeId || null,
        params: clip.params ? { ...clip.params } : null, automation: null };
      const right = { id: this._cid(), start: atSec, end: clip.end,
        offset: clip.offset + (atSec - clip.start), sourceId, sourceOffset: (clip.sourceOffset ?? clip.offset) + (atSec - clip.start), duration: rightDuration,
        gain: clip.gain ?? 1.0, muted: !!clip.muted, takeId: clip.takeId || null,
        params: null, automation: null };
      // Each clip keeps its OWN sourceId — passing the split clip's sourceId for the whole
      // array re-pointed every other clip at this source while leaving their sourceOffset
      // alone, so an untouched clip rendered THIS clip's audio (a track holds clips from
      // several sources once join/consolidate or paste is used).
      t.clips = [...t.clips.slice(0, ci), left, right, ...t.clips.slice(ci + 1)]
        .map(c => this._normalizeClip(c, c.sourceId || sourceId, 0));
      this._ensureBaked(t);   // keep buffer/peaks/_layoutBaked consistent with the new clip count
      if (this.isPlaying) this._scheduleAutomation();
    },

    // ---- Clip edge rendering (Phase 7: comp crossfade, v1.38.0) -------------------
    // Both render paths (live bake + consolidate render) classify every boundary between
    // neighbouring clips the same way, so what you hear while editing is what a merge
    // bakes in. A "desc" is one clip ready to render:
    //   { raw, srcStart, dstStart, n, gain, sourceId }   (all in SAMPLES)
    //
    // Boundary kinds:
    //   continuous — same source, offsets run straight through, no timeline gap. This is a
    //                split nobody moved: the audio is ALREADY continuous, so any fade here
    //                is a dip the original never had. Render it flat.
    //   seam       — different audio meets. Equal-power crossfade, using handle material
    //                (the source beyond the clip's trimmed edge) so neither side is muted
    //                to make room. Clip start/duration are untouched — this is purely a
    //                render-time overlap, so the no-overlap invariant still holds.
    //   gap        — silence between them. Micro-fade both sides, as before.
    // With no handle on either side a seam falls back to the old micro-fade.
    //
    // `outer` is what the FIRST clip's left edge and the LAST clip's right edge get:
    //   "micro" — live bake. Those edges meet silence on the timeline, so they need the
    //             click guard.
    //   "none"  — consolidate render. Those edges become the merged CLIP's own edges, and
    //             the bake micro-fades them again when it places the clip; fading here too
    //             would double-fade (the merged audio started/ended at zero — caught by
    //             simulation when this defaulted to "micro").
    _planClipEdges(descs, sr, { outer = "micro" } = {}) {
      const want = Math.floor(this._CROSSFADE * sr);
      const plan = descs.map(() => ({ left: { mode: "micro" }, right: { mode: "micro" } }));
      if (descs.length) {
        plan[0].left = { mode: outer };
        plan[descs.length - 1].right = { mode: outer };
      }
      for (let i = 0; i + 1 < descs.length; i++) {
        const a = descs[i], b = descs[i + 1];
        const gap = b.dstStart - (a.dstStart + a.n);
        if (gap > 1) continue;                     // silence between → micro-fade both sides
        if (a.sourceId === b.sourceId && Math.abs(b.srcStart - (a.srcStart + a.n)) <= 1 && Math.abs(gap) <= 1) {
          plan[i].right = { mode: "none" }; plan[i + 1].left = { mode: "none" };
          continue;                                 // untouched split → render straight through
        }
        // Handle available past each trimmed edge, capped so a fade can never eat more than
        // half of either clip.
        const cap = Math.max(0, Math.min(want, Math.floor(a.n / 2), Math.floor(b.n / 2)));
        const useTail = Math.min(cap, Math.max(0, a.raw.length - (a.srcStart + a.n)));
        const useHead = Math.min(cap - useTail, Math.max(0, b.srcStart));
        const L = useTail + useHead;
        if (L <= 0) continue;                      // no handle either side → micro-fade
        plan[i].right = { mode: "xfade", L, ext: useTail };
        plan[i + 1].left = { mode: "xfade", L, ext: useHead };
      }
      // v2.13.5 — live bake: a left edge that meets silence fades in BEFORE the clip, over
      // the source's own handle, instead of over the clip's first 4 ms. With both micro-fades
      // inside their clips, continuous audio split across two TRACKS (A ends at T, B starts
      // at T) dipped to ~3 % for 8 ms — fade-out [T-4,T] then fade-in [T,T+4] — heard as a
      // dropout in playback and in Merge alike (T-2.13.5-2, 2026-12-04). Now both fades
      // share [T-4,T] as complementary linear ramps, so identical audio sums to exactly 1,
      // and a clip on its own keeps its attack. Needs ≥ micro samples of handle before the
      // clip and of room on the timeline (silence on this track, not the previous clip);
      // otherwise the old inside fade stays. Fade-outs stay inside — that half is unchanged.
      if (outer === "micro") {
        const micro = Math.floor(this._MICRO_FADE * sr);
        for (let i = 0; i < descs.length; i++) {
          if (plan[i].left.mode !== "micro" || micro <= 0) continue;
          const d = descs[i];
          const prevEnd = i > 0 ? descs[i - 1].dstStart + descs[i - 1].n : 0;
          if (d.srcStart >= micro && d.dstStart - micro >= prevEnd && d.n >= micro) {
            plan[i].left = { mode: "pre", ext: micro };
          }
        }
      }
      return plan;
    },

    // Mix descs into `out` following the edge plan. Additive (+=): the crossfade IS the
    // overlap of two extended reads, so both sides must sum.
    _renderDescs(descs, plan, out, sr) {
      const micro = Math.floor(this._MICRO_FADE * sr);
      const chCount = out.numberOfChannels;
      const len = out.length;
      const HALF_PI = Math.PI / 2;
      for (let i = 0; i < descs.length; i++) {
        const d = descs[i], p = plan[i];
        const extL = (p.left.mode === "xfade" || p.left.mode === "pre") ? p.left.ext : 0;
        const extR = p.right.mode === "xfade" ? p.right.ext : 0;
        const total = extL + d.n + extR;
        const s0 = d.srcStart - extL;
        const t0 = d.dstStart - extL;
        const microN = Math.min(micro, Math.floor(d.n / 2));
        for (let ch = 0; ch < chCount; ch++) {
          const src = d.raw.getChannelData(Math.min(ch, d.raw.numberOfChannels - 1));
          const dst = out.getChannelData(ch);
          for (let j = 0; j < total; j++) {
            const di = t0 + j, si = s0 + j;
            if (di < 0 || di >= len || si < 0 || si >= d.raw.length) continue;
            let g = d.gain;
            if (p.left.mode === "xfade") { if (j < p.left.L) g *= Math.sin((j / p.left.L) * HALF_PI); }
            else if (p.left.mode === "micro" && microN > 0 && j < microN) g *= j / microN;
            else if (p.left.mode === "pre" && j < p.left.ext) g *= j / p.left.ext;   // v2.13.5
            if (p.right.mode === "xfade") {
              const rs = total - p.right.L;
              if (j >= rs) g *= Math.cos(((j - rs) / p.right.L) * HALF_PI);
            } else if (p.right.mode === "micro" && microN > 0 && j >= total - microN) {
              g *= (total - j) / microN;
            }
            dst[di] += src[si] * g;
          }
        }
      }
    },

    // Flatten `clips` (timeline order) into ONE new
    // source buffer, writing the timeline gap between neighbours as silence so every clip
    // keeps its position, with the same edge treatment the live bake uses. `gaps[i]` is the
    // silence between clips[i] and clips[i+1]; omit it to derive gaps from clip.start.
    // Returns the new sourceId, or null if any raw buffer is missing (caller must then
    // leave the clips untouched rather than lose audio).
    _renderClipsToSource(track, clips, gaps = null) {
      if (!ctx || !clips || clips.length < 2) return null;
      this._captureRawBuffers(track);
      const rawsIn = clips.map(c => this._rawBufferForSource(track, c.sourceId));
      if (rawsIn.some(r => !r)) return null;
      // v2.13.0 — one rate → keep it; mixed rates (a 48 kHz clip copied next to a 44.1 kHz
      // recording) → conform all to the device rate. Copying samples across rates as-is
      // would play the foreign clip at the wrong speed and pitch.
      const sr = rawsIn.every(r => r.sampleRate === rawsIn[0].sampleRate) ? rawsIn[0].sampleRate : ctx.sampleRate;
      const raws = rawsIn.map(r => conformRate(r, sr, true));
      const ch = raws.reduce((m, r) => Math.max(m, r.numberOfChannels), 1);
      const gapN = clips.slice(0, -1).map((c, i) => {
        const g = gaps && gaps[i] != null
          ? gaps[i]
          : (clips[i + 1].start - (c.start + (c.duration || 0)));
        return Math.max(0, Math.round((g || 0) * sr));
      });
      // Per-clip source window. `n` clamps to what the raw actually holds, while `dur`
      // (the clip's declared length) drives layout, so a short raw leaves silence rather
      // than sliding every later clip earlier.
      let write = 0;
      const descs = clips.map((c, i) => {
        const srcStart = Math.max(0, Math.round((c.sourceOffset != null ? c.sourceOffset : (c.offset || 0)) * sr));
        const dur = Math.round((c.duration || 0) * sr);
        const d = {
          raw: raws[i], srcStart, dstStart: write, dur,
          n: Math.max(0, Math.min(dur, raws[i].length - srcStart)),
          gain: c.gain == null ? 1 : c.gain, sourceId: c.sourceId,
        };
        write += dur + (gapN[i] || 0);
        return d;
      });
      const total = Math.max(1, descs.reduce((s, d) => s + d.dur, 0) + gapN.reduce((s, g) => s + g, 0));
      const out = ctx.createBuffer(ch, total, sr);
      // outer: "none" — the ends of the merged audio are the merged CLIP's edges, and the
      // bake fades those when it places the clip. Fading them here as well would double-fade.
      this._renderDescs(descs, this._planClipEdges(descs, sr, { outer: "none" }), out, sr);
      // _sourceId(), not _cid(): this is a source, and _cid() is the CLIP counter — it
      // was handing out "cN" ids into the source namespace.
      const sourceId = this._registerSource(track, {
        id: this._sourceId(), duration: total / sr, sampleRate: sr, channels: ch,
        fileName: (track.sources && track.sources[0] && track.sources[0].fileName) || track.name || null,
        filePath: null, needsAudio: false,
      }, out);
      // Queue for disk persistence. A consolidated source lives only in memory, and
      // importProject can only reload sources that carry a filePath — without this the
      // clip silently falls back to the primary audio on reopen (v1.21.7 known bug).
      // The caller (app.jsx) drains this via persistConsolidatedSources().
      this._pendingConsolidations.push({ trackId: track.id, sourceId });
      return sourceId;
    },

    // Drain the consolidation queue: hand each in-memory source to `saveFn` and record
    // the resulting path on the source so reopen hydrates it like any other take WAV.
    //   saveFn(audioBuffer, suggestedFileName) -> { path, fileName } | null
    // Best-effort by design: a failure leaves the source as memory-only, i.e. exactly the
    // pre-v1.37.0 behaviour, so consolidation itself never fails because of disk trouble.
    async persistConsolidatedSources(saveFn) {
      if (typeof saveFn !== "function") return { saved: 0, failed: this._pendingConsolidations.length };
      const queue = this._pendingConsolidations;
      this._pendingConsolidations = [];
      let saved = 0, failed = 0;
      for (const item of queue) {
        const track = this.tracks.find(t => t.id === item.trackId);
        const src = track && (track.sources || []).find(s => s.id === item.sourceId);
        const raw = track && track._rawBuffers ? track._rawBuffers[item.sourceId] : null;
        if (!track || !src || !raw) { failed++; continue; }
        // Already on disk (e.g. a redo re-queued it) — nothing to write.
        if (src.filePath) { saved++; continue; }
        try {
          // v2.11.2 — 새 보정본의 이름은 **직전 보정본**의 이름에서 온다. 그대로 쓰면
          // "0 Lead Vocals (Pitched) 3 (Pitched) (Pitched)" 처럼 꼬리가 쌓인다. **같은 종류의**
          // 꼬리(+ 저장 쪽이 붙이는 중복 번호)만 떼고 새로 붙인다 — 다른 종류는 남긴다:
          // "(De-noised)" 위의 보정본이면 이름이 그 사실을 계속 말해야 한다.
          const suffix = item.suffix || "Consolidated";
          const esc = suffix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const tail = new RegExp("(\\s\\(" + esc + "\\)(?:\\s\\d+)?)+$");
          const base = this._displayName(src.fileName || track.name || "Consolidated").replace(tail, "") || "Consolidated";
          const res = await saveFn(raw, `${base} (${suffix}).wav`);
          if (res && res.path) {
            // RE-RESOLVE the source after the await. _normalizeTrackLayout rebuilds
            // track.sources as fresh COPIES ([primary, ...slice(1).map(s => ({...s}))]) and
            // runs on every serialize/snapshot/import — autosave alone fires it every 1.5s.
            // Writing to the object captured before the await therefore lands on an orphan:
            // the WAV reaches disk but the project saves filePath: null, the source is never
            // hydrated on reopen, and the clip bakes to silence (v1.37.0 field report).
            const live = (this.tracks.find(t => t.id === item.trackId) || track);
            const target = (live.sources || []).find(s => s.id === item.sourceId) || src;
            target.filePath = res.path;
            target.fileName = res.fileName || target.fileName;
            saved++;
          } else failed++;
        } catch (err) {
          console.warn("[consolidate] failed to persist source", item.sourceId, err);
          failed++;
        }
      }
      return { saved, failed };
    },

    // ── Stage F — broadband de-noise, offline "print" ─────────────────────────────
    // STFT spectral subtraction driven by a noise fingerprint learned from a silent
    // region the user picks (breaths / room tone only). Non-destructive by construction:
    // the result becomes a NEW source of exactly the same length as the raw, so the clip's
    // sourceOffset/duration stay valid and we only repoint clip.sourceId — the original
    // recording WAV is never touched and undo restores the previous mapping. The printed
    // WAV rides the consolidate plumbing (_pendingConsolidations →
    // persistConsolidatedSources) into <Project> Audio/Consolidated/.
    DENOISE_FFT: 2048,

    // Periodic Hann (÷N, not N-1) — used for BOTH analysis and synthesis, so the
    // overlap-add below divides by Σw² to undo the double windowing.
    _hann(N) {
      const w = new Float32Array(N);
      for (let i = 0; i < N; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
      return w;
    },

    // In-place inverse FFT via the conjugate trick: ifft(X) = conj(fft(conj(X)))/N.
    // (audio-engine only ships a forward fft(); this avoids a second implementation.)
    _ifft(re, im) {
      const N = re.length;
      for (let i = 0; i < N; i++) im[i] = -im[i];
      fft(re, im);
      const inv = 1 / N;
      for (let i = 0; i < N; i++) { re[i] *= inv; im[i] = -im[i] * inv; }
    },

    // Mean magnitude per bin across the noise region = the fingerprint.
    _learnProfileFromChannel(ch, from, to, N) {
      const hop = N >> 2, win = this._hann(N), bins = (N >> 1) + 1;
      const prof = new Float32Array(bins);
      const re = new Float32Array(N), im = new Float32Array(N);
      let frames = 0;
      for (let p = from; p + N <= to; p += hop) {
        for (let i = 0; i < N; i++) { re[i] = ch[p + i] * win[i]; im[i] = 0; }
        fft(re, im);
        for (let b = 0; b < bins; b++) prof[b] += Math.hypot(re[b], im[b]);
        frames++;
      }
      if (!frames) return null;
      for (let b = 0; b < bins; b++) prof[b] /= frames;
      return prof;
    },

    // Spectral subtraction with 75%-overlap STFT. Per bin the magnitude drops by
    // `over × profile` but never below `floorGain × magnitude` — that spectral floor is
    // what keeps the result from turning into "musical noise" (isolated surviving bins
    // warbling in silence). Phase is untouched; the gain is mirrored onto the conjugate
    // bin so the inverse transform stays real.
    _denoiseChannel(src, dst, prof, N, over, floorGain) {
      const hop = N >> 2, win = this._hann(N), bins = (N >> 1) + 1, len = src.length;
      const acc = new Float32Array(len), wsum = new Float32Array(len);
      const re = new Float32Array(N), im = new Float32Array(N);
      for (let p = 0; p < len; p += hop) {
        for (let i = 0; i < N; i++) {
          const s = p + i;
          re[i] = (s < len ? src[s] : 0) * win[i];   // zero-pad the tail frame
          im[i] = 0;
        }
        fft(re, im);
        for (let b = 0; b < bins; b++) {
          const mag = Math.hypot(re[b], im[b]);
          if (mag < 1e-12) continue;
          const g = Math.max(mag - over * prof[b], floorGain * mag) / mag;
          if (g >= 0.999) continue;
          re[b] *= g; im[b] *= g;
          const m = N - b;
          if (m > b && m < N) { re[m] *= g; im[m] *= g; } // keep conjugate symmetry
        }
        this._ifft(re, im);
        for (let i = 0; i < N; i++) {
          const s = p + i;
          if (s >= len) break;
          acc[s] += re[i] * win[i];
          wsum[s] += win[i] * win[i];
        }
      }
      // Edges see almost no window energy; fall back to the source there rather than
      // dividing by ~0 (which would punch a click into the first/last few samples).
      for (let i = 0; i < len; i++) dst[i] = wsum[i] > 1e-6 ? acc[i] / wsum[i] : src[i];
    },

    // Learn the fingerprint from a TIMELINE range over `clipId`. Channels are averaged so
    // one profile covers the whole source. Returns null when the region is too short to
    // hold a single FFT frame (~43 ms @48k) — the caller surfaces that to the user.
    learnDenoiseProfile(trackId, clipId, fromSec, toSec) {
      const track = this.tracks.find(t => t.id === trackId);
      const clip = track && (track.clips || []).find(c => c.id === clipId);
      if (!track || !clip) return null;
      const raw = this._rawBufferForSource(track, clip.sourceId);
      if (!raw) return null;
      const sr = raw.sampleRate, N = this.DENOISE_FFT;
      const off = clip.sourceOffset != null ? clip.sourceOffset : (clip.offset || 0);
      const lo = Math.max(0, Math.round((off + (Math.min(fromSec, toSec) - clip.start)) * sr));
      const hi = Math.min(raw.length, Math.round((off + (Math.max(fromSec, toSec) - clip.start)) * sr));
      if (hi - lo < N) return null;
      const bins = (N >> 1) + 1, prof = new Float32Array(bins);
      let n = 0;
      for (let c = 0; c < raw.numberOfChannels; c++) {
        const p = this._learnProfileFromChannel(raw.getChannelData(c), lo, hi, N);
        if (!p) continue;
        for (let b = 0; b < bins; b++) prof[b] += p[b];
        n++;
      }
      if (!n) return null;
      for (let b = 0; b < bins; b++) prof[b] /= n;
      this._denoiseProfiles = this._denoiseProfiles || {};
      // Remember WHICH clip the fingerprint came from: the print then targets that same clip,
      // so applying needs neither a live clip selection nor the Repeat region to still be set.
      this._denoiseProfiles[trackId] = { prof, sampleRate: sr, fftSize: N, seconds: (hi - lo) / sr, clipId };
      return { seconds: (hi - lo) / sr, sampleRate: sr, clipId };
    },

    // ── v2.0.0 Pitch Editor ────────────────────────────────────────────────────────────
    // Everything the editor window needs to draw a clip, without shipping the samples over
    // BroadcastChannel: min/max peaks per bucket + the metadata the analysis will need.
    //
    // Reads the RAW SOURCE buffer (like denoiseClip), never track.buffer — the baked buffer is
    // indexed by TIMELINE position when track._layoutBaked is true, and that duality is the
    // single most repeated bug in this codebase (see 앱개발.md "버퍼 인덱싱 이원성"). The raw
    // source has no such ambiguity: clip.sourceOffset is simply where in the source this clip
    // starts. Pitch analysis and PSOLA rendering must read the same domain, so both go here.
    clipAudioInfo(trackId, clipId, buckets = 900) {
      const track = this.tracks.find(t => t.id === trackId);
      const clip = track && (track.clips || []).find(c => c.id === clipId);
      if (!track || !clip) return null;
      const raw = this._rawBufferForSource(track, clip.sourceId);
      if (!raw) return null;
      const sr = raw.sampleRate;
      const off = clip.sourceOffset != null ? clip.sourceOffset : (clip.offset || 0);
      const lo = Math.max(0, Math.round(off * sr));
      const hi = Math.min(raw.length, lo + Math.round((clip.duration || 0) * sr));
      if (hi <= lo) return null;
      const n = Math.max(1, Math.min(4000, Math.round(buckets)));
      const step = (hi - lo) / n;
      const mins = new Float32Array(n), maxs = new Float32Array(n);
      const chans = [];
      for (let c = 0; c < raw.numberOfChannels; c++) chans.push(raw.getChannelData(c));
      for (let b = 0; b < n; b++) {
        const a = lo + Math.floor(b * step), z = Math.min(hi, lo + Math.floor((b + 1) * step));
        let mn = 0, mx = 0;
        for (let i = a; i < z; i++) {
          for (let c = 0; c < chans.length; c++) {
            const v = chans[c][i];
            if (v < mn) mn = v;
            if (v > mx) mx = v;
          }
        }
        mins[b] = mn; maxs[b] = mx;
      }
      const src = (track.sources || []).find(x => x.id === clip.sourceId);
      return {
        trackId: track.id, trackName: track.name || "", kind: track.kind || "",
        clipId: clip.id, start: clip.start || 0, duration: clip.duration || 0,
        sourceId: clip.sourceId, sourceOffset: off,
        fileName: (src && src.fileName) || null,
        sampleRate: sr, channels: raw.numberOfChannels,
        peaks: { mins: Array.from(mins), maxs: Array.from(maxs) },
        pitch: clip.pitch ? {
          baseSourceId: clip.pitch.baseSourceId || null,
          printedSourceId: clip.pitch.printedSourceId || null,
          printedSig: clip.pitch.printedSig || null,
          notes: (clip.pitch.notes || []).map(x => ({ ...x })),
          // The editor re-segments from scratch on every Analyze and then re-attaches these
          // by time overlap (설계 §4-1) — they are what survives a re-cut, not the notes.
          edits: (clip.pitch.edits || []).map(x => ({ ...x })),
          defaults: pitchDefaults(clip.pitch.defaults),
          layout: pitchLayout(clip.pitch.layout),
          analysis: clip.pitch.analysis ? { ...clip.pitch.analysis } : null,
        } : null,
        // Vari Key/BPM never bake into timeline audio (v1.46.0 rule), so the editor analyses and
        // renders in the ORIGINAL domain — but it must SAY so when playback is transposed, or the
        // note names on screen disagree with what the user hears (설계 §3).
        tempo: {
          variKey: !!(this.tempo && this.tempo.variKey),
          keyShift: (this.tempo && this.tempo.keyShift) || 0,
          detectedKey: (this.tempo && this.tempo.detectedKey) || null,
          variBpm: !!(this.tempo && this.tempo.variBpm),
          // Stage C derives the note grid from the BEAT, not from seconds (설계 §12-1), so the
          // editor needs the ORIGINAL tempo — projectBpm, never playbackBpm. Vari BPM changes
          // playback speed only; what is analysed and segmented is the original take, and a
          // grid taken from the stretched tempo would mis-size every note.
          // null is a NORMAL value here (this app never guesses a BPM, v1.46.0) — the editor
          // falls back to a fixed minimum and says on screen which rule it is using.
          projectBpm: (this.tempo && this.tempo.projectBpm) || null,
        },
      };
    },

    // ── v2.0.0 Pitch Editor Stage B — pitch tracking (YIN) ──────────────────────────────
    //
    // Runs on a DECIMATED copy of the clip. A vocal fundamental tops out around 1.1 kHz, so
    // 12 kHz is ample (Nyquist 6 kHz), and the difference function — the cost of YIN — shrinks
    // with BOTH the window and the lag range, i.e. quadratically. Detection still reports in
    // the original TIME domain: frame k covers t = k*hopSec seconds into the clip regardless
    // of what rate the samples were crunched at.
    //
    // Time-domain difference (not FFT autocorrelation) on purpose: the lag range here is only
    // ~11..184 samples, so the direct sum is ~90k multiply-adds per frame — cheaper than the
    // three 2048-point FFTs that textbook "fast YIN" would need.
    PITCH_TARGET_SR: 12000,
    PITCH_FMIN: 65,          // C2 — below any sung vocal
    PITCH_FMAX: 1100,        // C6 — above any sung vocal
    PITCH_WIN_SEC: 0.0427,   // 42.7 ms ~= 2 periods at fmin
    PITCH_HOP_SEC: 0.0107,   // 10.7 ms — a note is >= 60 ms, so this is ~6 frames per note
    // v2.4.7. A frame only counts as sung if YIN is at least this sure of it. The gate before
    // this was the RMS floor alone plus _yinFrame's own `cmnd <= 0.6` fallback, which let
    // breaths and consonants through as confident-looking notes — the ghost blocks reported
    // in the gaps between phrases ("숨 쉬는 구간에 A5 / C4 노트가 생긴다").
    //
    // ⚠️ This one number is the whole switch, and it is worth knowing that: 0 disables the
    // gate and restores the v2.4.6 behaviour EXACTLY (verified frame-by-frame against a build
    // with the gate line deleted). Nothing else has to change, and no rebuild is needed —
    // studio.html loads this file directly. That is how it was A/B'd (시험.md T-2.4.6-2).
    //
    // MEASURED at 0.5 on the reported take (a 2-3 voice chorus): removes 23 of the 68 stray
    // excursions, and 16 of the 26 UPWARD ones — which is what a ghost note looks like —
    // while costing nothing on clean solo material (the synthetic fixture's voiced coverage
    // moves 80% -> 79% and its curve stays 40/40 exact).
    // CONFIRMED by ear (2026-09-02). On a real solo take 0.5 discards 382 frames, and 71% of
    // them sit INSIDE a note — which looks alarming until you measure the holes: 80% are 1-3
    // frames, well under peVoicedRuns' PE_GAP_SEC (40 ms), so they are bridged and invisible.
    // Note-block counts did not rise; they FELL (1/16: 106 -> 95, 1/32: 170 -> 141), i.e. the
    // gate removed junk blocks rather than fragmenting real ones. Exactly two whole stretches
    // vanished — 0:16.83 (A#4, 117 ms, -27 dB) and 0:22.86 (A#5, 75 ms, -26 dB) — and the
    // user listened to both: syllable transitions with essentially no pitch. Correct removals.
    //
    // Do not raise it much past 0.5 without re-measuring: 0.6 scored slightly better on one
    // chorus take but starts discarding genuinely quiet singing, which reads to a user as a
    // note that simply vanished.
    PITCH_MIN_CONF: 0.5,

    // Anti-aliased decimation to ~12 kHz, mixed to mono. Channels are summed BEFORE
    // decimation: pitch is a property of the performance, not of a channel, and summing first
    // keeps a stereo take from being analysed twice.
    // Takes channel arrays + a sample range rather than an AudioBuffer: analysis needs
    // samples, not a Web Audio object, and the engine's `ctx` is created lazily (it is null
    // before playback ever starts) — depending on it here would make analysis fail on a
    // freshly opened project.
    _decimateForPitch(chans, lo, hi, inSr) {
      const factor = Math.max(1, Math.floor(inSr / this.PITCH_TARGET_SR));
      const nIn = hi - lo;
      const mono = new Float32Array(nIn);
      for (let i = 0; i < nIn; i++) {
        let v = 0;
        for (let c = 0; c < chans.length; c++) v += chans[c][lo + i];
        mono[i] = v / chans.length;
      }
      if (factor === 1) return { data: mono, sampleRate: inSr };
      // 33-tap windowed sinc, cutoff just under the new Nyquist. Without it, energy above
      // 6 kHz folds down into the very range the difference function is reading.
      const TAPS = 33, half = (TAPS - 1) / 2, fc = (0.5 / factor) * 0.9;
      const h = new Float32Array(TAPS);
      let sum = 0;
      for (let i = 0; i < TAPS; i++) {
        const m = i - half;
        const sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m);
        const w = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (TAPS - 1)); // Hamming
        h[i] = sinc * w;
        sum += h[i];
      }
      for (let i = 0; i < TAPS; i++) h[i] /= sum;
      const nOut = Math.floor(nIn / factor);
      const out = new Float32Array(nOut);
      for (let o = 0; o < nOut; o++) {
        const centre = o * factor;
        let acc = 0;
        for (let k = 0; k < TAPS; k++) {
          const idx = centre + k - half;
          if (idx >= 0 && idx < nIn) acc += mono[idx] * h[k];
        }
        out[o] = acc;
      }
      return { data: out, sampleRate: inSr / factor };
    },

    // One YIN frame over x[start .. start+W+tauMax). Returns { tau, cmnd } or null when
    // nothing periodic enough is there.
    _yinFrame(x, start, W, tauMin, tauMax, thresh) {
      const d = new Float32Array(tauMax + 1);
      for (let tau = tauMin; tau <= tauMax; tau++) {
        let sum = 0;
        for (let j = 0; j < W; j++) {
          const diff = x[start + j] - x[start + j + tau];
          sum += diff * diff;
        }
        d[tau] = sum;
      }
      // Cumulative mean normalised difference — this is what makes YIN indifferent to level.
      const cmnd = new Float32Array(tauMax + 1);
      let running = 0;
      for (let tau = tauMin; tau <= tauMax; tau++) {
        running += d[tau];
        cmnd[tau] = running > 0 ? (d[tau] * (tau - tauMin + 1)) / running : 1;
      }
      // First dip below the absolute threshold, walked down to its local minimum (paper's
      // step 4). Falling back to the global minimum keeps quiet-but-voiced frames alive.
      let best = -1;
      for (let tau = tauMin; tau <= tauMax; tau++) {
        if (cmnd[tau] < thresh) {
          while (tau + 1 <= tauMax && cmnd[tau + 1] < cmnd[tau]) tau++;
          best = tau;
          break;
        }
      }
      if (best < 0) {
        let mn = Infinity;
        for (let tau = tauMin; tau <= tauMax; tau++) if (cmnd[tau] < mn) { mn = cmnd[tau]; best = tau; }
        if (best < 0 || mn > 0.6) return null;
      }

      // ── Sub-multiple check (v2.4.6) — the octave-down fix ──────────────────────────────
      // The loop above asks an ABSOLUTE question ("is this dip below 0.15?") to decide a
      // RELATIVE one ("which dip is the period?"), and that is where octave errors are born.
      // Measured on a real failure (user report, noisy take, F4 read as F3 for 320 ms):
      //     frame       cmnd at tau (true)   cmnd at 2*tau   result
      //     27.08 s     0.1216  (< 0.15)     0.0739          F4  correct
      //     27.28 s     0.1523  (> 0.15)     0.0875          F3  WRONG
      //     27.40 s     0.2019  (> 0.15)     0.1431          F3  WRONG
      // The true dip never disappeared — noise nudged it from 0.12 to 0.15, and the instant
      // it crossed, the scan walked straight past it to 2*tau. A threshold cannot separate
      // those; 0.03 of cmnd is inside the frame-to-frame noise of any real take.
      //
      // So ask the relative question directly: is there a SHORTER lag — an exact sub-multiple
      // of the one we picked — whose dip is nearly as deep? If yes it is the real period and
      // ours is its harmonic. Take the shortest that qualifies (= the highest pitch).
      //
      // ⚠️ RATIO is deliberately loose (2.5). The obvious worry is the opposite error —
      // halving a period that was right — so it was measured rather than guessed: swept over
      // notes F3..F4 with the fundamental attenuated to 60/30/10/0% and even harmonics
      // dominant, at -60 and -32 dB noise, this adds ZERO octave-up errors versus the code
      // above (the few +12 cases fail identically with and without it, and are genuinely
      // ambiguous — a signal with no fundamental and only even harmonics really does repeat
      // at tau/2). YIN measures waveform periodicity, not spectral peaks, so removing the
      // fundamental does not create a dip at tau/2; that is why the margin can be this wide.
      //
      // The rejected alternative was a post-hoc "snap each frame to the octave nearest the
      // local median" pass. It fixes this same case, but it cannot tell a tracker octave jump
      // from a SUNG one: on a legato C4-C5-C4-C5-C4 line of 300 ms notes it corrupted 3 of 5
      // genuine leaps. This check never touches a frame whose own dip is already the best one.
      const RATIO = 2.5;
      for (let k = 2; k <= 4; k++) {
        const cand = Math.round(best / k);
        if (cand < tauMin) break;
        // The sub-multiple lands within a sample or two of best/k once the period is not an
        // exact integer, so look at a small neighbourhood rather than the one bin.
        let lo = Infinity, at = -1;
        for (let t = Math.max(tauMin, cand - 2); t <= Math.min(tauMax, cand + 2); t++) {
          if (cmnd[t] < lo) { lo = cmnd[t]; at = t; }
        }
        if (at > 0 && lo < cmnd[best] * RATIO) { best = at; break; }
      }

      // Parabolic interpolation around the dip. Without it f0 quantises to the lag grid,
      // which at 12 kHz is already ~1.5 semitones wide up near C6.
      let refined = best;
      if (best > tauMin && best < tauMax) {
        const a = d[best - 1], b = d[best], c = d[best + 1];
        const denom = a + c - 2 * b;
        if (Math.abs(denom) > 1e-12) refined = best + (a - c) / (2 * denom);
      }
      return { tau: refined, cmnd: cmnd[best] };
    },

    // Median of the voiced neighbourhood in SEMITONES (log domain) — an octave error is a
    // constant +/-12 there, so a median rejects it cleanly. In Hz, loud low notes would drag
    // the estimate around instead.
    _medianSmoothSemitones(st, voiced, radius) {
      const n = st.length, out = new Float32Array(n), win = [];
      for (let i = 0; i < n; i++) {
        if (!voiced[i]) { out[i] = st[i]; continue; }
        win.length = 0;
        for (let k = Math.max(0, i - radius); k <= Math.min(n - 1, i + radius); k++) {
          if (voiced[k]) win.push(st[k]);
        }
        if (!win.length) { out[i] = st[i]; continue; }
        win.sort((a, b) => a - b);
        out[i] = win[win.length >> 1];
      }
      return out;
    },

    // Split into setup / step / finish so the same code can run in one go (tests, short clips)
    // or in slices that keep the window responsive (analyzeClipPitchAsync below). The frame
    // loop is the only expensive part, and it is the only thing `step` does.
    _pitchAnalysisSetup(trackId, clipId, opts) {
      const track = this.tracks.find(t => t.id === trackId);
      const clip = track && (track.clips || []).find(c => c.id === clipId);
      if (!track || !clip) return null;
      // Analyse the ORIGINAL audio when this clip has been printed before, so a second pass
      // measures the take as sung rather than a previous correction (설계 §2).
      const baseId = (clip.pitch && clip.pitch.baseSourceId) || clip.sourceId;
      const raw = this._rawBufferForSource(track, baseId) || this._rawBufferForSource(track, clip.sourceId);
      if (!raw) return null;

      const srcSr = raw.sampleRate;
      const off = clip.sourceOffset != null ? clip.sourceOffset : (clip.offset || 0);
      const lo = Math.max(0, Math.round(off * srcSr));
      const hi = Math.min(raw.length, lo + Math.round((clip.duration || 0) * srcSr));
      if (hi - lo < srcSr * 0.06) return null;   // shorter than a single analysis window

      // Only the clip's own range: analysing the whole source would report other clips'
      // audio, and cost more for the privilege.
      const chans = [];
      for (let c = 0; c < raw.numberOfChannels; c++) chans.push(raw.getChannelData(c));
      const dec = this._decimateForPitch(chans, lo, hi, srcSr);
      const x = dec.data, sr = dec.sampleRate;
      const W = Math.round(this.PITCH_WIN_SEC * sr);
      const hop = Math.round(this.PITCH_HOP_SEC * sr);
      const fmin = (opts && opts.fmin) || this.PITCH_FMIN;
      const fmax = (opts && opts.fmax) || this.PITCH_FMAX;
      const tauMin = Math.max(2, Math.floor(sr / fmax));
      const tauMax = Math.min(Math.floor(sr / fmin), W - 1);
      const frames = Math.max(0, Math.floor((x.length - (W + tauMax)) / hop) + 1);
      if (frames <= 0) return null;

      // Silence gate. A vocal take is mostly NOT singing, and skipping those frames outright
      // is the biggest speed win available here — the difference function never runs for them.
      let peak = 0;
      for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > peak) peak = a; }

      return {
        started: (typeof performance !== "undefined" ? performance.now() : Date.now()),
        trackId: track.id, clipId: clip.id,
        x, sr, srcSr, W, hop, fmin, fmax, tauMin, tauMax, frames,
        rmsFloor: Math.max(1e-4, peak * 0.02),
        durationSec: (hi - lo) / srcSr,
        k: 0, analysed: 0,
        f0: new Float32Array(frames), conf: new Float32Array(frames),
        midi: new Float32Array(frames), voiced: new Uint8Array(frames),
      };
    },

    // Advance at most `count` frames. Leaves st.k where it stopped.
    _pitchAnalysisStep(st, count) {
      const { x, W, hop, tauMin, tauMax, sr, fmin, fmax } = st;
      const end = Math.min(st.frames, st.k + count);
      for (; st.k < end; st.k++) {
        const start = st.k * hop;
        let energy = 0;
        for (let j = 0; j < W; j++) { const v = x[start + j]; energy += v * v; }
        if (Math.sqrt(energy / W) < st.rmsFloor) continue;      // arrays already zero = unvoiced
        st.analysed++;
        const r = this._yinFrame(x, start, W, tauMin, tauMax, 0.15);
        if (!r || !(r.tau > 0)) continue;
        const hz = sr / r.tau;
        if (hz < fmin || hz > fmax) continue;
        // Voicing gate (v2.4.7). Leaving the frame unvoiced is the honest answer for a
        // breath or a consonant: the editor then draws nothing there instead of inventing a
        // note. Setting PITCH_MIN_CONF to 0 makes this inert — see that constant.
        const conf = Math.max(0, Math.min(1, 1 - r.cmnd));
        if (conf < this.PITCH_MIN_CONF) continue;
        st.f0[st.k] = hz;
        st.conf[st.k] = conf;
        st.voiced[st.k] = 1;
        st.midi[st.k] = 69 + 12 * Math.log2(hz / 440);
      }
      return st.k >= st.frames;
    },

    _pitchAnalysisFinish(st) {
      // Median smoothing in the log domain, then Hz rebuilt from it. Radius 2 = 5 frames
      // (~53 ms): long enough to outvote a stray octave, short enough to keep a real slide.
      const sm = this._medianSmoothSemitones(st.midi, st.voiced, 2);
      let voicedCount = 0;
      for (let k = 0; k < st.frames; k++) {
        if (!st.voiced[k]) continue;
        voicedCount++;
        st.midi[k] = sm[k];
        st.f0[k] = 440 * Math.pow(2, (sm[k] - 69) / 12);
      }
      const now = (typeof performance !== "undefined" ? performance.now() : Date.now());
      return {
        trackId: st.trackId, clipId: st.clipId,
        sampleRate: st.sr, sourceSampleRate: st.srcSr,
        hopSec: st.hop / st.sr, winSec: st.W / st.sr,
        frames: st.frames, analysedFrames: st.analysed, voicedFrames: voicedCount,
        fmin: st.fmin, fmax: st.fmax,
        f0: st.f0, voiced: st.voiced, conf: st.conf, midi: st.midi,
        durationSec: st.durationSec,
        elapsedMs: now - st.started,
        version: 1,
      };
    },

    // Analyse one clip in one go. Returns per-frame f0 / voiced / confidence plus the timing
    // the editor needs to place the curve. The CURVE IS NOT PERSISTED — it would bloat the
    // project file; clip.pitch.analysis keeps only the parameters so it can be recomputed.
    analyzeClipPitch(trackId, clipId, opts) {
      const st = this._pitchAnalysisSetup(trackId, clipId, opts);
      if (!st) return null;
      while (!this._pitchAnalysisStep(st, 4096));
      return this._pitchAnalysisFinish(st);
    },

    // ══ Stage E — TD-PSOLA 렌더 (설계 §5-4) ════════════════════════════════════
    //
    // 🔴 Pitch Editor 가 처음으로 소리에 닿는 코드다. Stage A~D 는 화면과 판정만
    // 바꿨고, 여기서부터는 틀리면 사용자의 오디오가 실제로 나빠진다.
    //
    // 왜 PSOLA 인가(설계 §5-4): 시간영역 피치동기 중첩가산은 **포먼트를 자연히 보존**해
    // 보컬이 "다람쥐 소리"가 되지 않는다. 위상보코더는 트랜지언트·무성음에서 phasiness 가
    // 크고, 리샘플은 포먼트가 함께 움직인다.
    //
    // ⚠️ 곡선(`an`)을 여기서 다시 분석하지 않는다 — **에디터가 보낸 것**을 쓴다. 사용자가
    // 화면에서 본 노트와 렌더가 같은 것을 써야 하고, 재분석하면 그사이 NOTES 설정이 달라
    // 화면과 다른 노트로 렌더할 수 있다(v2.8.0 계획).
    //
    // 🔴 손대지 않는 것을 손대지 않는다. 무성 구간, 노트 밖 구간, 그리고 보정량이 0 인
    // 유성 구간은 **원본 샘플 그대로** 남는다(비트 동일). 자음이 뭉개지지 않는 이유이고,
    // strength=0 이 진짜 무연산인 이유다.

    // 그레인 창은 샘플마다 계산하지 않는다. 5분 클립이면 창 값이 3천만 번 넘게 필요한데,
    // Math.cos 를 그만큼 부르는 것이 렌더 시간의 대부분이었다(실측 5분 12.3 s). 길이가
    // 그레인마다 달라 창 배열을 재사용할 수 없으므로, **고해상도 Hann 표를 한 번 만들고
    // 위치를 0~1 로 정규화해 찾는다.** 표가 4096 칸이면 오차는 창 값 기준 1e-6 미만이라
    // 소리에 영향이 없다.
    // 🔴 이름은 반드시 `_psola` 로 시작한다. 처음에 `_hann(u)` 로 썼다가 **이미 있던
    // `_hann(N)`**(3337행 — 길이 N 짜리 창 배열을 만들어 De-noise STFT 가 쓴다)을
    // 덮어썼다. 객체 리터럴은 나중 키가 이기므로 `this._hann(N)` 이 배열 대신 스칼라를
    // 돌려주게 됐고, **De-noise 가 조용히 아무것도 하지 않게 됐다.**
    // 예외도 경고도 없었다 — denoise-spectrum 하네스가 아니었으면 못 잡았다.
    _psolaHannLUT: null,
    _psolaHann(u) {                  // u: 0..1
      let T = this._psolaHannLUT;
      if (!T) {
        T = this._psolaHannLUT = new Float32Array(4097);
        // 🔴 u=0 → 0, u=0.5 → 1, u=1 → 0 인 **대칭** Hann 이어야 한다. 처음에 인자를 반으로
        // 써서 단조 증가 램프를 만들었는데, 그러면 그레인 왼쪽이 눌리고 오른쪽이 살아
        // 에폭이 번진다 — 하네스는 통과했지만 PSOLA 가 아니었다.
        for (let i = 0; i <= 4096; i++) T[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * (i / 4096));
      }
      const i = u <= 0 ? 0 : u >= 1 ? 4096 : (u * 4096) | 0;
      return T[i];
    },

    // v2.8.4 — 12 → **6**. 이동량을 여기서 자른다(막지는 않는다 — 에디터가 경고만 한다).
    //
    // 근거 ① **계측**(B3 기준, 고역 비중 원본=100% — 100 에서 멀수록 음색이 상한다):
    //     ±3 이하 89~91% · +5 103% · +7 110% · +9 93% · +12 56%
    //   ±5 까지는 건강하고 +7 부터 벌어지며, ±12 는 한계 밖이다(내림 −12 는 음정이
    //   아예 내려가지 않는다). 사용자가 보고한 "거칠어진다"가 이 구간이다.
    //
    // 근거 ② 🔴 **앱이 이미 같은 판단을 내려 뒀다** — Vari Key(SoundTouch)는 네이티브가
    //   `setKeyShift` 에서 **±6 으로 강제 클램프**한다(juce_skeleton AudioEngine.cpp).
    //   "꽤 쓸 만했다"고 평가받은 그 기능도 ±6 안에서만 쓸 수 있었던 것이다.
    //   같은 선을 쓰면 앱 전체가 일관된다.
    PSOLA_MAX_SEMIS: 6,
    PSOLA_EDGE_FADE: 0.004,   // 유성 구간 가장자리 크로스페이드 4 ms (De-noise 의 마이크로 페이드와 같은 값)
    PSOLA_MIN_SHIFT: 1e-4,    // 이보다 작은 반음 차이는 보정이 아니다

    _midiToHz(m) { return 440 * Math.pow(2, (m - 69) / 12); },

    // 프레임 단위 **목표 midi**. 노트 밖·무성 프레임은 NaN = "손대지 않는다".
    //
    //   dev     = keepVibrato ? (원 곡선 − 노트 중앙값) : 0
    //   desired = target + dev
    //   final   = 원 곡선 + strength × (desired − 원 곡선)
    //
    // strength=0 이면 final === 원 곡선이고, 그러면 아래 렌더가 그 구간을 통째로 건너뛴다.
    _psolaTargetMidi(an, notes) {
      const out = new Float32Array(an.frames);
      const half = an.winSec / 2;
      const list = (notes || []).slice().sort((a, b) => a.t0 - b.t0);
      let ni = 0;
      for (let k = 0; k < an.frames; k++) {
        out[k] = NaN;
        if (!an.voiced[k]) continue;
        const orig = an.midi[k];
        if (!Number.isFinite(orig)) continue;
        const t = k * an.hopSec + half;
        while (ni < list.length && list[ni].t1 < t) ni++;
        const nt = list[ni];
        if (!nt || t < nt.t0 || t > nt.t1) continue;   // 노트 밖 — 손대지 않는다
        const dev = nt.keepVibrato === false ? 0 : (orig - nt.midi);
        const desired = nt.target + dev;
        const s = Number.isFinite(nt.strength) ? Math.max(0, Math.min(1, nt.strength)) : 1;
        out[k] = orig + s * (desired - orig);
      }
      return out;
    },

    // 샘플 i 에서의 값. 프레임 중심 사이는 선형 보간한다 — 계단으로 두면 주기가 튀어
    // 마크 간격이 들쭉날쭉해지고, 그것이 곧 클릭이 된다.
    _psolaLerp(an, arr, i, sr) {
      const x = (i / sr - an.winSec / 2) / an.hopSec;
      const k0 = Math.floor(x);
      if (k0 < 0) return arr[0];
      if (k0 >= an.frames - 1) return arr[an.frames - 1];
      const a = arr[k0], b = arr[k0 + 1];
      if (!Number.isFinite(a)) return b;
      if (!Number.isFinite(b)) return a;
      return a + (b - a) * (x - k0);
    },

    // 샘플 i 의 목표 주기 배율. 1 이면 손대지 않는다.
    _psolaRatioAt(an, tgt, i, sr) {
      const t = this._psolaLerp(an, tgt, i, sr), o = this._psolaLerp(an, an.midi, i, sr);
      if (!Number.isFinite(t) || !Number.isFinite(o)) return 1;
      const d = Math.max(-this.PSOLA_MAX_SEMIS, Math.min(this.PSOLA_MAX_SEMIS, t - o));
      return Math.pow(2, d / 12);
    },

    // 유성 프레임이 이어지는 구간을 **샘플 범위**로. 프레임 k 의 중심은 k*hop + win/2 다.
    _psolaVoicedRuns(an, sr, len) {
      const runs = [];
      let k = 0;
      while (k < an.frames) {
        if (!an.voiced[k]) { k++; continue; }
        let j = k;
        while (j + 1 < an.frames && an.voiced[j + 1]) j++;
        const s0 = Math.max(0, Math.round((k * an.hopSec + an.winSec / 2) * sr));
        const s1 = Math.min(len, Math.round((j * an.hopSec + an.winSec / 2) * sr) + 1);
        if (s1 - s0 > 4) runs.push([s0, s1, k, j]);
        k = j + 1;
      }
      return runs;
    },

    // 피치마크(에폭) — 유성 구간에서 한 주기에 하나씩 찍는다.
    //
    // 🔴 피크는 **저역통과한 복사본**에서 찾는다. 원신호에서 찾으면 고차 배음의 봉우리에
    // 마크가 끌려가 주기가 반 토막 나고, 그러면 렌더가 한 옥타브 틀린다. 1극 필터를 셋
    // 겹쳐 −18 dB/oct 로 2·f0 을 충분히 눌렀다.
    // ⚠️ 필터의 위상 지연은 **상수**라 무해하다 — 분석과 합성이 같은 마크를 쓰므로 함께
    // 밀리고, 길이도 소리도 바뀌지 않는다. 영위상 필터를 쓸 이유가 없다.
    _psolaMarks(x, sr, an, s0, s1) {
      // 컷오프는 그 구간 f0 의 1.2 배. f0 가 없으면 마크를 찍지 않는다.
      let fsum = 0, fn = 0;
      for (let i = s0; i < s1; i += Math.max(1, Math.round(sr * an.hopSec))) {
        const f = this._psolaLerp(an, an.f0, i, sr);
        if (Number.isFinite(f) && f > 0) { fsum += f; fn++; }
      }
      if (!fn) return null;
      const fc = Math.min(sr * 0.45, (fsum / fn) * 1.2);
      const a = 1 - Math.exp(-2 * Math.PI * fc / sr);
      const lp = new Float32Array(s1 - s0);
      let y1 = 0, y2 = 0, y3 = 0;
      for (let i = s0; i < s1; i++) {
        y1 += a * (x[i] - y1); y2 += a * (y1 - y2); y3 += a * (y2 - y3);
        lp[i - s0] = y3;
      }
      const at = (i) => lp[i - s0];
      const f0At = (i) => {
        const f = this._psolaLerp(an, an.f0, i, sr);
        return (Number.isFinite(f) && f > 0) ? f : (fsum / fn);
      };
      // 첫 마크: 첫 한 주기 안의 최대
      let T = sr / f0At(s0);
      let hi = Math.min(s1 - 1, s0 + Math.round(T));
      let m = s0;
      for (let i = s0; i <= hi; i++) if (at(i) > at(m)) m = i;
      const marks = [m];
      // 다음 마크: 예측 위치 ±T/4 안의 최대. 창을 좁게 잡는 것이 핵심이다 —
      // 넓히면 옆 주기의 봉우리를 집어 마크가 건너뛴다.
      for (;;) {
        T = sr / f0At(marks[marks.length - 1]);
        const pred = marks[marks.length - 1] + T;
        const w = Math.max(1, Math.round(T / 4));
        const lo = Math.round(pred) - w, hiN = Math.round(pred) + w;
        if (hiN >= s1 || lo <= marks[marks.length - 1]) break;
        let n = Math.max(s0, lo);
        for (let i = Math.max(s0, lo); i <= Math.min(s1 - 1, hiN); i++) if (at(i) > at(n)) n = i;
        if (n <= marks[marks.length - 1]) break;
        marks.push(n);
      }
      return marks.length >= 2 ? marks : null;
    },

    // 한 유성 구간을 중첩가산으로 다시 만든다.
    //
    // 출력 마크를 **목표 주기**로 깔고, 각 출력 마크마다 시간상 가장 가까운 입력 마크
    // 주위의 2주기 Hann 그레인을 가져다 더한다. 길이는 건드리지 않으므로 출력 시각 →
    // 입력 시각 매핑은 항등이다.
    //
    // 🔴 단순 합이 아니라 **창 합으로 나눈다**(가중 평균 OLA). 고전 PSOLA 는 hop 이
    // 창 길이의 절반일 때만 평탄한데, 피치를 올리면 hop 이 짧아지고 내리면 길어져
    // 그 조건이 깨진다 — 그대로 두면 올릴수록 커지고 내릴수록 물결친다. 창 합으로
    // 나누면 배율과 무관하게 이득이 1 이 되고, 하네스 ⑦(레벨 보존)이 이것을 잰다.
    // 🔴 마크를 인자로 받는다 — 스테레오 두 채널이 **같은 마크**를 써야 위상이 맞는다.
    _psolaRenderRunWithMarks(x, out, sr, an, tgt, s0, s1, marks) {
      if (!marks || marks.length < 2) return false;
      const n = s1 - s0;
      const acc = new Float32Array(n), wsum = new Float32Array(n);
      const per = (j) => (j + 1 < marks.length ? marks[j + 1] - marks[j]
                                               : marks[j] - marks[j - 1]);
      let j = 0;
      let t = marks[0];
      for (;;) {
        while (j + 1 < marks.length && Math.abs(marks[j + 1] - t) <= Math.abs(marks[j] - t)) j++;
        const Tin = Math.max(2, per(j));
        const r = this._psolaRatioAt(an, tgt, Math.round(t), sr);
        const Tout = Math.max(2, Tin / r);
        // 그레인: 입력 마크 중심 ±Tin, Hann. 출력 마크 t 를 중심으로 놓는다.
        // 🔴 반폭은 **출력 주기**로 잡는다(합성 주기 창). 고전 PSOLA 는 입력 주기(Tin)를
        // 쓰지만, 그러면 이동이 커질수록 그레인이 출력 간격보다 길어져 같은 파형이 어긋난
        // 채 여러 겹 쌓인다 — 그 이음매가 **원본에 없던 고역**으로 들린다.
        //
        // 계측(B3 기준, 고역 비중 원본=100%):
        //        ±3     +5      +7     −5      −7
        //   Tin   91%   116%   170%   110%   121%
        //   Tout  91%   103%   110%    99%   113%   ← 채택
        // 작은 교정(±3 이하)에서는 차이가 없고, 중간 이동에서 확연히 낫다. min(Tin,Tout)
        // 은 내림에서 Tin 과 같아져 이점이 없다.
        const L = Math.max(2, Math.round(Tout));
        const inv2L = 1 / (2 * L);
        for (let d = -L; d <= L; d++) {
          const si = marks[j] + d;
          const di = Math.round(t) + d - s0;
          if (si < s0 || si >= s1 || di < 0 || di >= n) continue;
          const w = this._psolaHann((d + L) * inv2L);              // Hann, 길이 2L+1
          acc[di] += w * x[si];
          wsum[di] += w;
        }
        t += Tout;
        if (Math.round(t) >= s1) break;
      }
      // 창이 닿지 않은 샘플은 원본을 남긴다 — 구멍을 무음으로 두면 그것이 곧 클릭이다.
      for (let i = 0; i < n; i++) out[s0 + i] = wsum[i] > 1e-6 ? acc[i] / wsum[i] : x[s0 + i];
      // 🔴 구간 레벨을 원본에 맞춘다.
      //
      // 겹치는 그레인은 같은 파형을 서로 다른 위치에서 뜬 복사본이라, 목표 주기가 원
      // 주기와 어긋난 만큼 **상쇄**가 생긴다(PSOLA 고유의 성질이고 이동량에 비례한다 —
      // 계측: ±1 반음 −0.5~0.8 dB · ±3 반음 −1.0~2.9 dB). 그레인 반폭을 Tin·Tout·max·min
      // 으로 스윕해 봤지만 **넷 다 같았다** — 창 길이의 문제가 아니다.
      //
      // 피치를 바꾸는 일이 음량을 바꿔서는 안 되므로, 구간마다 스칼라 이득 하나로 RMS 를
      // 되돌린다. ⚠️ 이것은 **음량**을 고치는 것이지 상쇄 자체를 없애지 못한다 — 남는
      // 고역 손실은 하네스 ⑨가 따로 잰다.
      let ri = 0, ro = 0;
      for (let i = 0; i < n; i++) { const a = x[s0 + i], b = out[s0 + i]; ri += a * a; ro += b * b; }
      if (ro > 1e-12 && ri > 1e-12) {
        const g = Math.sqrt(ri / ro);
        for (let i = 0; i < n; i++) out[s0 + i] *= g;
      }
      // 가장자리는 원본과 크로스페이드한다. 유성/무성 경계는 마크가 끊기는 자리이고,
      // 거기서 파형이 튀면 곧바로 들린다(하네스 ⑥).
      const f = Math.max(1, Math.round(this.PSOLA_EDGE_FADE * sr));
      for (let i = 0; i < f && i < n; i++) {
        const g = i / f;
        out[s0 + i] = x[s0 + i] * (1 - g) + out[s0 + i] * g;
        const k = s1 - 1 - i;
        if (k > s0) out[k] = x[k] * (1 - g) + out[k] * g;
      }
      return true;
    },

    // 클립 하나를 보정해 새 버퍼로 돌려준다. 원본 버퍼는 건드리지 않는다.
    //
    //   raw    baseSourceId 의 원본 오디오 (🔴 이미 프린트된 결과가 아니다 — 재편집이
    //          아티팩트를 쌓지 않는 이유가 이것이다, 설계 §2)
    //   an     에디터가 보낸 분석(f0 · voiced · midi · hopSec · winSec · frames)
    //   notes  화면에 보이던 노트 목록(t0 · t1 · midi · target · strength · keepVibrato)
    //
    // ⚠️ 스테레오는 채널을 독립 처리하지 않는다 — 한 채널(모노 합)에서 뽑은 **같은
    // 마크**를 두 채널에 쓴다. 따로 찍으면 채널 간 위상이 어긋나 중앙이 비어 들린다
    // (설계 §5-4). Audio In 녹음은 대개 모노라 실사용 영향은 작지만 규칙은 규칙이다.
    _psolaRender(raw, an, notes) {
      if (!ctx || !raw || !an || !an.frames) return null;
      const sr = raw.sampleRate, len = raw.length, chN = raw.numberOfChannels;
      const tgt = this._psolaTargetMidi(an, notes);
      // 보정할 것이 하나도 없으면 렌더하지 않는다 — strength=0 이 진짜 무연산이 되는 자리.
      let any = false;
      for (let k = 0; k < an.frames; k++) {
        if (Number.isFinite(tgt[k]) && Math.abs(tgt[k] - an.midi[k]) > this.PSOLA_MIN_SHIFT) { any = true; break; }
      }
      if (!any) return null;
      // 마크는 모노 합에서 한 번만 찍는다(위 주석).
      let mono = raw.getChannelData(0);
      if (chN > 1) {
        const m = new Float32Array(len);
        for (let c = 0; c < chN; c++) { const d = raw.getChannelData(c); for (let i = 0; i < len; i++) m[i] += d[i]; }
        for (let i = 0; i < len; i++) m[i] /= chN;
        mono = m;
      }
      const out = ctx.createBuffer(chN, len, sr);
      for (let c = 0; c < chN; c++) out.getChannelData(c).set(raw.getChannelData(c));   // 기본은 원본 그대로
      for (const [s0, s1, k0, k1] of this._psolaVoicedRuns(an, sr, len)) {
        // 이 구간에 보정할 것이 있는가. 없으면 건드리지 않는다(비트 동일).
        let touch = false;
        for (let k = k0; k <= k1; k++) {
          if (Number.isFinite(tgt[k]) && Math.abs(tgt[k] - an.midi[k]) > this.PSOLA_MIN_SHIFT) { touch = true; break; }
        }
        if (!touch) continue;
        const marks = this._psolaMarks(mono, sr, an, s0, s1);
        if (!marks) continue;
        for (let c = 0; c < chN; c++) {
          this._psolaRenderRunWithMarks(raw.getChannelData(c), out.getChannelData(c), sr, an, tgt, s0, s1, marks);
        }
      }
      return out;
    },

    // ── Stage E 프린트 (설계 §6) — De-noise 와 같은 순서, 새로 만들 배관이 없다 ──
    //
    // 🔴 시간 기준에 함정이 있다. `an` 은 **클립의 구간만** 분석한 것이고(그래서
    // _pitchAnalysisSetup 이 [off, off+duration) 만 본다) 프레임 0 은 **클립 소스 시각 0**,
    // 즉 base 버퍼의 `off` 지점이다. 노트의 t0/t1 도 같은 기준이다(설계 §4).
    // base 버퍼 전체를 그대로 _psolaRender 에 넘기면 `off` 만큼 어긋난 곳을 보정한다 —
    // 조용히 틀리고, 파형만 봐서는 알아채기 어렵다. 그래서 **구간을 떼어 렌더하고 제자리에
    // 다시 끼운다.**
    //
    // 🔴 그리고 렌더는 언제나 **baseSourceId** 에서 한다(설계 §2). 이미 프린트된 결과 위에
    // 다시 렌더하면 아티팩트가 쌓인다. 분석도 같은 이유로 base 를 본다.
    _clipWindow(track, clip, sourceId) {
      const raw = this._rawBufferForSource(track, sourceId);
      if (!raw) return null;
      const sr = raw.sampleRate;
      const off = clip.sourceOffset != null ? clip.sourceOffset : (clip.offset || 0);
      const lo = Math.max(0, Math.round(off * sr));
      const hi = Math.min(raw.length, lo + Math.round((clip.duration || 0) * sr));
      if (hi - lo < 4) return null;
      return { raw, sr, lo, hi };
    },

    printClipPitch(trackId, clipId, an, notes, sig) {
      const track = this.tracks.find(t => t.id === trackId);
      const clip = track && (track.clips || []).find(c => c.id === clipId);
      if (!track || !clip || !an || !an.frames) return null;
      const baseId = (clip.pitch && clip.pitch.baseSourceId) || clip.sourceId;
      const win = this._clipWindow(track, clip, baseId);
      if (!win) return null;
      const { raw, sr, lo, hi } = win;
      const chN = raw.numberOfChannels;

      // 클립 구간만 떼어 낸다 — _psolaRender 는 "프레임 0 = 버퍼 0" 을 가정한다.
      const part = ctx.createBuffer(chN, hi - lo, sr);
      for (let c = 0; c < chN; c++) part.getChannelData(c).set(raw.getChannelData(c).subarray(lo, hi));

      const done = this._psolaRender(part, an, notes);
      if (!done) return null;   // 보정할 것이 없다 — 프린트하지 않는다(무연산)

      // 원본과 같은 길이로 되돌린다. 길이가 바뀌면 clip.sourceOffset / duration 이 전부
      // 어긋나므로, 구간 밖은 base 그대로 두고 구간만 갈아 끼운다.
      const out = ctx.createBuffer(chN, raw.length, sr);
      for (let c = 0; c < chN; c++) {
        const o = out.getChannelData(c);
        o.set(raw.getChannelData(c));
        o.set(done.getChannelData(c), lo);
      }

      const prev = (track.sources || []).find(s => s.id === clip.sourceId);
      const sourceId = this._registerSource(track, {
        id: this._sourceId(), duration: raw.length / sr,
        sampleRate: sr, channels: chN,
        fileName: (prev && prev.fileName) || track.name || null,
        filePath: null, needsAudio: false,
      }, out);
      if (!clip.pitch) clip.pitch = { baseSourceId: baseId, printedSourceId: null, notes: [], edits: [], defaults: pitchDefaults(null), layout: [], analysis: null };
      clip.pitch.baseSourceId = baseId;      // 🔴 원본은 바뀌지 않는다 — 재편집이 원본에서 다시 그린다
      clip.pitch.printedSourceId = sourceId;
      clip.pitch.printedSig = sig || null;
      clip.sourceId = sourceId;
      this._pendingConsolidations.push({ trackId: track.id, sourceId, suffix: "Pitched" });
      this._ensureBaked(track);
      return sourceId;
    },

    // ── 슬라이스 렌더 (v2.8.1) — 5분 클립이 5.5 s 다. 동기로 돌리면 그만큼 앱이 언다 ──
    //
    // 자르는 단위는 **유성 구간**이다. 구간끼리 독립이라 중간에 끊어도 결과가 달라지지
    // 않고, 보통 1~2초짜리라 한 조각이 수십 ms 로 끝난다.
    //
    // 🔴 양보는 setTimeout 이 아니라 MessageChannel 이다(v2.4.4). Chromium 은 완전히
    // 가려진 창의 타이머를 초당 1회로 스로틀하는데, 이 렌더는 **스튜디오 창**에서 돌고
    // Pitch Editor 는 그 위에 뜬 자식 창이다 — setTimeout 으로 짰으면 Apply 를 누른 순간
    // 렌더가 기어갔을 것이다. MessageChannel 은 스로틀 대상이 아니고 4 ms 클램프도 없다.
    _psolaPrintSetup(trackId, clipId, an, notes, sig) {
      const track = this.tracks.find(t => t.id === trackId);
      const clip = track && (track.clips || []).find(c => c.id === clipId);
      if (!track || !clip || !ctx || !an || !an.frames) return null;
      const baseId = (clip.pitch && clip.pitch.baseSourceId) || clip.sourceId;
      const win = this._clipWindow(track, clip, baseId);
      if (!win) return null;
      const { raw, sr, lo, hi } = win;
      const chN = raw.numberOfChannels;
      const tgt = this._psolaTargetMidi(an, notes);
      const runs = this._psolaVoicedRuns(an, sr, hi - lo).filter(([s0, s1, k0, k1]) => {
        for (let k = k0; k <= k1; k++) {
          if (Number.isFinite(tgt[k]) && Math.abs(tgt[k] - an.midi[k]) > this.PSOLA_MIN_SHIFT) return true;
        }
        return false;   // 이 구간은 손대지 않는다 — 원본 그대로 남는다
      });
      if (!runs.length) return null;   // 보정할 것이 없다
      // 구간만 떼어 작업하고 마지막에 제자리로 돌려놓는다(printClipPitch 와 같은 이유).
      const part = ctx.createBuffer(chN, hi - lo, sr);
      const work = ctx.createBuffer(chN, hi - lo, sr);
      for (let c = 0; c < chN; c++) {
        part.getChannelData(c).set(raw.getChannelData(c).subarray(lo, hi));
        work.getChannelData(c).set(part.getChannelData(c));   // 기본은 원본 그대로
      }
      let mono = part.getChannelData(0);
      if (chN > 1) {
        const m = new Float32Array(hi - lo);
        for (let c = 0; c < chN; c++) { const d = part.getChannelData(c); for (let i = 0; i < m.length; i++) m[i] += d[i]; }
        for (let i = 0; i < m.length; i++) m[i] /= chN;
        mono = m;
      }
      return { track, clip, raw, sr, lo, hi, chN, an, tgt, runs, part, work, mono, baseId, sig: sig || null, i: 0 };
    },

    // 유성 구간 몇 개를 처리한다. 다 끝났으면 true.
    _psolaPrintStep(st, count) {
      const end = Math.min(st.runs.length, st.i + Math.max(1, count));
      for (; st.i < end; st.i++) {
        const [s0, s1] = st.runs[st.i];
        const marks = this._psolaMarks(st.mono, st.sr, st.an, s0, s1);
        if (!marks) continue;
        for (let c = 0; c < st.chN; c++) {
          this._psolaRenderRunWithMarks(st.part.getChannelData(c), st.work.getChannelData(c),
                                        st.sr, st.an, st.tgt, s0, s1, marks);
        }
      }
      return st.i >= st.runs.length;
    },

    // 작업 결과를 원본 길이로 되돌려 새 소스로 등록한다(printClipPitch 의 뒷부분과 동일).
    _psolaPrintFinish(st) {
      const { track, clip, raw, sr, lo, chN, baseId } = st;
      const out = ctx.createBuffer(chN, raw.length, sr);
      for (let c = 0; c < chN; c++) {
        const o = out.getChannelData(c);
        o.set(raw.getChannelData(c));
        o.set(st.work.getChannelData(c), lo);
      }
      const prev = (track.sources || []).find(s => s.id === clip.sourceId);
      const sourceId = this._registerSource(track, {
        id: this._sourceId(), duration: raw.length / sr,
        sampleRate: sr, channels: chN,
        fileName: (prev && prev.fileName) || track.name || null,
        filePath: null, needsAudio: false,
      }, out);
      if (!clip.pitch) clip.pitch = { baseSourceId: baseId, printedSourceId: null, notes: [], edits: [], defaults: pitchDefaults(null), layout: [], analysis: null };
      clip.pitch.baseSourceId = baseId;
      clip.pitch.printedSourceId = sourceId;
      clip.pitch.printedSig = st.sig || null;
      clip.sourceId = sourceId;
      this._pendingConsolidations.push({ trackId: track.id, sourceId, suffix: "Pitched" });
      this._ensureBaked(track);
      return sourceId;
    },

    printClipPitchAsync(trackId, clipId, an, notes, onProgress, sig) {
      const st = this._psolaPrintSetup(trackId, clipId, an, notes, sig);
      if (!st) return Promise.resolve(null);
      const SLICE_MS = 90;
      const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
      // setTimeout 은 MessageChannel 이 없는 node 하네스용 폴백이다(분석 쪽과 같은 방식).
      const chan = (typeof MessageChannel === "function") ? new MessageChannel() : null;
      let onTick = null;
      if (chan) {
        chan.port1.onmessage = () => { const f = onTick; onTick = null; if (f) f(); };
        if (chan.port1.start) chan.port1.start();
      }
      const yieldToLoop = (fn) => { if (!chan) { setTimeout(fn, 0); return; } onTick = fn; chan.port2.postMessage(0); };
      const close = () => { if (chan) { try { chan.port1.close(); chan.port2.close(); } catch (_) {} } };
      const step = () => new Promise((resolve) => {
        yieldToLoop(() => {
          const until = now() + SLICE_MS;
          let done = false;
          while (!done) { done = this._psolaPrintStep(st, 2); if (now() >= until) break; }
          if (onProgress) { try { onProgress(st.i, st.runs.length); } catch (_) {} }
          resolve(done);
        });
      });
      const loop = () => step().then((done) => (done ? (close(), this._psolaPrintFinish(st)) : loop()));
      return loop();
    },

    // 프린트를 되돌린다 — **오디오만**. 편집(edits · layout · defaults)은 그대로 남아
    // 바로 다시 Apply 할 수 있다. 원본 WAV 는 애초에 손대지 않았으므로 되돌릴 것이 없다.
    revertClipPitch(trackId, clipId) {
      const track = this.tracks.find(t => t.id === trackId);
      const clip = track && (track.clips || []).find(c => c.id === clipId);
      if (!track || !clip || !clip.pitch) return false;
      const baseId = clip.pitch.baseSourceId;
      if (!baseId || clip.sourceId === baseId) return false;
      if (!this._rawBufferForSource(track, baseId)) return false;
      clip.sourceId = baseId;
      clip.pitch.printedSourceId = null;
      clip.pitch.printedSig = null;     // 프린트된 것이 없으니 지문도 없다
      this._ensureBaked(track);
      return true;
    },

    // Stage D — store the user's pitch edits on the clip (설계 §4-1).
    //
    // What is stored is NOT the notes. Notes are derived from the analysis and are rebuilt
    // from scratch on every Analyze; what the user owns is the set of DEPARTURES from what
    // the detector proposed, each anchored to a span of clip-source time. Defaults are not
    // stored at all — the editor filters them out — so the presence of an entry here means
    // "the user touched this", which is the distinction `target` alone cannot carry (the
    // segmenter fills target with Math.round(midi) for every note).
    //
    // ⚠️ This does NOT change what anyone hears. Stage E is what prints corrected audio;
    // until then these are notes-on-paper. That is also why audio-bridge needs no
    // syncTrackToNative here — see the wrapper.
    setClipPitchEdits(trackId, clipId, edits) {
      const track = this.tracks.find((t) => t.id === trackId);
      const clip = track && (track.clips || []).find((c) => c.id === clipId);
      if (!clip) return false;
      const list = Array.isArray(edits) ? edits : [];
      const clean = [];
      for (const e of list) {
        const t0 = Number(e && e.t0), t1 = Number(e && e.t1);
        if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) continue;
        clean.push({
          t0, t1,
          target: Number.isFinite(e.target) ? e.target : null,
          strength: Number.isFinite(e.strength) ? e.strength : 1,
          keepVibrato: e.keepVibrato !== false,
        });
      }
      if (!clip.pitch) clip.pitch = { baseSourceId: clip.sourceId || null, printedSourceId: null, notes: [], edits: [], defaults: pitchDefaults(null), layout: [], analysis: null };
      clip.pitch.edits = clean;
      return true;
    },

    // v2.7.3 — the clip-wide defaults those edits are departures FROM (설계 §4, pitchDefaults).
    //
    // ⚠️ Like setClipPitchEdits this changes nothing anyone can hear: strength and keepVibrato
    // only acquire meaning when Stage E renders the correction. That is why the audio-bridge
    // wrapper for this deliberately carries no syncTrackToNative — 🔴 Stage E must add one to
    // both wrappers the moment a call here starts moving samples.
    setClipPitchDefaults(trackId, clipId, defaults) {
      const track = this.tracks.find((t) => t.id === trackId);
      const clip = track && (track.clips || []).find((c) => c.id === clipId);
      if (!clip) return false;
      if (!clip.pitch) clip.pitch = { baseSourceId: clip.sourceId || null, printedSourceId: null, notes: [], edits: [], defaults: pitchDefaults(null), layout: [], analysis: null };
      clip.pitch.defaults = pitchDefaults(defaults);
      return true;
    },

    // v2.7.5 — the spans whose note boundaries the user owns (설계 §4-2). Split and merge write
    // here; everything else writes to edits[].
    //
    // ⚠️ Still nothing audible — Stage E is what renders. Same reason as the two setters above
    // that the audio-bridge wrappers carry no syncTrackToNative; 🔴 all three need one the day
    // a pitch edit starts moving samples.
    setClipPitchLayout(trackId, clipId, layout) {
      const track = this.tracks.find((t) => t.id === trackId);
      const clip = track && (track.clips || []).find((c) => c.id === clipId);
      if (!clip) return false;
      if (!clip.pitch) clip.pitch = { baseSourceId: clip.sourceId || null, printedSourceId: null, notes: [], edits: [], defaults: pitchDefaults(null), layout: [], analysis: null };
      clip.pitch.layout = pitchLayout(layout);
      return true;
    },

    // Same analysis, run in slices so the UI stays alive and can show progress.
    //
    // MEASURED (v2.0.1, Stage B): a 5-minute take is 28,120 frames and takes ~4.2 s — 1.4% of
    // realtime, but 4.2 s of a FROZEN window if run in one go. 설계 §5-1 left the choice open
    // until this number existed; a Web Worker is not worth its plumbing (a second bundle to
    // build, package and keep in sync, plus transferring the decimated buffer) for a cost that
    // yielding to the event loop removes just as well. Typical clips are far shorter — a 30 s
    // take lands around 0.4 s.
    //
    // `onProgress(done, total)` is called between slices, never during one.
    //
    // ⚠️ The yield is a MessageChannel port, NOT setTimeout (v2.4.4). Two reasons, and the
    // first one cost a user five minutes of watching a progress bar crawl:
    //  1. Chromium throttles setTimeout to ONE WAKE PER SECOND in a page it considers
    //     hidden, and a window fully covered by another one counts as hidden. This analysis
    //     runs in the STUDIO window (app.jsx REQUEST_PITCH_ANALYZE), and every satellite
    //     window is a `parent:` child that sits on top of it — so maximising the Pitch
    //     Editor hid the very window doing the work. 90 ms of arithmetic per 1000 ms wake
    //     turned 3.5 s into 31 s, and worse once Chromium's five-minute "intensive
    //     throttling" (one wake per MINUTE) took over. electron/main.js now also sets
    //     backgroundThrottling:false, which fixes it at the window level; this keeps the
    //     analysis honest even in a renderer that never got that flag.
    //  2. setTimeout(0) nested more than five deep is clamped to 4 ms by spec, so every 90 ms
    //     of work also paid ~4 ms of dead time. A port message has no such clamp.
    // A MessagePort task is still a macrotask, so it yields to rendering — the whole point of
    // slicing — unlike a resolved promise, which would starve it.
    analyzeClipPitchAsync(trackId, clipId, opts, onProgress) {
      const st = this._pitchAnalysisSetup(trackId, clipId, opts);
      if (!st) return Promise.resolve(null);
      const SLICE_MS = 90;   // long enough to be efficient, short enough to feel responsive
      const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

      // setTimeout is the fallback for plain-node harnesses, which have no MessageChannel.
      const chan = (typeof MessageChannel === "function") ? new MessageChannel() : null;
      let onTick = null;
      if (chan) {
        chan.port1.onmessage = () => { const f = onTick; onTick = null; if (f) f(); };
        if (chan.port1.start) chan.port1.start();
      }
      const yieldToLoop = (fn) => {
        if (!chan) { setTimeout(fn, 0); return; }
        onTick = fn;
        chan.port2.postMessage(0);
      };
      const close = () => { if (chan) { try { chan.port1.close(); chan.port2.close(); } catch (_) {} } };

      const step = () => new Promise((resolve) => {
        yieldToLoop(() => {
          const until = now() + SLICE_MS;
          while (st.k < st.frames) {
            this._pitchAnalysisStep(st, 64);
            if (now() >= until) break;
          }
          if (onProgress) { try { onProgress(st.k, st.frames); } catch (_) {} }
          resolve(st.k >= st.frames);
        });
      });
      const loop = () => step().then((done) => {
        if (!done) return loop();
        close();
        return this._pitchAnalysisFinish(st);
      });
      // Without this the ports would leak if a slice ever threw mid-analysis.
      return loop().catch((err) => { close(); throw err; });
    },

    denoiseProfileInfo(trackId) {
      const p = this._denoiseProfiles && this._denoiseProfiles[trackId];
      return p ? { seconds: p.seconds, sampleRate: p.sampleRate, clipId: p.clipId } : null;
    },

    // Print a de-noised copy of the clip's source and repoint the clip at it.
    // `amount` (0..1) drives both the over-subtraction factor and the spectral floor:
    // gentle removes a little and stays clean, strong removes more and risks artefacts.
    denoiseClip(trackId, clipId, opts) {
      const track = this.tracks.find(t => t.id === trackId);
      const clip = track && (track.clips || []).find(c => c.id === clipId);
      if (!track || !clip) return null;
      const store = this._denoiseProfiles && this._denoiseProfiles[trackId];
      if (!store) return null;
      const raw = this._rawBufferForSource(track, clip.sourceId);
      if (!raw) return null;
      if (raw.sampleRate !== store.sampleRate) return null; // profile came from another rate
      const N = store.fftSize;
      const amount = Math.max(0, Math.min(1, (opts && opts.amount != null) ? +opts.amount : 0.6));
      const over = 1 + amount * 2;                              // 1× .. 3× over-subtraction
      const floorGain = Math.pow(10, -(6 + amount * 18) / 20);  // −6 dB (gentle) .. −24 dB
      const out = ctx.createBuffer(raw.numberOfChannels, raw.length, raw.sampleRate);
      for (let c = 0; c < raw.numberOfChannels; c++) {
        this._denoiseChannel(raw.getChannelData(c), out.getChannelData(c), store.prof, N, over, floorGain);
      }
      const prev = (track.sources || []).find(s => s.id === clip.sourceId);
      const sourceId = this._registerSource(track, {
        id: this._sourceId(), duration: raw.length / raw.sampleRate,
        sampleRate: raw.sampleRate, channels: raw.numberOfChannels,
        fileName: (prev && prev.fileName) || track.name || null,
        filePath: null, needsAudio: false,
      }, out);
      clip.sourceId = sourceId;
      // 🔴 v2.8.1 — 피치 보정의 "원본"도 여기로 옮긴다.
      //
      // 피치 렌더는 언제나 baseSourceId 에서 한다(설계 §2 — 재편집이 아티팩트를 쌓지
      // 않는 이유). 그런데 사용자가 **피치를 먼저 건드린 뒤 De-noise** 하면 baseSourceId
      // 는 De-noise 이전 오디오를 가리킨 채 남고, 그 상태에서 Apply 하면 **De-noise 가
      // 통째로 사라진다.** 잡음이 되돌아오는데 아무 경고도 없다.
      //
      // De-noise 한 결과가 이제 "사용자가 부른 테이크"이므로 그것을 새 원본으로 삼는다.
      // 편집(edits · layout · defaults)은 시간 앵커라 그대로 살아남고, 다음 Analyze 가
      // 새 원본을 다시 잰다.
      if (clip.pitch) { clip.pitch.baseSourceId = sourceId; clip.pitch.printedSourceId = null; }
      this._pendingConsolidations.push({ trackId: track.id, sourceId, suffix: "De-noised" });
      this._ensureBaked(track);
      return sourceId;
    },

    // Are these clips a plain re-join of split-adjacent pieces? Same source, no timeline
    // gap, each one picks up in the source exactly where the previous ended, AND they all
    // carry the same per-clip state — i.e. nothing was moved, trimmed or re-levelled since
    // the split. Then merging is a single continuous source read: no new file, no re-render.
    // Any other shape needs a fresh render, because one source-read clip cannot express
    // "sourceA[..] then sourceB[..]" — nor "this half at -6 dB and that half at 0".
    //
    // 🔴 v2.7.6 — the gain test used to be missing, and that was a silent audio bug, not a
    // missed optimisation. The heal path builds ONE clip carrying ONE gain (first.gain), so
    // healing a run whose gains differ threw the others away: joining A(0 dB)+B(−12 dB) played
    // B at 0 dB, and joining B(−12 dB)+C(0 dB) dragged C down to −12 dB. Both were reported
    // from the field (2026-09-22). The render path has always baked each clip's own gain in
    // (_renderClipsToSource), so the fix is to stop calling these runs healable and let that
    // path have them.
    //
    // muted / params / automation are tested for the same reason. ⚠️ They are DORMANT today —
    // nothing in the UI sets clip.muted or clip.params, so those branches cannot fire yet.
    // They are here so that wiring one of those features later cannot quietly reopen this bug.
    // 🔴 But see 버그.md `B-Join-RenderIgnoresMute` first: _renderClipsToSource does not honour
    // clip.muted, so the day clip mute becomes reachable, sending it down the render path needs
    // that fixed in the same change.
    _isHealableRun(clips) {
      const gainOf = (c) => (c.gain == null ? 1 : c.gain);
      const first = clips[0];
      for (const c of clips) {
        if (Math.abs(gainOf(c) - gainOf(first)) > 1e-4) return false;
        if (!!c.muted !== !!first.muted) return false;
        if (!!c.params !== !!first.params) return false;
        if (!!(c.automation && c.automation.length) !== !!(first.automation && first.automation.length)) return false;
      }
      for (let i = 1; i < clips.length; i++) {
        const prev = clips[i - 1], cur = clips[i];
        if (cur.sourceId !== prev.sourceId) return false;
        const gap = (cur.start || 0) - ((prev.start || 0) + (prev.duration || 0));
        if (Math.abs(gap) > 1e-3) return false;
        const prevOff = prev.sourceOffset != null ? prev.sourceOffset : (prev.offset || 0);
        const curOff = cur.sourceOffset != null ? cur.sourceOffset : (cur.offset || 0);
        if (Math.abs(curOff - (prevOff + (prev.duration || 0))) > 1e-3) return false;
      }
      return true;
    },

    // Why a merge would be refused, as a checkable result the UI can turn into a
    // specific message (and could use to disable the menu item). Kept separate from the
    // mutator so the reason is never guessed from a bare null.
    canConsolidateClips(trackId, clipIds) {
      const t = this.tracks.find(x => x.id === trackId);
      if (!t) return { ok: false, reason: "track" };
      if (!this._clipEditable(t)) return { ok: false, reason: "locked" };   // v2.13.5 — see splitClip
      const ids = Array.isArray(clipIds) ? clipIds : [];
      const picked = t.clips.filter(c => ids.includes(c.id) && (c.duration || 0) > 0)
        .sort((a, b) => (a.start || 0) - (b.start || 0));
      if (picked.length < 2) return { ok: false, reason: "few" };
      // Same lane only. Selecting across two Take LANES is not reachable from the UI (a Take
      // Lane row is display-only; the main lane renders _activeClips), so what this actually
      // guards is a mix of BASE clips (takeId=null, always rendered) and ACTIVE-take clips —
      // side by side in the main lane, and exactly the Loop-Punch Comp layout (v1.36.0: base
      // outside the region, one take clip per pass inside). Merging those is broken either
      // way: tag the result null and the take's audio plays under EVERY other take (doubled);
      // tag it with the takeId and the base audio vanishes when the user switches takes.
      const lane = picked[0].takeId || null;
      if (picked.some(c => (c.takeId || null) !== lane)) return { ok: false, reason: "lane" };
      // An unselected clip inside the span would be overrun: the merged clip covers
      // first.start..last.end, so _reindexClips would shove that clip to the right, off its
      // timeline position, while its slot inside the merge is rendered as silence
      // (v1.37.0 field report: "중간 clip이 그대로 남아 있음" — it had actually been displaced).
      // Join already refuses the same shape via its `between` check; match it.
      const from = picked[0].start, to = picked[picked.length - 1].start + (picked[picked.length - 1].duration || 0);
      const straddled = t.clips.filter(c => !picked.includes(c) && (c.duration || 0) > 0
        && this._isActiveClip(t, c)
        && (c.start || 0) < to - 1e-6 && (c.start || 0) + (c.duration || 0) > from + 1e-6);
      if (straddled.length) return { ok: false, reason: "between", count: straddled.length };
      // "heal" = cheap path (no new file); "render" = writes a consolidated WAV. Reported so
      // the UI can tell the user which one will happen before they commit.
      return { ok: true, picked, lane, strategy: this._isHealableRun(picked) ? "heal" : "render" };
    },

    // Split the ACTIVE clips around [inPt, outPt] and hand back the pieces separately.
    // Punch used to DROP whatever fell inside the region, which threw the pre-punch audio
    // away for good (v1.40.0 user report: "원본을 선택할 수 있는 방법이 필요합니다"). The
    // audio itself always survived — the source stays registered and the WAV stays on disk —
    // but nothing pointed at it any more. Returning the inside pieces lets the caller keep
    // them as a take instead.
    //
    // Piece identity: the first piece cut from a clip reuses that clip's id (so selection and
    // undo stay stable); extra pieces get fresh ids. A piece whose start MOVES off the
    // original origin clears recordedStart/recordedOffsetMs, so its Recording Offset Cal.
    // badge cannot mislead (same rule as deleteRange).
    //
    // v1.46.1 — `outside` (live clips the region never touches) and `remnants` (the leading /
    // trailing pieces left over from a clip the region DID cut) are returned separately. They
    // used to share one array, and attachLoopPunchRecording detaches everything in it to
    // takeId=null as "the shared base". With takes grouped per clip that destroyed unrelated
    // groups: a second punch elsewhere on the track detached the FIRST punch group's selected
    // take, so that take vanished from its lanes and its audio stuck to the main lane as an
    // extra clip (사용자 시험 T-1.46.0-3). Only remnants are base material; other regions'
    // takes must keep their takeId.
    _sliceActiveAtRegion(track, inPt, outPt) {
      const untouched = [], outside = [], remnants = [], inside = [];
      for (const c of track.clips) {
        if (!this._isActiveClip(track, c)) { untouched.push(c); continue; }
        const cS = c.start, cE = c.start + (c.duration || 0);
        if (cE <= inPt || cS >= outPt) { outside.push(c); continue; }
        const curOff = (c.sourceOffset != null ? c.sourceOffset : (c.offset || 0));
        let first = true;
        const idFor = () => (first ? (first = false, c.id) : this._cid());
        if (cS < inPt) {
          remnants.push(this._normalizeClip({ ...c, id: idFor(), start: cS, end: inPt,
            duration: inPt - cS, sourceOffset: curOff, offset: curOff }, c.sourceId, 0));
        }
        const mS = Math.max(cS, inPt), mE = Math.min(cE, outPt);
        if (mE - mS > 1e-6) {
          const mOff = curOff + (mS - cS);
          const moved = mS > cS + 1e-9;
          inside.push(this._normalizeClip({ ...c, id: idFor(), start: mS, end: mE,
            duration: mE - mS, sourceOffset: mOff, offset: mOff,
            ...(moved ? { recordedStart: null, recordedOffsetMs: null } : {}) }, c.sourceId, 0));
        }
        if (cE > outPt) {
          const rOff = curOff + (outPt - cS);
          remnants.push(this._normalizeClip({ ...c, id: idFor(), start: outPt, end: cE,
            duration: cE - outPt, sourceOffset: rOff, offset: rOff,
            recordedStart: null, recordedOffsetMs: null, params: null, automation: null }, c.sourceId, 0));
        }
      }
      return { untouched, outside, remnants, inside };
    },

    // Park displaced region audio in a take so the user can select it back. Pieces that
    // already belong to a take keep it (that take simply survives, shrunk to the region);
    // pieces from the shared base go into a new take flagged `kind: "original"`, which
    // _normalizeTrackLayout names "Original" instead of consuming a Take A/B/C letter.
    // `separate: true` forces EVERY displaced piece onto the new "Original" take, even one
    // that already belonged to a take. Single punch needs this: its new clip joins the ACTIVE
    // take, so a displaced piece left on that same take would sit under it and both would
    // sound (v1.40.1 user report: "take A가 원본 트랙에 sum 됩니다"). Loop-punch does not —
    // its passes are brand-new takes, so nothing collides and keeping a piece on its own take
    // preserves that take's identity.
    _parkDisplacedAsTakes(track, inside, { separate = false } = {}) {
      if (!inside.length) return null;
      let originalId = null;
      const newTake = () => {
        if (!originalId) {
          originalId = this._takeId();
          track.takes = [...(track.takes || []), {
            id: originalId, name: "Original", index: (track.takes || []).length, kind: "original",
          }];
        }
        return originalId;
      };
      const out = inside.map(c => {
        if (c.takeId && !separate) return c;           // already a take → it survives as-is
        return { ...c, takeId: newTake() };
      });
      return { clips: out, originalId };
    },

    // ---- Comp Flatten (Phase 7 Stage 4, v1.39.0) ---------------------------------
    // Commit the comp: the ACTIVE take plus the shared base become ordinary audio, and the
    // alternate takes are dropped. This is the one operation allowed to merge across lanes —
    // Merge refuses that because the alternatives are still live, and here discarding them
    // IS the point. Undoable, and the recorded WAVs stay on disk (only project references
    // change), so nothing is destroyed that Undo or a re-import cannot bring back.
    canFlattenComp(trackId) {
      const t = this.tracks.find(x => x.id === trackId);
      if (!t) return { ok: false, reason: "track" };
      if (!Array.isArray(t.takes) || !t.takes.length) return { ok: false, reason: "noTakes" };
      // Comp-aware: with a comp active this flattens the COMPED audio (each region's take),
      // otherwise the single active lane. Both come through _renderClips.
      const active = this._renderClips(t).filter(c => (c.duration || 0) > 0)
        .sort((a, b) => (a.start || 0) - (b.start || 0));
      if (!active.length) return { ok: false, reason: "empty" };
      // Verify EVERY raw up front: _renderClipsToSource mutates the track (registers a
      // source, queues a disk write), so a failure discovered halfway would leave the track
      // half-flattened. Refuse before touching anything.
      if (active.some(c => !this._rawBufferForSource(t, c.sourceId))) return { ok: false, reason: "raw" };
      // Only TAKE material is consolidated. Plain clips (takeId=null) are carried across
      // untouched — v1.46.2: they used to join any run they happened to touch, so flattening
      // a punch somewhere else silently welded two unrelated neighbouring clips into one
      // (사용자 시험 T-1.46.0-4: "punch와 무관한 4·5번째 클립이 합쳐짐"). Committing a comp
      // must only rewrite the takes it commits.
      const groups = this._takeGroups(t);
      const groupOf = (c) => (c.takeId
        ? groups.findIndex(g => g.takes.some(k => k.id === c.takeId))
        : -1);
      const passthrough = active.filter(c => !c.takeId);
      const takeClips = active.filter(c => c.takeId);
      // Contiguous runs WITHIN one Take Group: a gap between clips (a deleted or moved clip)
      // stays a gap, so silence is never baked into a WAV and the empty span remains usable,
      // and two different clips' takes never fuse even when they butt up.
      const runs = [];
      let cur = takeClips.length ? [takeClips[0]] : null;
      for (let i = 1; i < takeClips.length; i++) {
        const prev = takeClips[i - 1], c = takeClips[i];
        const contiguous = (c.start || 0) - ((prev.start || 0) + (prev.duration || 0)) <= 1e-3;
        if (contiguous && groupOf(c) === groupOf(prev)) cur.push(c);
        else { runs.push(cur); cur = [c]; }
      }
      if (cur) runs.push(cur);
      // groupCount = how many takes SURVIVE (one selected take per clip/region, v1.46.0), so
      // the confirmation can say how many are actually dropped.
      return { ok: true, runs, passthrough, takeCount: t.takes.length, clipCount: active.length,
        groupCount: Math.max(1, groups.length) };
    },

    flattenComp(trackId) {
      const check = this.canFlattenComp(trackId);
      if (!check.ok) return null;
      const t = this.tracks.find(x => x.id === trackId);
      // Clips that were never part of a take keep their identity, position and source —
      // flatten has nothing to commit for them (v1.46.2).
      const out = (check.passthrough || []).map(c => ({ ...c }));
      for (const run of check.runs) {
        if (run.length === 1) {
          // Nothing to merge — just detach it from its take so it survives as plain audio.
          // No re-render, so the audio stays bit-identical.
          out.push({ ...run[0], takeId: null });
          continue;
        }
        const sid = this._renderClipsToSource(t, run);
        if (!sid) return null;
        const first = run[0], last = run[run.length - 1];
        const dur = (last.start + (last.duration || 0)) - first.start;
        out.push({
          id: this._cid(), start: first.start, end: first.start + dur,
          offset: 0, sourceId: sid, sourceOffset: 0, duration: dur,
          gain: 1.0, muted: !!first.muted, takeId: null,
          params: null, automation: null,
        });
      }
      // Alternate takes' clips are simply not carried over — that is the commit.
      t.clips = out.sort((a, b) => (a.start || 0) - (b.start || 0));
      t.takes = [];
      t.activeTakeId = null;
      t.comp = null;
      this._normalizeTrackLayout(t);
      this._ensureBaked(t);
      if (this.isPlaying) this._scheduleAutomation();
      return out.map(c => c.id);
    },

    // Phase 7 — the single user-facing merge (v1.37.3: Join and Consolidate unified).
    // Picks the strategy itself: a plain re-join of split pieces reads the source straight
    // through (nothing written to disk), anything else renders the selection — and the
    // silence between the clips — into one new source. Non-destructive w.r.t. the ORIGINAL
    // files either way, and every other clip is left alone.
    consolidateClips(trackId, clipIds) {
      const check = this.canConsolidateClips(trackId, clipIds);
      if (!check.ok) return null;
      const t = this.tracks.find(x => x.id === trackId);
      const { picked, lane, strategy } = check;
      const first = picked[0], last = picked[picked.length - 1];
      const dur = (last.start + (last.duration || 0)) - first.start;
      let merged;
      if (strategy === "heal") {
        // Split-adjacent pieces, untouched since the split: one continuous source read.
        const firstOff = first.sourceOffset != null ? first.sourceOffset : (first.offset || 0);
        merged = {
          id: this._cid(), start: first.start, end: first.start + dur,
          offset: firstOff, sourceId: first.sourceId, sourceOffset: firstOff, duration: dur,
          gain: first.gain ?? 1.0, muted: !!first.muted, takeId: lane,
          params: first.params, automation: first.automation,
        };
      } else {
        const sid = this._renderClipsToSource(t, picked);
        if (!sid) return null;   // missing raw — leave the clips untouched rather than lose audio
        merged = {
          id: this._cid(), start: first.start, end: first.start + dur,
          offset: 0, sourceId: sid, sourceOffset: 0, duration: dur,
          gain: 1.0, muted: !!first.muted, takeId: lane,
          params: null, automation: null,
        };
      }
      t.clips = [...t.clips.filter(c => !picked.includes(c)), merged]
        .sort((x, y) => (x.start || 0) - (y.start || 0));
      this._normalizeTrackLayout(t);
      this._ensureBaked(t);
      if (this.isPlaying) this._scheduleAutomation();
      return merged.id;
    },

    // Kept as the entry point for the merge TOOL (J: click a clip to merge it with its
    // neighbour), which supplies exactly two clip ids. Everything below is now one code
    // path — consolidateClips picks heal-vs-render itself, so the tool and the menu can
    // never disagree about what a merge does. Returns the merged clip id, or null.
    joinClips(trackId, clipIdA, clipIdB) {
      return this.consolidateClips(trackId, [clipIdA, clipIdB]);
    },

    setClipParam(trackId, clipId, key, val) {
      const t = this.tracks.find(x => x.id === trackId); if (!t) return;
      const clip = t.clips.find(c => c.id === clipId); if (!clip) return;
      if (!clip.params) clip.params = {};
      clip.params[key] = val;
      t.clips = [...t.clips];
      if (this.isPlaying) this._scheduleAutomation();
    },

    // ============================================================
    //  Phase 5 — clip editing (전략 B: layout bake)
    //  clips[] is the non-destructive source of truth. On edit we re-bake a
    //  flattened t.buffer (each clip's source slice placed at its timeline start,
    //  + micro fade + clip.gain) so the existing single-source playback / Export /
    //  native loadTrack path keeps working (buffer-time == timeline-time).
    // ============================================================
    _MICRO_FADE: 0.004,   // 4ms click/pop guard where a clip meets SILENCE
    // Phase 7 — equal-power crossfade where two different audios butt together (comp
    // boundary, punch in/out, moved clip against its neighbour). Fixed length by user
    // decision (2026-07-20): long enough to remove the click, short enough that no audible
    // level dip appears. Uses handle material past the trimmed edge; see _planClipEdges.
    _CROSSFADE: 0.010,    // 10ms
    _MIN_CLIP: 0.02,      // 20ms minimum clip length

    // Consolidated sources awaiting a disk write ({ trackId, sourceId }). Drained by
    // persistConsolidatedSources(); see _renderClipsToSource for why this exists.
    _pendingConsolidations: [],

    // Pristine per-source audio, captured lazily before the first bake (at which
    // point t.buffer is still the original decoded primary source). Re-bakes always
    // read from here, never from an already-baked buffer.
    // Lazily register the raw buffer of a track whose audio arrived as a plain decode
    // (import, reconnect, first recording): those paths only set track.buffer, so the
    // per-source map has to be seeded from it.
    //
    // Additive on purpose. This used to be `if (track._rawBuffers) return;` — first call
    // wins, nothing is ever added — which quietly capped a track at ONE registered
    // source. Consolidate (v1.21.7) already worked around it by writing _rawBuffers
    // directly; Take accumulation (Stage 3) would have hit the same wall. Use
    // _registerSource() to add a source and its raw buffer together.
    _captureRawBuffers(track) {
      if (!track._rawBuffers) track._rawBuffers = {};
      const primary = track.sources && track.sources[0];
      // Only seed from track.buffer while it still IS a raw decode. Once baked it is the
      // flattened timeline render, and storing that as a "source" would feed a re-bake
      // its own output.
      if (primary && track.buffer && !track._layoutBaked && !track._rawBuffers[primary.id]) {
        track._rawBuffers[primary.id] = track.buffer;
      }
    },
    // Append a source to the track AND register its raw buffer in one step. These two
    // must never drift apart: a source whose raw buffer is missing bakes to silence and
    // its clip vanishes (see _bakeTrackLayout's "no raw buffer" warning).
    _registerSource(track, meta, rawBuffer) {
      this._captureRawBuffers(track);
      track.sources = [...(track.sources || []), meta];
      if (rawBuffer) track._rawBuffers[meta.id] = rawBuffer;
      return meta.id;
    },
    _rawBufferForSource(track, sourceId) {
      if (sourceId && track._rawBuffers && track._rawBuffers[sourceId]) return track._rawBuffers[sourceId];
      const primary = track.sources && track.sources[0];
      const primaryRaw = primary && track._rawBuffers ? track._rawBuffers[primary.id] : null;
      // A source still awaiting reopen hydration (needsAudio, e.g. a non-primary Take or the
      // shared loop-recording source) legitimately has no raw yet. Return null so the bake
      // SKIPS its clip (silence) until hydrateSource re-bakes — substituting the primary here
      // would briefly play the wrong Take — and stay quiet (this window is expected).
      const srcMeta = sourceId ? (track.sources || []).find(s => s.id === sourceId) : null;
      if (srcMeta && srcMeta.needsAudio) return null;
      // Only shout for the case that actually corrupts audio: a clip names a NON-primary
      // source (a real second take/consolidation), that source is missing, yet the primary
      // IS registered — so we would hand back the primary's audio in its place. Asking for
      // the primary and missing it (or missing everything) is not a substitution: the
      // caller gets null and falls back to track.buffer, which is the right raw. That
      // benign path is hit on every undo snapshot of a not-yet-baked track, and warning
      // there was pure noise (the false positive T-1.26.1-2 surfaced).
      if (sourceId && primary && sourceId !== primary.id && primaryRaw) {
        console.warn("[rawBuffer] source not registered — substituting primary audio",
          { track: track.id, sourceId, registered: Object.keys(track._rawBuffers || {}) });
      }
      return primaryRaw || null;
    },
    _sourceDuration(track, sourceId) {
      const raw = this._rawBufferForSource(track, sourceId);
      if (raw) return raw.duration;
      const src = (track.sources || []).find(s => s.id === sourceId) || (track.sources && track.sources[0]);
      return (src && src.duration) || 0;
    },

    // A layout is "trivial" (needs no bake) when the raw buffer already satisfies
    // buffer-time == timeline-time: one clip at 0, no source offset, unity gain,
    // full source length, no per-clip params/automation. Matches the untouched
    // import/record case so existing projects stay byte-identical (no bake).
    _isTrivialLayout(track) {
      // Any track carrying more than one take is never trivial: the trivial fast-path
      // hands back the PRIMARY source's raw buffer as-is, but the live audio is the
      // ACTIVE take (which may be a non-primary source at a non-zero start). Force a bake
      // so track.buffer reflects the active lane, not Take A. Single-take/legacy tracks
      // fall through to the original test and keep byte-identical behavior.
      if ((track.takes || []).length > 1) return false;
      const clips = track.clips || [];
      if (clips.length !== 1) return false;
      const c = clips[0];
      const src = track.sources && track.sources[0];
      // Same reasoning as the take guard above: the fast-path returns the PRIMARY source's
      // raw buffer, so it is only valid when this clip actually reads the primary. A clip
      // repointed at another source of identical length/offset — the Stage F de-noise print
      // is exactly that — would otherwise slip through and play the ORIGINAL audio.
      // (A legacy clip with no sourceId is by definition on the primary: keep it trivial.)
      if (c.sourceId && src && src.id && c.sourceId !== src.id) return false;
      const dur = (src && src.duration) || (track.buffer && track.buffer.duration) || 0;
      const off = (c.sourceOffset != null ? c.sourceOffset : (c.offset || 0));
      return Math.abs(c.start || 0) < 1e-3
        && Math.abs(off) < 1e-3
        && Math.abs((c.gain == null ? 1 : c.gain) - 1) < 1e-4
        && !c.muted
        && Math.abs((c.duration || 0) - dur) < 2e-2
        && !c.params && !(c.automation && c.automation.length);
    },

    // Render clips[] into a fresh flattened AudioBuffer. Geometry + static clip.gain
    // + boundary micro-fade only; clip.params.volume / automation stay dynamic in
    // _buildCompositeCurve so they are not double-applied.
    // Everything _bakeTrackLayout reads, in a comparable form. The raw AudioBuffers can only
    // be compared by IDENTITY (two different recordings can share a length), so they travel
    // beside the string rather than in it.
    _bakeSignature(track) {
      const clips = this._renderClips(track).filter(c => !c.muted && (c.duration || 0) > 0)
        .sort((a, b) => (a.start || 0) - (b.start || 0));
      const raws = [];
      let key = "";
      for (const c of clips) {
        const raw = this._rawBufferForSource(track, c.sourceId);
        let ri = raws.indexOf(raw);
        if (ri < 0) { ri = raws.length; raws.push(raw); }
        key += [c.sourceId, c.start || 0, c.offset || 0,
                c.sourceOffset == null ? "-" : c.sourceOffset,
                c.duration || 0, c.gain == null ? 1 : c.gain, ri].join(",") + "|";
      }
      return { key, raws };
    },
    _sameRawSet(a, b) {
      if (!a || !b || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    },

    _bakeTrackLayout(track) {
      if (!ctx) return null;
      this._captureRawBuffers(track);
      // Bake the ACTIVE take only (Stage 3 / Q3): inactive takes are preserved as data
      // but never mixed into the flattened buffer, so overlapping alternates don't sum.
      // Timeline order: the edge planner compares each clip with its NEIGHBOUR, so the list
      // has to be sorted (clips[] is normally sorted, but a bake can run mid-edit).
      const clips = this._renderClips(track).filter(c => !c.muted && (c.duration || 0) > 0)
        .sort((a, b) => (a.start || 0) - (b.start || 0));
      const layoutEnd = clips.reduce((m, c) => Math.max(m, (c.start || 0) + (c.duration || 0)), 0);
      let sr = ctx.sampleRate, chCount = 2;
      const anyRaw = this._rawBufferForSource(track, clips[0] && clips[0].sourceId);
      if (anyRaw) { sr = anyRaw.sampleRate; chCount = anyRaw.numberOfChannels; }
      // v2.13.0 — sources keep their file rate now, so one track can hold clips of different
      // rates. All one rate → bake at it (no conversion). Mixed → bake at the device rate and
      // conform the others (cached: the bake reruns on every edit).
      const clipRates = new Set();
      for (const c of clips) { const r = this._rawBufferForSource(track, c.sourceId); if (r) clipRates.add(r.sampleRate); }
      if (clipRates.size > 1) sr = ctx.sampleRate;
      const length = Math.max(1, Math.ceil(layoutEnd * sr));
      const out = ctx.createBuffer(chCount, length, sr);
      const descs = [];
      for (const c of clips) {
        const raw = conformRate(this._rawBufferForSource(track, c.sourceId), sr, true);
        if (!raw) {
          // A source still flagged needsAudio is EXPECTED to be missing here: on reopen the
          // primary reconnect re-bakes before the extra Takes are hydrated (hydrateSource
          // re-bakes once each arrives). Only shout for a source that should already be loaded.
          const src = (track.sources || []).find(s => s.id === c.sourceId);
          if (!(src && src.needsAudio)) {
            console.warn("[bake] clip skipped — no raw buffer for source", { track: track.id, clip: c.id, sourceId: c.sourceId });
          }
          continue;
        }
        const gain = (c.gain == null ? 1 : c.gain);
        const srcStart = Math.max(0, Math.round((c.sourceOffset != null ? c.sourceOffset : (c.offset || 0)) * sr));
        const dstStart = Math.max(0, Math.round((c.start || 0) * sr));
        const n = Math.min(Math.round((c.duration || 0) * sr), raw.length - srcStart, length - dstStart);
        if (n <= 0) {
          // A clip baking to zero samples = it will vanish. Should not happen after the
          // undo/redo raw-buffer fix; if it recurs, these numbers pinpoint the cause.
          const usedPrimaryFallback = !(c.sourceId && track._rawBuffers && track._rawBuffers[c.sourceId]);
          console.warn("[bake] clip skipped — empty span (sourceOffset past raw end?)",
            { track: track.id, clip: c.id, sourceId: c.sourceId, sourceOffset: c.sourceOffset, duration: c.duration,
              rawDuration: raw.duration, srcStart, layoutLen: length, dstStart, usedPrimaryFallback });
          continue;
        }
        descs.push({ raw, srcStart, dstStart, n, gain, sourceId: c.sourceId });
      }
      this._renderDescs(descs, this._planClipEdges(descs, sr), out, sr);
      return out;
    },

    // Sync t.buffer to clips[]: bake when non-trivial, else restore raw. Refreshes
    // peaks/audioRev and, if playing, restarts the track's live source.
    _ensureBaked(track) {
      if (!track) return;
      // Strategy B re-renders the WHOLE track on every edit, so cost scales with
      // track length, not edit size. Timings go to the console under [perf bake]
      // so long tracks can be measured in the real app (시험.md T-1.41.4-1).
      const _t0 = performance.now();
      let _tBake = 0, _tPeaks = 0, bakeSig = null;
      this._captureRawBuffers(track);
      if (this._isTrivialLayout(track)) {
        const primary = track.sources && track.sources[0];
        const raw = primary && track._rawBuffers ? track._rawBuffers[primary.id] : null;
        if (raw && track.buffer !== raw) track.buffer = raw;
        // Raw buffer is source-indexed: the Waveform samples peaks by clip.offset.
        track._layoutBaked = false;
      } else {
        // Undo/redo re-enters this for every clip-edited track even when the edit was a
        // Mute — a full re-render plus peaks, ~200 ms per track (v2.3.3). The bake is a pure
        // function of the signature below, so an identical signature means the buffer we
        // already produced IS the answer. Cache hit restores the baked buffer AND its peaks.
        const sig = this._bakeSignature(track);
        const cache = track._bakeCache;
        if (cache && cache.out && cache.key === sig.key && this._sameRawSet(cache.raws, sig.raws)) {
          track.buffer = cache.out;
          track._layoutBaked = true;
          track.peaks = cache.peaks.fine; track.peaksMedium = cache.peaks.medium;
          track.peaksCoarse = cache.peaks.coarse; track.peakAmp = cache.peaks.amp;
          // Deliberately NOT bumping audioRev and NOT restarting the live source: nothing
          // about this track's audio changed, and restarting it mid-playback would be an
          // audible glitch for a no-op.
          this.duration = this._projectClipDuration();
          return;
        }
        const _b0 = performance.now();
        const baked = this._bakeTrackLayout(track);
        _tBake = performance.now() - _b0;
        // Baked buffer is TIMELINE-indexed (clip audio placed at clip.start), so the
        // Waveform must sample its peaks by timeline position, not clip.offset.
        if (baked) { track.buffer = baked; track._layoutBaked = true; }
        bakeSig = sig;
      }
      if (track.buffer) {
        const _p0 = performance.now();
        const pk = computePeakLevels(track.buffer);
        track.peaks = pk.fine; track.peaksMedium = pk.medium; track.peaksCoarse = pk.coarse;
        track.peakAmp = maxAbsPeak(pk.coarse);
        _tPeaks = performance.now() - _p0;
        if (bakeSig && track._layoutBaked) {
          track._bakeCache = { key: bakeSig.key, raws: bakeSig.raws, out: track.buffer,
            peaks: { fine: pk.fine, medium: pk.medium, coarse: pk.coarse, amp: track.peakAmp } };
        }
      }
      track.audioRev = (track.audioRev || 0) + 1;
      // Recompute exactly (not Math.max) so moving/trimming a clip earlier lets the
      // ruler shrink back; _projectClipDuration keeps the DURATION floor + other tracks.
      this.duration = this._projectClipDuration();
      if (this.isPlaying) { this._startHotAddedTrack(track); this._scheduleAutomation(); }
      const _total = performance.now() - _t0;
      const _len = track.buffer ? track.buffer.duration : 0;
      console.log(
        `[perf bake] ${track.name || track.id} len=${_len.toFixed(1)}s clips=${(track.clips || []).length}` +
        ` bake=${_tBake.toFixed(1)}ms peaks=${_tPeaks.toFixed(1)}ms total=${_total.toFixed(1)}ms`
      );
    },

    // Positional clip edits are allowed only on Audio In / Bounce tracks. File
    // tracks stay locked to 0 (작업원칙 2).
    _clipEditable(track) {
      return !!track && !track.lockedToZero && (track.kind === "audioIn" || track.kind === "bounce");
    },
    _reindexClips(track) {
      track.clips.sort((a, b) => (a.start || 0) - (b.start || 0));
      // Enforce the "no overlap within a track" invariant: any clip that starts before
      // the previous clip ends is pushed right to clear it (forward pass keeps order &
      // cascades). Self-heals coincident/overlapping clips left by older buggy pastes
      // so they can't persist as an uneditable empty clip. Zero-duration placeholders
      // (start==end) are inert here.
      // The no-overlap invariant is per-LANE: only the active take's clips must not
      // collide. Inactive takes are alternates for the same time span and are expected to
      // overlap the active lane, so they are skipped here (Q3 — 겹침 판정 활성 레인 한정).
      let prevEnd = 0;
      for (const c of track.clips) {
        if (!this._isActiveClip(track, c)) continue;
        const dur = c.duration || 0;
        if (dur > 0 && (c.start || 0) < prevEnd - 1e-6) {
          c.start = prevEnd; c.end = prevEnd + dur;
        }
        prevEnd = Math.max(prevEnd, (c.start || 0) + dur);
      }
      track.clips = track.clips.map(c => this._normalizeClip(c, c.sourceId, this._sourceDuration(track, c.sourceId)));
    },
    // Overlap clamp: nudge a proposed start so [s, s+dur) clears every sibling.
    // On any overlap we push RIGHT to that clip's end and re-scan until a whole pass
    // is clear. s only grows, so this always converges. (The old single greedy pass
    // with a left/right tie-break could land s exactly on an already-checked sibling
    // — e.g. a 2nd paste at the same playhead — creating a fully-overlapping clip.)
    _clampStartNoOverlap(track, clipId, start, dur) {
      let s = Math.max(0, start);
      const others = track.clips.filter(c => c.id !== clipId && this._isActiveClip(track, c)).sort((a, b) => a.start - b.start);
      let moved = true, guard = 0;
      while (moved && guard++ <= others.length) {
        moved = false;
        for (const o of others) {
          const oS = o.start, oE = o.start + o.duration;
          if (s < oE && s + dur > oS) { s = oE; moved = true; }
        }
      }
      return Math.max(0, s);
    },

    // Drag-drop placement (moveClip): resolve a proposed start against siblings using a
    // LOCAL directional snap, and reject (return null) when the intended slot won't fit —
    // the caller then keeps the clip at its origin (snap back), rather than teleporting it
    // past a neighbour.
    //  - end intrudes a clip (start free)  → snap BEFORE it   (user clip end butts its start)
    //  - start intrudes a clip (end free)  → snap AFTER it    (user clip start butts its end)
    //  - both / fully envelops             → snap to the nearer side
    //  - that single directional slot isn't free → null → snap back.
    // (paste/duplicate keep _clampStartNoOverlap's "always push right" behavior.)
    _resolveMovePosition(track, clipId, start, dur) {
      const s0 = Math.max(0, start);
      const clips = (track.clips || []).filter(c => c.id !== clipId && (c.duration || 0) > 0 && this._isActiveClip(track, c));
      const free = (pos) => pos >= -1e-6 && !clips.some(o => {
        const oS = o.start, oE = o.start + o.duration;
        return pos < oE - 1e-6 && pos + dur > oS + 1e-6;
      });
      if (free(s0)) return s0;
      const uE = s0 + dur;
      const overlaps = clips.filter(o => s0 < o.start + o.duration && uE > o.start);
      if (!overlaps.length) return s0;
      const startInside = overlaps.some(o => o.start <= s0 && s0 < o.start + o.duration);
      const endInside   = overlaps.some(o => o.start < uE && uE <= o.start + o.duration);
      let leftStart = Infinity, rightEnd = -Infinity;
      for (const o of overlaps) { leftStart = Math.min(leftStart, o.start); rightEnd = Math.max(rightEnd, o.start + o.duration); }
      const candL = leftStart - dur;   // user clip's END butts the leftmost overlap's start
      const candR = rightEnd;          // user clip's START butts the rightmost overlap's end
      let cand;
      if (endInside && !startInside) cand = candL;       // end intruded → before
      else if (startInside && !endInside) cand = candR;  // start intruded → after
      else cand = (Math.abs(candL - s0) <= Math.abs(candR - s0)) ? candL : candR; // envelop → nearer
      if (cand >= -1e-6 && free(Math.max(0, cand))) return Math.max(0, cand);
      return null; // intended slot blocked → snap back to origin
    },

    // Incremental move (arrow-key nudge): clamp c.start+delta to the free range between
    // its immediate neighbors — butts against a neighbor and blocks (no jump-over, unlike
    // drop placement). Returns the clamped start.
    _clampNudgeStart(track, c, delta) {
      const dur = c.duration || 0;
      let lo = 0, hi = Infinity;
      for (const o of (track.clips || [])) {
        if (o.id === c.id || (o.duration || 0) <= 0 || !this._isActiveClip(track, o)) continue;
        const oS = o.start, oE = o.start + o.duration;
        if (oE <= c.start + 1e-6) lo = Math.max(lo, oE);          // neighbor to the left
        else if (oS >= c.end - 1e-6) hi = Math.min(hi, oS - dur); // neighbor to the right
      }
      let s = c.start + delta;
      if (s > hi) s = hi;
      if (s < lo) s = lo;
      return Math.max(0, s);
    },

    // Rigid group move (v1.22.0): every selected clip shifts by ONE shared delta, so their
    // spacing is preserved. The delta is clamped to the TIGHTEST constraint among them —
    // if one clip butts a neighbour, the whole group stops. Clips inside the selection
    // never block each other (only non-selected clips are obstacles), which is what makes
    // a run of adjacent selected clips movable at all. Returns the clamped delta.
    _clampGroupDelta(track, clipIds, delta) {
      const sel = new Set(clipIds || []);
      const picked = (track.clips || []).filter(c => sel.has(c.id) && (c.duration || 0) > 0);
      if (!picked.length) return 0;
      const others = (track.clips || []).filter(c => !sel.has(c.id) && (c.duration || 0) > 0 && this._isActiveClip(track, c));
      let dMin = -Infinity, dMax = Infinity;
      for (const c of picked) {
        const cS = c.start, cE = c.start + (c.duration || 0);
        let lo = 0, hi = Infinity;   // lo = earliest free start (0 = timeline head)
        for (const o of others) {
          const oS = o.start, oE = o.start + o.duration;
          if (oE <= cS + 1e-6) lo = Math.max(lo, oE);              // blocker on the left
          else if (oS >= cE - 1e-6) hi = Math.min(hi, oS - (c.duration || 0)); // on the right
        }
        dMin = Math.max(dMin, lo - cS);
        dMax = Math.min(dMax, hi - cS);
      }
      let d = delta;
      if (d > dMax) d = dMax;
      if (d < dMin) d = dMin;
      return Number.isFinite(d) ? d : 0;
    },

    // Rigid group DROP placement (drag) — the group analogue of _resolveMovePosition. Lets
    // the whole selection JUMP a non-selected neighbour (land before it / after it) instead
    // of butting against it, so a middle run (B-C of A-B-C-D) can be dragged ahead of A or
    // past D, exactly as a single clip can. _clampGroupDelta (butt, no jump) stays for the
    // arrow-key nudge, matching the single-clip nudge which also does not jump. Returns the
    // resolved shared delta, or null if neither side fits (drag snaps back to origin).
    _resolveGroupDelta(track, clipIds, delta) {
      const sel = new Set(clipIds || []);
      const picked = (track.clips || []).filter(c => sel.has(c.id) && (c.duration || 0) > 0);
      if (!picked.length) return 0;
      const others = (track.clips || []).filter(c => !sel.has(c.id) && (c.duration || 0) > 0 && this._isActiveClip(track, c));
      const gMinStart = Math.min(...picked.map(c => c.start));
      const gMaxEnd = Math.max(...picked.map(c => c.start + (c.duration || 0)));
      // The whole group shifted by d clears every non-selected clip and stays at/after 0.
      const freeAt = (d) => {
        if (gMinStart + d < -1e-6) return false;
        for (const c of picked) {
          const cS = c.start + d, cE = c.start + (c.duration || 0) + d;
          for (const o of others) {
            if (cS < o.start + o.duration - 1e-6 && cE > o.start + 1e-6) return false;
          }
        }
        return true;
      };
      // Pin the group to the timeline head when the drag overshoots before 0 — mirrors
      // _resolveMovePosition's `s0 = max(0, start)`. Without this, dragging the group well
      // past A lands it in negative space where it no longer overlaps A, so the jump logic
      // below sees no obstacle and wrongly reports "blocked" instead of parking before A.
      const d0 = Math.max(delta, -gMinStart);
      if (freeAt(d0)) return d0;
      // Non-selected clips the group would overlap at the pinned delta.
      const hit = others.filter(o => picked.some(c =>
        (c.start + d0) < o.start + o.duration - 1e-6 && (c.start + (c.duration || 0) + d0) > o.start + 1e-6));
      if (!hit.length) return null;
      let leftStart = Infinity, rightEnd = -Infinity;
      for (const o of hit) { leftStart = Math.min(leftStart, o.start); rightEnd = Math.max(rightEnd, o.start + o.duration); }
      const candL = leftStart - gMaxEnd;   // group's RIGHT edge butts the leftmost obstacle → jump BEFORE
      const candR = rightEnd - gMinStart;  // group's LEFT edge butts the rightmost obstacle → jump AFTER
      const startInside = hit.some(o => o.start <= gMinStart + d0 && gMinStart + d0 < o.start + o.duration);
      const endInside   = hit.some(o => o.start < gMaxEnd + d0 && gMaxEnd + d0 <= o.start + o.duration);
      let cand;
      if (endInside && !startInside) cand = candL;       // group's leading edge intruded → go before
      else if (startInside && !endInside) cand = candR;  // trailing edge intruded → go after
      else cand = (Math.abs(candL - d0) <= Math.abs(candR - d0)) ? candL : candR; // envelop → nearer
      if (freeAt(cand)) return cand;
      const alt = (cand === candL) ? candR : candL;      // first choice blocked → try the other side
      if (freeAt(alt)) return alt;
      return null;
    },

    // Drag commit for a 2+ clip selection: jump-capable (see _resolveGroupDelta). The nudge
    // path uses moveClipsBy (butt/clamp) instead. Returns the delta applied (0 = blocked).
    moveClipsByResolved(trackId, clipIds, deltaSec) {
      const t = this.tracks.find(x => x.id === trackId); if (!this._clipEditable(t)) return 0;
      const ids = (clipIds || []).filter(id => t.clips.some(c => c.id === id));
      if (!ids.length) return 0;
      const d = this._resolveGroupDelta(t, ids, deltaSec);
      if (d == null || Math.abs(d) < 1e-6) return 0;
      const sel = new Set(ids);
      for (const c of t.clips) {
        if (!sel.has(c.id)) continue;
        c.start += d; c.end = c.start + (c.duration || 0);
      }
      this._shiftInactiveTakeClips(t, d, ids);
      this._reindexClips(t);
      this._ensureBaked(t);
      return d;
    },

    // Apply a rigid group move. Used by both the arrow-key nudge and the drag commit when
    // 2+ clips are selected. Returns the delta actually applied (0 = fully blocked).
    moveClipsBy(trackId, clipIds, deltaSec) {
      const t = this.tracks.find(x => x.id === trackId); if (!this._clipEditable(t)) return 0;
      const ids = (clipIds || []).filter(id => t.clips.some(c => c.id === id));
      if (!ids.length) return 0;
      const d = this._clampGroupDelta(t, ids, deltaSec);
      if (Math.abs(d) < 1e-6) return 0;
      const sel = new Set(ids);
      for (const c of t.clips) {
        if (!sel.has(c.id)) continue;
        c.start += d; c.end = c.start + (c.duration || 0);
      }
      this._shiftInactiveTakeClips(t, d, ids);
      this._reindexClips(t);
      this._ensureBaked(t);
      return d;
    },

    // Delete several clips in one pass (one undo step at the caller).
    deleteClips(trackId, clipIds) {
      const t = this.tracks.find(x => x.id === trackId); if (!this._clipEditable(t)) return false;
      const sel = new Set(clipIds || []);
      if (!t.clips.some(c => sel.has(c.id))) return false;
      t.clips = t.clips.filter(c => !sel.has(c.id));
      if (!t.clips.length) { // keep at least an empty placeholder clip
        const sid = (t.sources && t.sources[0] && t.sources[0].id) || null;
        t.clips = [this._normalizeClip({ start: 0, end: 0, offset: 0, duration: 0 }, sid, 0)];
      }
      this._ensureBaked(t);
      return true;
    },

    // Comp move (Stage 4, Q: "all takes move together"): when a Take clip is moved, that
    // take's ALTERNATIVES ride along by the same delta so the choices stay aligned with each
    // other. Base/null-takeId clips are independent timeline material; moving them must not
    // drag an unrelated take region (B-TakeSibling-OverShift, v1.43.7).
    //
    // v1.46.0 — "alternatives" means the takes in the moved clip's own Take Group. Shifting
    // EVERY other take (the old rule) would drag the other clips' takes across the timeline
    // whenever one clip's take was nudged. Grouping is evaluated at the PRE-move positions,
    // since this runs after the caller has already applied the delta.
    _shiftInactiveTakeClips(track, delta, movedClipIds) {
      if (!delta || Math.abs(delta) < 1e-9) return;
      const moved = new Set(Array.isArray(movedClipIds) ? movedClipIds : [movedClipIds].filter(Boolean));
      const movedTakeIds = new Set(
        (track.clips || []).filter(c => moved.has(c.id) && c.takeId).map(c => c.takeId));
      if (!movedTakeIds.size) return;
      const preMove = (track.clips || []).map(c => (moved.has(c.id)
        ? { ...c, start: (c.start || 0) - delta } : c));
      const siblings = new Set();
      for (const g of this._takeGroups(track, preMove)) {
        if (!g.takes.some(t => movedTakeIds.has(t.id))) continue;
        g.takes.forEach(t => { if (!movedTakeIds.has(t.id)) siblings.add(t.id); });
      }
      if (!siblings.size) return;
      for (const c of track.clips) {
        if (c.takeId && siblings.has(c.takeId) && !moved.has(c.id)) {
          c.start = Math.max(0, (c.start || 0) + delta);
          c.end = c.start + (c.duration || 0);
        }
      }
    },

    moveClip(trackId, clipId, newStart) {
      const t = this.tracks.find(x => x.id === trackId); if (!this._clipEditable(t)) return false;
      const c = t.clips.find(x => x.id === clipId); if (!c) return false;
      const s = this._resolveMovePosition(t, clipId, newStart, c.duration);
      if (s == null || Math.abs(s - c.start) < 1e-6) return false; // no valid/effective slot → keep origin
      const delta = s - c.start;
      c.start = s; c.end = s + c.duration;
      this._shiftInactiveTakeClips(t, delta, clipId);
      this._reindexClips(t);
      this._ensureBaked(t);
      return true;
    },

    // Static per-clip volume (the clip-gain line the user drags, cut-only 0..1 where 1 = 0 dB).
    // Any non-unity gain makes the layout non-trivial (see _isTrivialLayout), so _ensureBaked
    // bakes it into t.buffer — playback, Export, peaks and the native WAV all pick it up. This
    // is DISTINCT from track volume (output) and from clip.params.volume/track automation (a
    // dynamic curve); the two are combined without double-applying by design.
    setClipGain(trackId, clipId, gain) {
      const t = this.tracks.find(x => x.id === trackId); if (!this._clipEditable(t)) return false;
      const c = t.clips.find(x => x.id === clipId); if (!c) return false;
      const g = Math.max(0, Math.min(1, Number(gain)));
      if (!Number.isFinite(g)) return false;
      if (Math.abs((c.gain == null ? 1 : c.gain) - g) < 1e-4) return false; // no effective change
      c.gain = g;
      t.clips = [...t.clips];
      this._ensureBaked(t);
      return true;
    },

    // Move the selected clip by a small time delta (arrow-key precise nudge), butting
    // against neighbors. Returns true only if the clip actually moved.
    nudgeClip(trackId, clipId, deltaSec) {
      const t = this.tracks.find(x => x.id === trackId); if (!this._clipEditable(t)) return false;
      const c = t.clips.find(x => x.id === clipId); if (!c) return false;
      const s = this._clampNudgeStart(t, c, deltaSec);
      if (Math.abs(s - c.start) < 1e-6) return false;
      const delta = s - c.start;
      c.start = s; c.end = s + (c.duration || 0);
      this._shiftInactiveTakeClips(t, delta, clipId);
      this._reindexClips(t);
      this._ensureBaked(t);
      return true;
    },

    // Move a clip's left edge, keeping its audio anchored (adjusts sourceOffset).
    trimClipStart(trackId, clipId, newStart) {
      const t = this.tracks.find(x => x.id === trackId); if (!this._clipEditable(t)) return false;
      const c = t.clips.find(x => x.id === clipId); if (!c) return false;
      const curOff = (c.sourceOffset != null ? c.sourceOffset : (c.offset || 0));
      const minStart = c.start - curOff;                 // can't reveal audio before source 0
      const maxStart = c.end - this._MIN_CLIP;
      const s = Math.min(Math.max(newStart, minStart, 0), maxStart);
      const delta = s - c.start;
      c.sourceOffset = curOff + delta; c.offset = c.sourceOffset;
      c.start = s; c.duration = c.end - s;
      this._reindexClips(t);
      this._ensureBaked(t);
      return true;
    },

    // Move a clip's right edge (bounded by available source audio).
    trimClipEnd(trackId, clipId, newEnd) {
      const t = this.tracks.find(x => x.id === trackId); if (!this._clipEditable(t)) return false;
      const c = t.clips.find(x => x.id === clipId); if (!c) return false;
      const curOff = (c.sourceOffset != null ? c.sourceOffset : (c.offset || 0));
      const srcDur = this._sourceDuration(t, c.sourceId);
      const maxEnd = c.start + Math.max(this._MIN_CLIP, srcDur - curOff);
      const e = Math.min(Math.max(newEnd, c.start + this._MIN_CLIP), maxEnd);
      c.end = e; c.duration = e - c.start;
      this._reindexClips(t);
      this._ensureBaked(t);
      return true;
    },

    deleteClip(trackId, clipId) {
      const t = this.tracks.find(x => x.id === trackId); if (!this._clipEditable(t)) return false;
      if (!t.clips.some(c => c.id === clipId)) return false;
      t.clips = t.clips.filter(c => c.id !== clipId);
      if (!t.clips.length) { // keep at least an empty placeholder clip
        const sid = (t.sources && t.sources[0] && t.sources[0].id) || null;
        t.clips = [this._normalizeClip({ start: 0, end: 0, offset: 0, duration: 0 }, sid, 0)];
      }
      this._ensureBaked(t);
      return true;
    },

    // Empty [from, to) on a track: fully-covered clips removed, edges trimmed, a
    // spanning clip split in two. Reused by Phase 6 Punch Recording (place a new
    // clip in the emptied range).
    deleteRange(trackId, from, to) {
      const t = this.tracks.find(x => x.id === trackId); if (!this._clipEditable(t)) return false;
      if (!(to > from)) return false;
      const next = [];
      for (const c of t.clips) {
        const cS = c.start, cE = c.start + c.duration;
        if (cE <= from || cS >= to) { next.push(c); continue; }        // untouched
        if (cS >= from && cE <= to) continue;                          // fully removed
        const curOff = (c.sourceOffset != null ? c.sourceOffset : (c.offset || 0));
        if (cS < from && cE > to) {                                    // spanning → split
          next.push(this._normalizeClip({ ...c, id: this._cid(), start: cS, end: from, duration: from - cS, sourceOffset: curOff, offset: curOff }, c.sourceId, 0));
          const rOff = curOff + (to - cS);
          next.push(this._normalizeClip({ ...c, id: this._cid(), start: to, end: cE, duration: cE - to, sourceOffset: rOff, offset: rOff, recordedStart: null, recordedOffsetMs: null, params: null, automation: null }, c.sourceId, 0));
        } else if (cS < from) {                                        // trim right edge
          next.push(this._normalizeClip({ ...c, start: cS, end: from, duration: from - cS }, c.sourceId, 0));
        } else {                                                       // trim left edge
          const nOff = curOff + (to - cS);
          next.push(this._normalizeClip({ ...c, start: to, end: cE, duration: cE - to, sourceOffset: nOff, offset: nOff, recordedStart: null, recordedOffsetMs: null }, c.sourceId, 0));
        }
      }
      t.clips = next.length ? next : [this._normalizeClip({ start: 0, end: 0, offset: 0, duration: 0 }, (t.sources && t.sources[0] && t.sources[0].id) || null, 0)];
      this._reindexClips(t);
      this._ensureBaked(t);
      return true;
    },

    // Non-destructive: a duplicate references the same source at a new timeline slot.
    duplicateClip(trackId, clipId, atStart = null) {
      const t = this.tracks.find(x => x.id === trackId); if (!this._clipEditable(t)) return false;
      const c = t.clips.find(x => x.id === clipId); if (!c) return false;
      const start = this._clampStartNoOverlap(t, null, atStart == null ? c.end : atStart, c.duration);
      const copy = this._normalizeClip({ ...c, id: this._cid(), start, end: start + c.duration, recordedStart: null, recordedOffsetMs: null,
        params: c.params ? { ...c.params } : null, automation: c.automation ? c.automation.map(p => ({ ...p })) : null },
        c.sourceId, 0);
      t.clips = [...t.clips, copy];
      this._reindexClips(t);
      this._ensureBaked(t);
      return copy.id;
    },

    // Clipboard stores a clip descriptor plus its raw source buffer, so paste works
    // across tracks (referenced source travels with it).
    copyClip(trackId, clipId) {
      const t = this.tracks.find(x => x.id === trackId); if (!t) return false;
      const c = t.clips.find(x => x.id === clipId); if (!c) return false;
      this._captureRawBuffers(t);
      this._clipboard = {
        clip: { ...c, id: null, params: c.params ? { ...c.params } : null, automation: c.automation ? c.automation.map(p => ({ ...p })) : null },
        sourceId: c.sourceId,
        rawBuffer: this._rawBufferForSource(t, c.sourceId),
        sourceMeta: (t.sources || []).find(s => s.id === c.sourceId) || null,
      };
      return true;
    },
    // Copy one clip into ANOTHER track, keeping its timeline position (v2.0.3).

    //

    // The plumbing is the same as pasteClip — carry the source metadata and the raw buffer

    // across so the destination can resolve the audio — but this deliberately does NOT touch

    // `_clipboard`: the user's Ctrl+C content must survive using this menu.

    //

    // Position: the clip lands at the SAME timeline position it occupies in the source track.

    // That is the point of the command (line up a bounce under the vocal it came from);

    // _clampStartNoOverlap still pushes it right if that spot is taken in the destination.

    copyClipToTrack(trackId, clipId, destTrackId, atStart) {

      const src = this.tracks.find(x => x.id === trackId);

      const dest = this.tracks.find(x => x.id === destTrackId);

      if (!src || !dest || src === dest) return null;

      if (!this._clipEditable(dest)) return null;      // stems stay read-only

      const c = src.clips.find(x => x.id === clipId);

      if (!c) return null;



      this._captureRawBuffers(src);

      const sid = c.sourceId;

      const raw = this._rawBufferForSource(src, sid);

      const meta = (src.sources || []).find(s => s.id === sid) || null;

      if (raw) {

        if (!(dest.sources || []).some(s => s.id === sid) && meta) {

          dest.sources = [...(dest.sources || []), { ...meta }];

        }

        this._captureRawBuffers(dest);

        dest._rawBuffers = dest._rawBuffers || {};

        if (!dest._rawBuffers[sid]) dest._rawBuffers[sid] = raw;

      }



      const dur = c.duration || 0;

      const want = Number.isFinite(atStart) ? atStart : (c.start || 0);

      const start = this._clampStartNoOverlap(dest, null, want, dur);

      const clip = this._normalizeClip({

        ...c, id: this._cid(), start, end: start + dur,

        // takeId is meaningless in the destination — its take list knows nothing about this

        // id, so carrying it over would produce a clip that belongs to a lane that does not

        // exist and can never be selected. The copy is always a plain clip.

        takeId: null,

        // Record-time anchors describe where the ORIGINAL take was captured; a copy in another

        // track was not recorded at all, so "Recording Offset Cal." must not offer to

        // calibrate from it.

        recordedStart: null, recordedOffsetMs: null,

        // Pitch edit state does not travel: the audio does (clip.sourceId already points at

        // the printed source when the clip was corrected), but the note list belongs to the

        // clip it was measured on — same rule as split/Merge (설계 §10-2).

        pitch: null,

      }, sid, 0);

      dest.clips = [...dest.clips, clip];

      this._reindexClips(dest);

      this._ensureBaked(dest);

      return clip.id;

    },



    // Tracks this clip could be copied into, for the menu to list. Excludes the clip's own

    // track and anything not clip-editable (stems).

    copyToTrackTargets(trackId) {

      return this.tracks

        .filter(t => t.id !== trackId && this._clipEditable(t))

        .map(t => ({ id: t.id, name: t.name || "", kind: t.kind || "" }));

    },



    pasteClip(trackId, atStart = 0) {
      const cb = this._clipboard; if (!cb) return false;
      const t = this.tracks.find(x => x.id === trackId); if (!this._clipEditable(t)) return false;
      // ensure the target track can resolve the clip's source buffer
      let sid = cb.sourceId;
      if (cb.rawBuffer) {
        const hasSource = (t.sources || []).some(s => s.id === sid);
        if (!hasSource && cb.sourceMeta) t.sources = [...(t.sources || []), { ...cb.sourceMeta }];
        this._captureRawBuffers(t);
        t._rawBuffers = t._rawBuffers || {};
        if (!t._rawBuffers[sid]) t._rawBuffers[sid] = cb.rawBuffer;
      }
      const dur = cb.clip.duration || 0;
      const start = this._clampStartNoOverlap(t, null, atStart, dur);
      const clip = this._normalizeClip({ ...cb.clip, id: this._cid(), start, end: start + dur, recordedStart: null, recordedOffsetMs: null }, sid, 0);
      t.clips = [...t.clips, clip];
      this._reindexClips(t);
      this._ensureBaked(t);
      return clip.id;
    },

    _buildCompositeCurve(track, n) {
      const dur = this.duration;
      const curve = new Float32Array(n);
      const curved = !!track.params.autoCurve;
      // one sampler per clip (linear or monotone-cubic), built lazily and reused
      const samplerCache = new Map();
      const samplerFor = (clip) => {
        if (samplerCache.has(clip)) return samplerCache.get(clip);
        const autoSrc = clip.automation || (track.params.autoOn ? track.params.automation : null);
        const s = (autoSrc && autoSrc.length >= 2) ? makeAutoSampler(autoSrc, curved) : null;
        samplerCache.set(clip, s);
        return s;
      };
      // Only the rendered clips are baked/played, so per-clip volume/automation must be read
      // from them — an inactive alternate (or a take outside its comp segment) overlapping
      // this position must not win. Comp-aware so each segment reads its own lane's curve.
      const liveClips = this._renderClips(track);
      for (let i = 0; i < n; i++) {
        const pos = (i / (n - 1)) * dur;
        const clip = liveClips.find(c => pos >= c.start && pos < c.end);
        // v2.13.5 — outside every clip, HOLD the level instead of dropping to 0.0001.
        // The buffer is already silent there (baked layout: gaps are zeros; trivial layout:
        // past the buffer end), so the gap needs no gain of its own — and a coarse curve
        // (Merge: 512 points over the whole song, ~118 ms apart on a 60 s song) ramped from
        // the clip's level down to 0.0001 ACROSS the clip edge, fading real audio for up to
        // one point spacing on each side. Two tracks meeting at a seam both faded: the Merge
        // bounce dipped to ~4 % at the join (measured, test4444, 2026-12-04).
        if (!clip) { curve[i] = NaN; continue; }
        const clipDur = (clip.end - clip.start) || 1e-6;
        const localT = (pos - clip.start) / clipDur;
        let v = (clip.params && clip.params.volume !== undefined) ? clip.params.volume : 1;
        const sampler = samplerFor(clip);
        if (sampler) v *= sampler(localT);
        curve[i] = Math.max(0.0001, v);
      }
      // Fill the gaps: previous clip's level, or the next one's before the first clip.
      let last = NaN;
      for (let i = 0; i < n; i++) { if (Number.isNaN(curve[i])) curve[i] = last; else last = curve[i]; }
      let next = 1;
      for (let i = n - 1; i >= 0; i--) { if (Number.isNaN(curve[i])) curve[i] = next; else next = curve[i]; }
      return curve;
    },

    // ── Spectrum core (v2.5.0) ────────────────────────────────────────────────────────────
    // Three places draw a spectrum: the mixer's master EQ, Advanced > EQ (handed the same data
    // over BroadcastChannel by app.jsx — it computes nothing itself), and the Vocal Strip. Until
    // v2.5.0 the first two shared one function and the strip carried a near-copy, and the two
    // copies drifted: the master stayed at N=2048 while the strip moved to 4096, the strip read
    // the buffer's own rate while the master assumed ctx.sampleRate (the v2.4.9 defect), and the
    // strip's cache was keyed on buffer LENGTH so a de-noise print never invalidated it. One path
    // now, so a fix lands in all three at once:
    //
    //   _trackSpecEntry(track)  → one track's magnitude spectrum, cached, built incrementally
    //   _specPointMags(entry)   → that track mapped onto the SHARED log-frequency grid
    //   computeTrackSpectrum()  → one track's points             (Vocal Strip)
    //   computeSpectrum()       → weighted power sum of tracks   (mixer + Advanced EQ)
    //
    // Combining in the FREQUENCY domain rather than by summing waveforms is what lets tracks at
    // DIFFERENT sample rates meet safely: each is measured in its own rate domain before it
    // reaches the shared grid, which makes the v2.4.9 rate-mixing defect structurally impossible
    // instead of merely fixed. 설계·실측 근거는 제안.md P-1/P-2/P-3.

    SPEC_BIN_HZ: 11.7,   // target bin width, held CONSTANT across devices (상시 지침 ③)
    SPEC_FRAMES: 200,    // frames averaged per track
    SPEC_POINTS: 150,    // log-spaced points drawn
    SPEC_FMIN: 30,
    SPEC_FMAX: 20000,
    // Per CALL, not per frame — and app.jsx calls this TWICE per frame when the mixer and an
    // Advanced window are both open. 4 ms x 2 calls + the one in-flight FFT that overruns the
    // check (~1.4 ms at N=8192) stays clear of a 60 fps frame; 8 ms measured 10.5 ms per call,
    // which doubles to 21 ms and drops frames. A build simply takes more frames instead.
    SPEC_BUDGET_MS: 4,

    // A FIXED N would hand a 96 kHz device half the resolution of a 48 kHz one. Measured: the low
    // end 30~500 Hz (43% of the curve's width) is drawn from 10 distinct values at 96 kHz vs 21
    // at 48 kHz, and 30~70 Hz collapses to 20 identical points — a literal horizontal line, which
    // is what the user reported as "굉장히 rough한 직선". Same class of defect as v2.4.9, so
    // derive N from the rate. Rounding in the log domain lands on the NEAREST power of two
    // (48k→4096, 96k→8192, 44.1k→4096); Math.ceil would overshoot an octave and cost 4x for free.
    _specFftSize(sr) {
      const n = Math.pow(2, Math.round(Math.log2(Math.max(1, sr) / this.SPEC_BIN_HZ)));
      return Math.max(1024, Math.min(16384, n));
    },

    _specWindow(N) {
      this._specWins = this._specWins || {};
      if (!this._specWins[N]) {
        const w = new Float32Array(N);
        for (let i = 0; i < N; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
        this._specWins[N] = w;
      }
      return this._specWins[N];
    },

    // One track's magnitude spectrum, built INCREMENTALLY under a time budget. A full build costs
    // 270 ms per track at 96 kHz / N=8192 (실측) and computeSpectrum() runs inside app.jsx's
    // per-frame state push, so a whole build must never land in one frame. The running average is
    // returned complete or not: the curve appears immediately and sharpens over about a second.
    _trackSpecEntry(track, budgetMs) {
      if (!track || !track.buffer || track.needsAudio) return null;
      const buf = track.buffer;
      const sr = buf.sampleRate || ctx.sampleRate;
      const N = this._specFftSize(sr);
      const ch = buf.getChannelData(0);
      if (ch.length < N) return null;
      // audioRev is this codebase's content revision: _ensureBaked bumps it only when a track is
      // genuinely re-baked (a bake-cache hit deliberately does not). Keying on it is what makes a
      // de-noise print, a clip edit or a Stage E pitch print invalidate the spectrum — the
      // staleness recorded as 제안.md P-1, which BOTH old length-based keys missed.
      const key = (track.audioRev || 0) + ":" + sr + ":" + N;
      this._specCache = this._specCache || {};
      let e = this._specCache[track.id];
      if (e && e.key === key) {
        if (!e.done && budgetMs > 0) this._specAdvance(e, ch, budgetMs);
        return e;
      }
      // ⚠️ While a track is RECORDING, audioRev climbs on every recordingPeaks batch, so a fresh
      // build would restart itself several times a second and never finish. Keep serving the
      // previous spectrum (stale on purpose) and rebuild once, after the rev settles.
      if (track.recording) return e || null;
      // No budget left this call? Do not even ALLOCATE yet. Creating all eight entries up front
      // cost 25 ms on the very first call (8 x 80 kB of mag+scratch at N=8192) against a 4.8 ms
      // median for every call after it — so tracks are started one at a time, each as the budget
      // reaches it. The curve fills in track by track, which is what it did anyway.
      if (!(budgetMs > 0)) return null;
      const frames = Math.max(1, Math.floor((ch.length - N) / N));
      e = this._specCache[track.id] = {
        key, sr, N, mag: new Float32Array(N >> 1), count: 0, pos: 0, done: false,
        pts: null, pub: null,
        // Scratch for the FFT, allocated ONCE per track and released when the build finishes.
        // Allocating these per call instead threw away ~25 MB over a build (2 x 32 kB x ~390
        // calls at N=8192), and the resulting GC showed up as a 24 ms spike against a 4.8 ms
        // median — the one thing this incremental design exists to avoid.
        re: new Float32Array(N), im: new Float32Array(N),
        stride: Math.max(1, Math.floor(frames / this.SPEC_FRAMES)),
      };
      if (budgetMs > 0) this._specAdvance(e, ch, budgetMs);
      return e;
    },

    _specAdvance(e, ch, budgetMs) {
      const t0 = performance.now();
      const N = e.N, half = N >> 1, win = this._specWindow(N);
      const re = e.re, im = e.im;
      while (e.pos + N <= ch.length) {
        im.fill(0);
        for (let i = 0; i < N; i++) re[i] = ch[e.pos + i] * win[i];
        fft(re, im);
        for (let i = 0; i < half; i++) e.mag[i] += Math.hypot(re[i], im[i]);
        e.count++;
        e.pos += N * e.stride;
        if (performance.now() - t0 >= budgetMs) break;
      }
      if (e.pos + N > ch.length) { e.done = true; e.re = null; e.im = null; }
      e.pts = null; e.pub = null;   // both are derived from mag/count
    },

    // Map one track onto the shared log grid. Each point averages the POWER of every bin inside
    // the band it represents instead of sampling a single bin with round(), which fixes both ends
    // at once (실측): at the low end many points landed on the SAME bin and drew a flat step,
    // while at 15 kHz one point spans ~14 bins and picking one of them was arbitrary noise.
    _specPointMags(e) {
      if (e.pts) return e.pts;
      const P = this.SPEC_POINTS, fmin = this.SPEC_FMIN, fmax = this.SPEC_FMAX;
      const half = e.N >> 1, binHz = e.sr / e.N;
      const ratio = Math.pow(fmax / fmin, 1 / (P - 1)), edge = Math.sqrt(ratio);
      const inv = 1 / Math.max(1, e.count);
      const out = new Float32Array(P);
      for (let p = 0; p < P; p++) {
        const fr = fmin * Math.pow(ratio, p);
        const lo = Math.max(1, Math.round(fr / edge / binHz));
        if (lo > half - 1) { out[p] = 0; continue; }   // above THIS track's Nyquist: no energy
        const hi = Math.max(lo, Math.min(half - 1, Math.round((fr * edge) / binHz)));
        let acc = 0;
        for (let b = lo; b <= hi; b++) { const m = e.mag[b] * inv; acc += m * m; }
        out[p] = Math.sqrt(acc / (hi - lo + 1));
      }
      e.pts = out;
      return out;
    },

    _specToPoints(mags) {
      const P = this.SPEC_POINTS, fmin = this.SPEC_FMIN;
      const ratio = Math.pow(this.SPEC_FMAX / fmin, 1 / (P - 1));
      const pts = [];
      let mn = Infinity, mx = -Infinity;
      for (let p = 0; p < P; p++) {
        const db = 20 * Math.log10(mags[p] + 1e-6);
        pts.push({ f: fmin * Math.pow(ratio, p), db });
        if (db < mn) mn = db;
        if (db > mx) mx = db;
      }
      const span = Math.max(1e-6, mx - mn);
      pts.forEach((q) => (q.n = (q.db - mn) / span));
      return pts;
    },

    // The master curve = what you are HEARING, not what the project happens to contain
    // (사용자 결정 2026-09-07). The trigger was Merge Tracks: bounce with the originals left on
    // mute+Keep and the SAME audio was summed twice, so the curve systematically disagreed with
    // the speakers — and an EQ reference that disagrees with what you hear has no purpose.
    // Weights use renderMix's exact formula so the two can never drift apart. Clip gain and clip
    // mute need nothing here: _ensureBaked already bakes them into track.buffer. Master EQ bands
    // and master volume are deliberately NOT applied — this curve is the EQ's INPUT and the EQ
    // response is drawn on top of it; applying them here would count them twice.
    computeSpectrum() {
      this.init();
      const anySolo = this._anySolo();
      const t0 = performance.now();
      const parts = [];
      let sig = "";
      for (const t of this.tracks) {
        const left = this.SPEC_BUDGET_MS - (performance.now() - t0);
        const e = this._trackSpecEntry(t, left > 0 ? left : 0);
        if (!e) continue;
        const p = t.params || {};
        const w = (p.mute ? 0 : (anySolo && !p.solo ? 0 : 1)) * (p.volume == null ? 1 : p.volume);
        // `count` is in the signature so a still-building track keeps refreshing the curve.
        sig += t.id + ":" + e.key + ":" + e.count + ":" + w.toFixed(4) + "|";
        if (w > 0) parts.push({ e, w });
      }
      if (this._spectrum && this._specKey === sig) return this._spectrum;
      // Power sum. Summing the magnitudes of separately-analysed tracks is not the same as
      // analysing their summed waveform — phase cancellation is lost — but measured against the
      // old path on realistic stems the NORMALISED curve differs by at most 9.5 px out of 156,
      // and power summation is the right model for sources that are not phase-locked. What it
      // buys: mute/solo/gain become a recombination of cached spectra — 0.014 ms instead of the
      // 311 ms a full re-sum costs (실측 5분·96 kHz·8트랙), i.e. a gain fader can be dragged.
      const P = this.SPEC_POINTS;
      const mags = new Float32Array(P);
      for (const part of parts) {
        const m = this._specPointMags(part.e), ww = part.w * part.w;
        for (let p = 0; p < P; p++) mags[p] += ww * m[p] * m[p];
      }
      for (let p = 0; p < P; p++) mags[p] = Math.sqrt(mags[p]);
      this._spectrum = this._specToPoints(mags);
      this._specKey = sig;
      return this._spectrum;
    },

    // The Vocal Strip's PRE curve: ALWAYS the take as recorded — mute, solo and track gain are
    // deliberately NOT applied (사용자 확정 2026-09-07). The strip is where you edit that vocal,
    // so its curve must not move when the fader does, and a muted track is still being edited.
    // Returns [{ f, db, n }] with db raw so the strip can add the 9-band EQ response before
    // normalising; [] when the track has no audio yet.
    computeTrackSpectrum(trackId) {
      this.init();
      const t = this.tracks.find((x) => x.id === trackId);
      // Infinity, NOT the frame budget: unlike the master curve this is not on a per-frame path.
      // app.jsx answers a one-off request when the strip opens or its target changes, so handing
      // back a partially-averaged spectrum would leave a coarse curve on screen until something
      // happened to ask again. One synchronous build (~120 ms at 48 kHz) is the old behaviour and
      // the right trade here. If computeSpectrum already advanced this entry, this finishes it.
      const e = this._trackSpecEntry(t, Infinity);
      if (!e) return [];
      if (!e.pub) e.pub = this._specToPoints(this._specPointMags(e));
      return e.pub;
    },

    // debounced reschedule for high-frequency edits (drag); ~50ms coalescing window
    _scheduleAutomationSoon() {
      clearTimeout(this._autoSchedTimer);
      this._autoSchedTimer = setTimeout(() => {
        this._autoSchedTimer = null;
        if (this.isPlaying) this._scheduleAutomation();
      }, 50);
    },

    _scheduleAutomation() {
      clearTimeout(this._autoSchedTimer); this._autoSchedTimer = null; // supersede any pending debounce
      const now = ctx.currentTime;
      // When the native engine is the audible output the web graph is muted
      // (masterOutputGain=0), so this per-track curve scheduling is INAUDIBLE — and it is
      // the crash source: it pre-schedules 64 loops of setValueCurveAtTime, and a gap-track
      // curve (audioIn's leading silence) scheduled as playback starts near the song end
      // trips a Chromium Web Audio CHECK, hard-crashing the renderer (exit 0x80000003, no JS
      // error). Native applies automation itself (sendTrackAutomationToNative), so skip it
      // while muted: park each autoGain neutral and clear pending events. (_startHotAddedTrack
      // gates on _outputMuted the same way.)
      if (this._outputMuted) {
        this.tracks.forEach((t) => { const g = t.nodes.autoGain.gain; g.cancelScheduledValues(now); g.setValueAtTime(1, now); });
        return;
      }
      const dur = this.duration;
      const loops = 64;
      this.tracks.forEach((t) => {
        const g = t.nodes.autoGain.gain;
        g.cancelScheduledValues(now);
        const hasGaps = t.clips && (t.clips.length > 1 || (t.clips[0] && (t.clips[0].start > 0.01 || t.clips[0].end < this.duration - 0.01)));
        const hasClipOverrides = t.clips && t.clips.some(c => c.params || c.automation);
        if (!t.params.autoOn && !hasGaps && !hasClipOverrides) { g.setValueAtTime(1, now); return; }
        const curve = (hasGaps || hasClipOverrides)
          ? this._buildCompositeCurve(t, 256)
          : buildAutoCurve(t, 256);
        // current playhead position within the loop
        const rate = this._activePlaybackRate();
        const pos = this._projectPositionAt(now, rate) % dur;
        const base = now - (pos / rate);      // audio time of loop start (pos = 0)
        const startT = now + 0.001;
        // current (partial) loop: slice the curve from `pos` so it stays aligned 1:1
        // with the audio (instead of cramming the whole loop into the remaining time).
        const partial = sliceCurveFrom(curve, pos / dur);
        const remain = (base + (dur / rate)) - startT; // ends exactly at the next loop boundary
        try {
          if (remain > 0.002 && partial.length >= 2) g.setValueCurveAtTime(partial, startT, remain);
          else g.setValueAtTime(curve[curve.length - 1], startT);
        } catch (e) {
          try { g.setValueAtTime(partial[0], startT); } catch (e2) {}
        }
        // subsequent full loops, back-to-back and aligned to audio loop boundaries
        for (let l = 1; l <= loops; l++) {
          const tstart = base + l * (dur / rate);
          if (tstart < now) continue;
          try { g.setValueCurveAtTime(curve, tstart, dur / rate); } catch (e) {}
        }
      });
    },

    _scheduleFade() {
      const g = masterFade.gain;
      const now = ctx.currentTime;
      // Inaudible while native drives the output (native does its own master fade). Skip the
      // 64-loop ramp pre-scheduling for the same CHECK-crash reason as _scheduleAutomation.
      if (this._outputMuted) { g.cancelScheduledValues(now); g.setValueAtTime(1, now); return; }
      const dur = this.duration;
      const fi = Math.min(this.master.fadeIn, dur / 2);
      const fo = Math.min(this.master.fadeOut, dur / 2);
      const rate = this._activePlaybackRate();
      const pos = this._projectPositionAt(now, rate) % dur;
      g.cancelScheduledValues(now);
      const base = now - (pos / rate);
      g.setValueAtTime(fadeVal(pos, dur, fi, fo), now);
      // ramp through the rest of this loop
      const steps = 48;
      for (let i = 1; i <= steps; i++) {
        const lp = (i / steps) * dur;
        if (lp <= pos) continue;
        g.linearRampToValueAtTime(fadeVal(lp, dur, fi, fo), base + (lp / rate));
      }
      // Schedule the same fade envelope for subsequent loop passes.
      const loops = 64;
      for (let loop = 1; loop <= loops; loop++) {
        const loopStart = base + loop * (dur / rate);
        g.setValueAtTime(fadeVal(0, dur, fi, fo), loopStart);
        for (let i = 1; i <= steps; i++) {
          const lp = (i / steps) * dur;
          g.linearRampToValueAtTime(
            fadeVal(lp, dur, fi, fo),
            loopStart + (lp / rate)
          );
        }
      }
    },

    setLoop(val) { this.loopEnabled = !!val; },

    // Mute/un-mute the audible web-audio output WITHOUT touching master.volume state.
    // The audio bridge calls this when the native JUCE engine connects/disconnects:
    // while native is the active output the web engine is muted to prevent double
    // playback; on fallback to local it is un-muted so the web engine is audible again.
    setOutputMuted(muted) {
      const wasMuted = this._outputMuted;
      this._outputMuted = !!muted;
      if (!ctx || !masterOutputGain) return;
      ramp(masterOutputGain.gain, this._outputMuted ? 0 : 1);
      // Un-muting mid-playback (native crash → switchToLocal safety net): automation/fade
      // were skipped while muted, so the web output would be flat until the next play.
      // Reschedule now so the fallback is audible with correct envelopes.
      if (wasMuted && !this._outputMuted && this.isPlaying) {
        this._scheduleAutomation();
        this._scheduleFade();
      }
    },

    async play(options = {}) {
      this.init();
      if (ctx.state === "suspended") ctx.resume();
      if (this.isPlaying) return;
      if (this.repeatPlayEnabled && this.loopRange) {
        if (this._offset < this.loopRange.start || this._offset > this.loopRange.end) {
          this._offset = this.loopRange.start;
        }
      }
      const token = ++this._playToken;
      const requestedRate = this._projectRate();
      if (this._shouldUseRealtimeStretch(requestedRate)) {
        await this._prepareRealtimeStretch(requestedRate);
        if (token !== this._playToken || this.isPlaying) return;
      }
      if (this._fallbackKeyShiftSemis() !== 0) {
        await this._prepareKeyShift(requestedRate);
        if (token !== this._playToken || this.isPlaying) return;
      }
      const now = ctx.currentTime + 0.02;
      this._startTime = now;
      this._sources = [];
      this._appliedRate = this._projectRate(); // 현재 재생에 적용된 전역 템포 rate (재시작 판단용)
      this.tracks.forEach((t) => {
        const src = ctx.createBufferSource();
        const rate = this._trackPlaybackRate(t);
        const sourceBuffer = this._playbackBufferForTrack(t, rate);
        const usingStretchPreview = sourceBuffer !== t.buffer;
        src.buffer = sourceBuffer;
        try { src.playbackRate.value = rate; } catch (e) {}
        if (usingStretchPreview) {
          try { src.playbackRate.value = 1; } catch (e) {}
        }
        // Repeat is controlled by the engine at the song boundary so toggling
        // the button during playback does not require rebuilding live sources.
        src.loop = false;
        src.connect(t.nodes.fxIn);
        src.start(now, this._sourceOffsetForTrack(t, sourceBuffer, rate));
        t._liveSource = src; // so removeTrack() can stop just this track mid-playback
        this._sources.push(src);
      });
      this.isPlaying = true;
      this._scheduleAutomation();
      if (options.skipFade) {
        try {
          masterFade.gain.cancelScheduledValues(ctx.currentTime);
          masterFade.gain.setValueAtTime(1, ctx.currentTime);
        } catch (e) {}
      } else {
        this._scheduleFade();
      }
      // Tag this rAF loop with the play token so a later play/seek/stop (each bumps
      // _playToken) retires it. Without the tag, seek-while-playing (stop→play) leaves the
      // previous loop's already-scheduled rAF alive — it re-checks only isPlaying, which
      // the new play has set true again — so every such seek accretes another concurrent
      // _loop chain. They pile up, each firing _emit() (a full React re-render) per frame,
      // until the renderer saturates and the window goes black.
      this._loop(this._playToken);
    },

    pause() {
      if (!ctx || !this.isPlaying) return;
      this._playToken++;
      clearTimeout(this._tempoRestartTimer);
      this._tempoRestartTimer = null;
      clearTimeout(this._keyRestartTimer);
      this._keyRestartTimer = null;
      this._stretchPreviewPreparing = false;
      this._offset = this.getPlayhead();
      this._stopSources();
      this.isPlaying = false;
    },

    stop() {
      this._playToken++;
      clearTimeout(this._tempoRestartTimer);
      this._tempoRestartTimer = null;
      clearTimeout(this._keyRestartTimer);
      this._keyRestartTimer = null;
      this._stretchPreviewPreparing = false;
      if (this.repeatPlayEnabled && this.loopRange) {
        this._offset = this.loopRange.start;
      } else {
        this._offset = 0;
      }
      if (ctx) this._stopSources();
      this.isPlaying = false;
      this._emit();
    },

    _stopSources() {
      clearTimeout(this._autoSchedTimer); this._autoSchedTimer = null;
      this._sources.forEach((s) => { try { s.stop(); } catch (e) {} });
      this._sources = [];
      this.tracks.forEach((t) => { t._liveSource = null; });
    },

    seek(t) {
      this._offset = Math.max(0, Math.min(t, this.duration));
      if (this.isPlaying) { this._stopSources(); this.isPlaying = false; this.play(); }
      else this._emit();
    },

    getPlayhead() {
      if (!ctx) return this._offset;
      if (!this.isPlaying) return this._offset;
      const raw = this._projectPositionAt(ctx.currentTime);
      return this.loopEnabled ? raw % this.duration : Math.min(raw, this.duration);
    },

    getTrackLevel(id) {
      const t = this.tracks.find((x) => x.id === id);
      if (!t || !ctx) return 0;
      const buf = t._meterBuf;
      t.nodes.meter.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      return Math.min(1, Math.sqrt(sum / buf.length) * 2.2);
    },

    getMasterLevel() {
      if (!ctx) return 0;
      const buf = new Float32Array(masterAnalyser.fftSize);
      masterAnalyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      return Math.min(1, Math.sqrt(sum / buf.length) * 2.0);
    },

    getMasterStereoLevels() {
      if (!ctx || !masterAnalyserL || !masterAnalyserR) {
        const m = this.getMasterLevel();
        return { l: m, r: m };
      }
      const rms = (an) => {
        const buf = new Float32Array(an.fftSize);
        an.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        return Math.min(1, Math.sqrt(sum / buf.length) * 2.0);
      };
      return { l: rms(masterAnalyserL), r: rms(masterAnalyserR) };
    },

    getMasterBandLevels() {
      if (!ctx || !masterAnalyser) return EQ_FREQS.map(() => 0);
      const bins = new Uint8Array(masterAnalyser.frequencyBinCount);
      masterAnalyser.getByteFrequencyData(bins);
      const nyquist = ctx.sampleRate / 2;
      const bounds = EQ_FREQS.map((f, i) => {
        const lo = i === 0 ? 30 : Math.sqrt(EQ_FREQS[i - 1] * f);
        const hi = i === EQ_FREQS.length - 1 ? nyquist : Math.sqrt(f * EQ_FREQS[i + 1]);
        return [lo, hi];
      });
      return bounds.map(([lo, hi], i) => {
        const a = Math.max(0, Math.floor((lo / nyquist) * bins.length));
        const b = Math.min(bins.length - 1, Math.ceil((hi / nyquist) * bins.length));
        let sum = 0, count = 0;
        for (let k = a; k <= b; k++) { sum += bins[k]; count++; }
        const shaped = Math.pow((sum / Math.max(1, count)) / 255, 0.72);
        return Math.max(0, Math.min(1, shaped + (this.master.bands[i] || 0) / 42));
      });
    },

    // Route the web engine's output to a specific device (settings UI). The native
    // engine picks its own device via JUCE; this keeps the pre-handover / fallback
    // web output on the same interface so sound doesn't jump between devices.
    // `label` is the device display name as the OS reports it ("" = system default).
    // AudioContext.setSinkId wants a Chromium deviceId, so match by label.
    async setOutputDevice(label) {
      this._outputDeviceLabel = label || "";
      if (!ctx || typeof ctx.setSinkId !== "function") return false;
      try {
        if (!this._outputDeviceLabel) { await ctx.setSinkId(""); return true; }
        const devices = await navigator.mediaDevices.enumerateDevices();
        const outs = devices.filter((d) => d.kind === "audiooutput");
        const norm = (s) => (s || "").toLowerCase().replace(/\s+/g, " ").trim();
        const want = norm(this._outputDeviceLabel);
        const hit = outs.find((d) => norm(d.label) === want)
                 || outs.find((d) => norm(d.label).includes(want) || want.includes(norm(d.label)));
        if (!hit) return false;
        await ctx.setSinkId(hit.deviceId);
        return true;
      } catch (e) {
        console.warn("[audio-engine] setOutputDevice failed:", e);
        return false;
      }
    },

    onTick(cb) { this._tickCbs.push(cb); },
    _emit() { this._tickCbs.forEach((cb) => cb()); },
    _lastLoop: 0,
    _loop(token) {
      // Stale chain from a superseded play/seek/stop — let it die (see play()).
      if (!this.isPlaying || token !== this._playToken) return;
      // Source nodes are one-shot. At the song boundary the engine decides
      // whether to start a fresh pass or stop, using the latest Repeat state.
      const raw = this._projectPositionAt(ctx.currentTime);
      if (this.repeatPlayEnabled && this.loopRange) {
        if (raw >= this.loopRange.end) {
          this._offset = this.loopRange.start;
          this._stopSources();
          this.isPlaying = false;
          this.play({ skipFade: true });
          return;
        }
      }
      if (raw >= this.duration) {
        if (this.loopEnabled) {
          this._offset = 0;
          this._stopSources();
          this.isPlaying = false;
          this.play({ skipFade: true });
          return;
        }
        this.stop();
        return;
      }
      this._emit();
      requestAnimationFrame(() => this._loop(token));
    },

    // ---- offline render to WAV (for export) ----
    async renderMix(onProgress, options = {}) {
      this.init();
      const trackIds = Array.isArray(options.trackIds) ? options.trackIds.filter(Boolean) : null;
      const selectedTrackSet = trackIds && trackIds.length ? new Set(trackIds) : null;
      const tracksForRender = selectedTrackSet
        ? this.tracks.filter((t) => selectedTrackSet.has(t.id))
        : this.tracks;
      // Render at the requested target sample rate (export dialog), not the system
      // device rate. Source buffers are auto-resampled by OfflineAudioContext.
      const reqSr = options.sampleRate || ctx.sampleRate;
      const sr = Math.max(8000, Math.min(192000, reqSr));
      const renderRate = options.applyTempo === false ? 1 : this._projectRate();
      const preservePitch = !!options.preservePitch && Math.abs(renderRate - 1) > 0.001;
      const graphRate = preservePitch ? 1 : renderRate;
      const renderDuration = this.duration / graphRate;
      const targetDuration = this.duration / renderRate;
      const hasRenderRange = options.range && Number.isFinite(options.range.start) && Number.isFinite(options.range.end) && options.range.end > options.range.start;
      const outputChannels = (options.channels === 1 || options.channels === "mono") ? 1 : 2;
      const cacheable = !selectedTrackSet && !hasRenderRange && outputChannels === 2 && options.timelineBounce !== true;
      const cacheKey = cacheable ? this._renderCacheSignature(sr, options.normalize, renderRate, preservePitch) : null;
      if (cacheable && this._renderCacheKey === cacheKey && this._renderCacheBuffer) {
        if (onProgress) onProgress(1);
        return this._renderCacheBuffer;
      }
      const len = Math.ceil(renderDuration * sr);
      // v2.13.4 — measured only if some vocal strip will actually insert a compressor.
      const compTracks = tracksForRender.filter((t) => t && (t.kind === "audioIn" || t.kind === "bounce")
        && (() => { const v = normalizeVocalFx(t.params && t.params.vocalFx); return v.enabled && v.comp.on; })());
      const needsComp = compTracks.length > 0;
      const compLat = needsComp ? await compressorLatencySamples(sr) : 0;
      // v2.13.5 — silent PRE-ROLL when a compressor is in the graph. A freshly created
      // Chromium DynamicsCompressorNode starts at ~0.35 gain and recovers over its Release
      // time — at ratio 1 too (measured: Release 120 ms → 0.37 / 0.55 / 0.86 / 1.00 at
      // 0 / 20 / 60 / 120 ms). A Comp track with sound from the first sample came out
      // ducked for ~Release (T-2.13.5-3, 2026-12-04). Feeding silence first settles it
      // (measured: 1 × Release is already at steady state; we use 2×, min 50 ms). The
      // whole timeline is rendered preSec later and the head is cut off below. This also
      // leaves room to start a Comp track compLat EARLY, so its first 6 ms are no longer
      // lost (v2.13.4 limitation). Without a compressor preN = 0: renders are unchanged.
      const maxRelSec = compTracks.reduce((m, t) => {
        const v = normalizeVocalFx(t.params && t.params.vocalFx);
        return Math.max(m, Math.min(1, Math.max(0, (Number(v.comp.release) || 0) / 1000)));
      }, 0);
      const preN = needsComp ? Math.ceil((Math.max(0.05, 2 * maxRelSec) * sr)) + compLat : 0;
      const preSec = preN / sr;
      const off = new OfflineAudioContext(2, len + preN, sr);
      // rebuild graph in offline ctx
      const conv = off.createConvolver(); conv.buffer = makeIR(off, 2.4, 2.6);
      const mBus = off.createGain();
      // 9-band master EQ
      let node = mBus;
      EQ_FREQS.forEach((f, i) => {
        const b = off.createBiquadFilter();
        b.type = "peaking";
        b.frequency.setValueAtTime(f, 0);
        b.Q.setValueAtTime(1.1, 0);
        b.gain.setValueAtTime(this.master.bands[i] || 0, 0);
        node.connect(b); node = b;
      });
      const fade = off.createGain();
      // Intentional export policy:
      // Master Volume is a listener-side monitoring control for the user's
      // speakers/headphones, so it must not attenuate rendered files. Exports
      // should reflect track gain, automation, pan, master EQ/FX, and fades,
      // while ignoring only the playback monitoring volume. Do not replace
      // this with `this.master.volume` unless the export policy changes.
      const mv = off.createGain(); mv.gain.setValueAtTime(1, 0);
      // master FX
      const mConvO = off.createConvolver(); mConvO.buffer = makeIR(off, 2.8, 3.0);
      const mRev = off.createGain(); mRev.gain.setValueAtTime(this.master.reverb, 0);
      const mDel = off.createDelay(1.2); mDel.delayTime.setValueAtTime(0.3, 0);
      const mFbO = off.createGain(); mFbO.gain.setValueAtTime(0.36, 0);
      const mEch = off.createGain(); mEch.gain.setValueAtTime(this.master.echo, 0);
      const mMix = off.createGain();

      // Ambience (room type) bus — mirror the realtime graph so Export matches playback
      const ambSpec = this.master.roomParams || ROOM_PRESETS[this.master.room] || ROOM_PRESETS.none;
      const ambCO = off.createConvolver(); ambCO.buffer = makeRoomIR(off, ambSpec);
      const ambSO = off.createGain(); ambSO.gain.setValueAtTime(ambSpec.wet, 0);

      node.connect(fade); fade.connect(mv);
      mv.connect(mMix);
      mv.connect(mRev); mRev.connect(mConvO); mConvO.connect(mMix);
      mv.connect(mEch); mEch.connect(mDel); mDel.connect(mFbO); mFbO.connect(mDel); mDel.connect(mMix);
      mv.connect(ambSO); ambSO.connect(ambCO); ambCO.connect(mMix);

      // Master tone shaping — Saturation → Widener → Exciter/Enhancer.
      // Mirror of the realtime monitoring chain (see init()) so Export matches
      // playback. Each stage is inserted ONLY when its amount is non-zero: with
      // everything at 0 the signal path is `mMix → limiter` exactly as before, so
      // projects that don't use these effects render byte-for-byte unchanged.
      // (The realtime chain ends in a DynamicsCompressor; Export keeps its
      // zero-latency soft-clipper limiter below instead, by render policy.)
      const FX_EPS = 1e-4;
      const satVal = this.master.saturation || 0;
      const widVal = this.master.widener || 0;
      const excVal = this.master.exciter || 0;
      let colorTail = mMix;

      if (satVal > FX_EPS) {
        // Saturation: tanh waveshaper with dry/wet blend.
        const satDry = off.createGain(); satDry.gain.setValueAtTime(1.0 - satVal * 0.4, 0);
        const satWet = off.createGain(); satWet.gain.setValueAtTime(satVal * 0.8, 0);
        const satShaper = off.createWaveShaper();
        const n = 44100, k = 4.0, comp = 1.0 / Math.tanh(k), cv = new Float32Array(n);
        for (let i = 0; i < n; i++) { const x = (i * 2) / (n - 1) - 1; cv[i] = Math.tanh(k * x) * comp; }
        satShaper.curve = cv;
        const satOut = off.createGain();
        colorTail.connect(satDry); satDry.connect(satOut);
        colorTail.connect(satShaper); satShaper.connect(satWet); satWet.connect(satOut);
        colorTail = satOut;
      }

      if (widVal > FX_EPS) {
        // Stereo Widener: mid/side matrix via split → 4 gains → merge.
        const wW = 1.0 + widVal * 1.5;
        const widSplit = off.createChannelSplitter(2);
        const widMerge = off.createChannelMerger(2);
        const widLL = off.createGain(); widLL.gain.setValueAtTime(0.5 * (1.0 + wW), 0);
        const widRR = off.createGain(); widRR.gain.setValueAtTime(0.5 * (1.0 + wW), 0);
        const widRL = off.createGain(); widRL.gain.setValueAtTime(0.5 * (1.0 - wW), 0);
        const widLR = off.createGain(); widLR.gain.setValueAtTime(0.5 * (1.0 - wW), 0);
        const widOut = off.createGain();
        colorTail.connect(widSplit);
        widSplit.connect(widLL, 0); widSplit.connect(widLR, 0);
        widSplit.connect(widRL, 1); widSplit.connect(widRR, 1);
        widLL.connect(widMerge, 0, 0); widRL.connect(widMerge, 0, 0);
        widLR.connect(widMerge, 0, 1); widRR.connect(widMerge, 0, 1);
        widMerge.connect(widOut);
        colorTail = widOut;
      }

      if (excVal > FX_EPS) {
        // Exciter / Enhancer: high-passed harmonic generation blended back in (wet).
        const excHPF = off.createBiquadFilter();
        excHPF.type = "highpass"; excHPF.frequency.setValueAtTime(3000, 0); excHPF.Q.setValueAtTime(0.707, 0);
        const excShaper = off.createWaveShaper();
        const n = 44100, cv = new Float32Array(n);
        for (let i = 0; i < n; i++) { const x = (i * 2) / (n - 1) - 1; cv[i] = x + 0.35 * x * x; }
        excShaper.curve = cv;
        const excWet = off.createGain(); excWet.gain.setValueAtTime(excVal * 0.5, 0);
        const excOut = off.createGain();
        colorTail.connect(excOut); // dry
        colorTail.connect(excHPF); excHPF.connect(excShaper); excShaper.connect(excWet); excWet.connect(excOut);
        colorTail = excOut;
      }

      // timelineBounce (Merge Tracks, v2.12.2): the track sum goes straight out. The master
      // nodes above are still built but left unconnected to the destination, so they are
      // silent — this keeps the Export path below byte-for-byte as it was.
      const timelineBounce = options.timelineBounce === true;
      const useLimiter = !timelineBounce && options.normalize !== false;
      if (timelineBounce) {
        mBus.connect(off.destination);
      } else if (useLimiter) {
        // WaveShaper soft-clipper: zero look-ahead latency (DynamicsCompressor added ~10ms delay)
        const clipper = off.createWaveShaper();
        const nc = 4096;
        const cv = new Float32Array(nc);
        const kn = 0.9;
        for (let i = 0; i < nc; i++) {
          const x = (i * 2) / (nc - 1) - 1;
          const a = Math.abs(x);
          const y = a <= kn ? a : kn + (1 - kn) * Math.tanh((a - kn) / (1 - kn));
          cv[i] = x >= 0 ? y : -y;
        }
        clipper.curve = cv;
        colorTail.connect(clipper); clipper.connect(off.destination);
      } else {
        colorTail.connect(off.destination);
      }
      const rr = off.createGain(); rr.gain.setValueAtTime(0.9, 0); conv.connect(rr); rr.connect(mBus);
      // fade automation
      const fi = Math.min(this.master.fadeIn / graphRate, renderDuration / 2);
      const fo = Math.min(this.master.fadeOut / graphRate, renderDuration / 2);
      // (v2.13.5: timeline time t is context time preSec + t — preSec is 0 without a compressor)
      fade.gain.setValueAtTime(fi > 0 ? 0 : 1, 0);
      if (fi > 0) { fade.gain.setValueAtTime(0, preSec); fade.gain.linearRampToValueAtTime(1, preSec + fi); }
      if (fo > 0) { fade.gain.setValueAtTime(1, preSec + renderDuration - fo); fade.gain.linearRampToValueAtTime(0, preSec + renderDuration); }

      const anySolo = options.respectSolo === false ? false : this._anySolo();
      // Pitch-shift (Vari Key) for the offline render. Baked into the source buffer so
      // the exported file matches realtime playback. Tempo is still applied by graphRate
      // (playbackRate) below; for the common Vari-Key-only case graphRate is 1 so the
      // shift is exact.
      // applyKey:false (Merge Tracks → timeline bounce, v1.46.0) renders at the ORIGINAL
      // pitch, mirroring applyTempo:false above. Export leaves it unset → Vari Key applies.
      const exportSemis = options.applyKey === false ? 0 : this._exportKeyShiftSemis();
      tracksForRender.forEach((t) => {
        if (!t || !t.buffer || t.needsAudio) return;
        const p = t.params;
        const audible = options.respectMute === false ? 1 : (p.mute ? 0 : (anySolo && !p.solo ? 0 : 1));
        // v2.13.0 — tracks keep their file rate. A track at another rate than the render
        // (Merge of 48 kHz + 96 kHz stems renders at 96 kHz) is conformed here with the sinc
        // resampler; left to AudioBufferSourceNode it would be linearly interpolated. Not
        // cached — a render-rate copy of a whole track is too large to keep around.
        const baseBuffer = conformRate(t.buffer, sr, false);
        let srcBuffer = baseBuffer;
        if (exportSemis !== 0 && t.buffer) {
          const kp = t._keyShiftPreview;
          srcBuffer = (baseBuffer === t.buffer && kp && kp.semis === exportSemis && kp.base === t.buffer && kp.buffer)
            ? kp.buffer
            : pitchShiftBuffer(off, baseBuffer, exportSemis);
        }
        const src = off.createBufferSource(); src.buffer = srcBuffer;
        const rate = graphRate;
        try { src.playbackRate.setValueAtTime(rate, 0); } catch (e) {}
        const fd = off.createGain(); fd.gain.setValueAtTime(audible * p.volume, 0);
        const ag = off.createGain();
        const pn = off.createStereoPanner(); pn.pan.setValueAtTime(p.pan, 0);
        const rs = off.createGain(); rs.gain.setValueAtTime(p.reverb, 0);
        const es = off.createGain(); es.gain.setValueAtTime(p.echo, 0);
        // Match native/realtime per-track echo: 0.3s delay, 0.34 fb, wet ×0.45.
        const dl = off.createDelay(1.0); dl.delayTime.setValueAtTime(0.3, 0);
        const fb = off.createGain(); fb.gain.setValueAtTime(0.34, 0);
        const er = off.createGain(); er.gain.setValueAtTime(0.45, 0);
        // Vocal channel-strip insert (pre-fader) — replicate the realtime chain so
        // Export == playback. Only for vocal tracks with the strip enabled; else src→fd.
        const vfx = normalizeVocalFx(t.params.vocalFx);
        const vocalOn = (t.kind === "audioIn" || t.kind === "bounce") && vfx.enabled && (vfx.eq.on || vfx.comp.on || vfx.hpf.on);
        let vHead = fd; // node the source feeds into (insert input, or fd if bypassed)
        let srcLeadSec = 0; // v2.13.4 — insert latency to cancel (context seconds)
        if (vocalOn) {
          // HPF first (Noise Gate is native-only in Export too — the native engine renders it).
          // v2.13.5 — each stage goes in ONLY when it is on, like the native strip
          // (AudioEngine.h: `if (vocalHpfOn)` …). An "off" HPF used to stay in the graph as a
          // 10 Hz high-pass: inaudible, but it rotates the bass phase — a Comp-only 1:1 Merge
          // nulled at just −18 dB against its source (88 % of the residual at 40–80 Hz,
          // the 10 Hz HPF signature; T-2.13.4-4, 2026-12-04). Merge must equal playback.
          const stages = [];
          if (vfx.hpf.on) {
            const oHpf = off.createBiquadFilter();
            oHpf.type = "highpass"; oHpf.Q.value = 0.707;
            oHpf.frequency.setValueAtTime(Math.max(20, Math.min(Number(vfx.hpf.freq) || 90, 400)), 0);
            stages.push([oHpf, oHpf]);
          }
          if (vfx.eq.on) {
            const oEq = EQ_FREQS.map((f, i) => {
              const b = off.createBiquadFilter();
              b.type = "peaking"; b.frequency.value = f; b.Q.value = 1.1;
              b.gain.setValueAtTime(Number(vfx.eq.geq[i]) || 0, 0);
              return b;
            });
            for (let i = 1; i < oEq.length; i++) oEq[i - 1].connect(oEq[i]);
            stages.push([oEq[0], oEq[oEq.length - 1]]);
          }
          // v2.13.4 — the compressor goes in ONLY when Comp is on. Its 6 ms look-ahead is
          // there even at 1:1, so an EQ/HPF-only strip used to shift the track for nothing.
          if (vfx.comp.on) {
            const oComp = off.createDynamicsCompressor();
            oComp.threshold.setValueAtTime(vfx.comp.threshold, 0);
            oComp.knee.setValueAtTime(6, 0);
            oComp.ratio.setValueAtTime(Math.max(1, vfx.comp.ratio), 0);
            oComp.attack.setValueAtTime(Math.max(0, (vfx.comp.attack || 0) / 1000), 0);
            oComp.release.setValueAtTime(Math.max(0, (vfx.comp.release || 0) / 1000), 0);
            const oMk = off.createGain();
            oMk.gain.setValueAtTime(Math.pow(10, (vfx.comp.makeup || 0) / 20), 0);
            oComp.connect(oMk);
            stages.push([oComp, oMk]);
            srcLeadSec = compLat / sr;   // start the source this much EARLIER (see src.start)
          }
          // src -> [hpf] -> [eq] -> [comp -> makeup] -> fd   (vocalOn guarantees ≥ 1 stage)
          for (let i = 1; i < stages.length; i++) stages[i - 1][1].connect(stages[i][0]);
          stages[stages.length - 1][1].connect(fd);
          vHead = stages[0][0];
        }
        src.connect(vHead); fd.connect(ag); ag.connect(pn);
        pn.connect(mBus); pn.connect(rs); rs.connect(conv);
        pn.connect(es); es.connect(dl); dl.connect(fb); fb.connect(dl); dl.connect(er); er.connect(mBus);
        const rHasGaps = t.clips && (t.clips.length > 1 || (t.clips[0] && (t.clips[0].start > 0.01 || t.clips[0].end < this.duration - 0.01)));
        const rHasOverrides = t.clips && t.clips.some(c => c.params || c.automation);
        if (p.autoOn || rHasGaps || rHasOverrides) {
          const curve = (rHasGaps || rHasOverrides)
            ? this._buildCompositeCurve(t, 512)
            : buildAutoCurve(t, 512);
          ag.gain.setValueCurveAtTime(curve, preSec, renderDuration);
        }
        // v2.13.4 — cancel the compressor's look-ahead. v2.13.5: start the source srcLeadSec
        // EARLY (inside the pre-roll, preSec ≥ compLat) from buffer position 0, instead of
        // skipping its first 6 ms. The output then lines up with the other tracks and with
        // the automation curve (applied after the insert), and nothing is lost.
        src.start(preSec - srcLeadSec, 0);
      });
      let rendered;
      if (onProgress) {
        let prog = 0;
        const iv = setInterval(() => { prog = Math.min(0.95, prog + Math.random() * 0.13); onProgress(prog); }, 120);
        rendered = await off.startRendering();
        clearInterval(iv); onProgress(1);
      } else {
        rendered = await off.startRendering();
      }
      // Trim any leading silence the render pipeline introduces, but PRESERVE the
      // target render length: shift left by `ts` and zero-fill the tail. Shortening
      // the buffer even by 1 frame makes duration e.g. 4.999979s, which Windows
      // Explorer floors to "4s" for a nominally 5s file.
      // v2.13.5 — drop the compressor pre-roll first (exact length len, as before).
      if (preN > 0) {
        const cut = off.createBuffer(rendered.numberOfChannels, len, sr);
        for (let c = 0; c < rendered.numberOfChannels; c++)
          cut.getChannelData(c).set(rendered.getChannelData(c).subarray(preN, preN + len));
        rendered = cut;
      }
      let ts = 0;
      const c0 = rendered.getChannelData(0);
      const c1 = rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : c0;
      // A timeline bounce must stay sample-aligned with its sources — never shift it.
      const maxTs = timelineBounce ? 0 : Math.floor(sr * 0.05); // max 50ms
      while (ts < maxTs && ts < c0.length && Math.abs(c0[ts]) < 1e-4 && Math.abs(c1[ts]) < 1e-4) ts++;
      let result = rendered;
      if (ts > 0) {
        const out = off.createBuffer(rendered.numberOfChannels, rendered.length, sr);
        for (let c = 0; c < rendered.numberOfChannels; c++)
          out.getChannelData(c).set(rendered.getChannelData(c).subarray(ts)); // tail stays zero-filled
        result = out;
      }
      if (preservePitch) {
        result = timeStretchBuffer(off, result, renderRate, Math.max(1, Math.ceil(targetDuration * sr)));
      }
      if (hasRenderRange) {
        const startFrame = Math.max(0, Math.floor((options.range.start / Math.max(0.001, renderRate)) * result.sampleRate));
        const endFrame = Math.min(result.length, Math.ceil((options.range.end / Math.max(0.001, renderRate)) * result.sampleRate));
        const outLen = Math.max(1, endFrame - startFrame);
        const ranged = off.createBuffer(result.numberOfChannels, outLen, result.sampleRate);
        for (let c = 0; c < result.numberOfChannels; c++) {
          ranged.getChannelData(c).set(result.getChannelData(c).subarray(startFrame, endFrame));
        }
        result = ranged;
      }
      if (outputChannels === 1 && result.numberOfChannels > 1) {
        const mono = off.createBuffer(1, result.length, result.sampleRate);
        const dst = mono.getChannelData(0);
        const channels = result.numberOfChannels;
        for (let c = 0; c < channels; c++) {
          const src = result.getChannelData(c);
          for (let i = 0; i < result.length; i++) dst[i] += src[i] / channels;
        }
        result = mono;
      }
      if (cacheable) {
        this._renderCacheKey = cacheKey;
        this._renderCacheBuffer = result;
      }
      return result;
    },
  };

  // ---------- helpers exposed ----------------------------------
  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { const tr = re[i]; re[i] = re[j]; re[j] = tr; const ti = im[i]; im[i] = im[j]; im[j] = ti; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const ur = re[i + k], ui = im[i + k];
          const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
          const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
          re[i + k] = ur + vr; im[i + k] = ui + vi;
          re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
          const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
        }
      }
    }
  }
  function ramp(param, val) {
    if (!param || !ctx) return;
    try {
      param.cancelScheduledValues(ctx.currentTime);
      param.setTargetAtTime(val, ctx.currentTime, 0.02);
    } catch (e) { try { param.value = val; } catch (e2) {} }
  }
  function fadeVal(pos, dur, fi, fo) {
    if (fi > 0 && pos < fi) return pos / fi;
    if (fo > 0 && pos > dur - fo) return Math.max(0, (dur - pos) / fo);
    return 1;
  }

  function waitForPaint() {
    return new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    });
  }

  function timeStretchBuffer(context, input, rate, targetLength) {
    const sr = input.sampleRate || 44100;
    const channels = input.numberOfChannels || 1;
    const outLen = Math.max(1, targetLength || Math.ceil(input.length / Math.max(0.001, rate)));
    const output = context.createBuffer(channels, outLen, sr);
    if (!input.length || Math.abs(rate - 1) < 0.001) {
      for (let c = 0; c < channels; c++) {
        output.getChannelData(c).set(input.getChannelData(c).subarray(0, outLen));
      }
      return output;
    }

    const grainSize = Math.max(1024, Math.min(4096, Math.floor(sr * 0.055)));
    const hopOut = Math.max(256, Math.floor(grainSize / 4));
    const overlap = grainSize - hopOut;
    const searchRadius = Math.max(128, Math.min(768, Math.floor(sr * 0.012)));
    const searchStep = 32;
    const matchLength = Math.max(128, Math.min(768, overlap, grainSize));
    const inChannels = [];
    const outChannels = [];
    for (let c = 0; c < channels; c++) {
      inChannels.push(input.getChannelData(c));
      outChannels.push(output.getChannelData(c));
    }

    let frame = 0;
    for (let outPos = 0; outPos < outLen; outPos += hopOut, frame++) {
      const nominalIn = Math.round(frame * hopOut * rate);
      const inPos = frame === 0
        ? 0
        : findBestWsolaPosition(inChannels, outChannels, nominalIn, outPos, input.length, grainSize, overlap, matchLength, searchRadius, searchStep);
      const frames = Math.min(grainSize, input.length - inPos, outLen - outPos);
      if (frames <= 0) break;
      for (let c = 0; c < channels; c++) {
        const src = inChannels[c];
        const dst = outChannels[c];
        for (let i = 0; i < frames; i++) {
          const oi = outPos + i;
          const v = src[inPos + i];
          if (frame > 0 && i < overlap && oi < outLen) {
            const fadeIn = i / overlap;
            dst[oi] = dst[oi] * (1 - fadeIn) + v * fadeIn;
          } else {
            dst[oi] = v;
          }
        }
      }
    }
    return output;
  }

  // Pitch-shift an AudioBuffer by `semitones` while preserving its length/tempo, used
  // by the WebAudio fallback (Phase 2) so the browser path can transpose like the
  // native SoundTouch engine. The output buffer has the SAME length as the input, so
  // multi-track sync, playhead, and offset math are unchanged.
  //
  // soundtouchjs' SimpleFilter stops processing the final <16384-frame input chunk, so
  // we pad the source with trailing silence to flush the real tail through the pipe,
  // then keep only the first `input.length` output frames (verified: leading latency ≈
  // 0, full energy preserved to the end).
  function pitchShiftBuffer(context, input, semitones) {
    const sr = input.sampleRate || 44100;
    const channels = input.numberOfChannels || 1;
    const len = input.length || 0;
    const output = context.createBuffer(channels, Math.max(1, len), sr);
    const STJS = (typeof window !== "undefined") ? window.SoundTouchJS : null;
    if (!len || !semitones || !STJS) {
      for (let c = 0; c < channels; c++) {
        output.getChannelData(c).set(input.getChannelData(c).subarray(0, len));
      }
      return output;
    }
    const { SoundTouch, SimpleFilter, WebAudioBufferSource } = STJS;
    const PAD = 32768;
    const padded = context.createBuffer(channels, len + PAD, sr);
    for (let c = 0; c < channels; c++) padded.getChannelData(c).set(input.getChannelData(c));

    const st = new SoundTouch();
    st.tempo = 1;
    st.rate = 1;
    st.pitchSemitones = semitones;
    const filter = new SimpleFilter(new WebAudioBufferSource(padded), st);
    const BUF = 8192;
    const tmp = new Float32Array(BUF * 2); // SoundTouch emits interleaved stereo
    const outCh = [];
    for (let c = 0; c < channels; c++) outCh.push(output.getChannelData(c));
    let written = 0, got;
    while ((got = filter.extract(tmp, BUF)) > 0) {
      for (let i = 0; i < got && written < len; i++) {
        for (let c = 0; c < channels; c++) outCh[c][written] = tmp[i * 2 + (c > 0 ? 1 : 0)];
        written++;
      }
      if (written >= len) break;
    }
    return output;
  }

  function findBestWsolaPosition(inChannels, outChannels, nominalIn, outPos, inputLength, grainSize, overlap, matchLength, searchRadius, searchStep) {
    const minIn = Math.max(0, nominalIn - searchRadius);
    const maxIn = Math.max(minIn, Math.min(inputLength - grainSize, nominalIn + searchRadius));
    let best = Math.max(0, Math.min(inputLength - grainSize, nominalIn));
    let bestScore = -Infinity;
    const compareOut = Math.max(0, outPos);
    for (let cand = minIn; cand <= maxIn; cand += searchStep) {
      const score = wsolaCorrelation(inChannels, outChannels, cand, compareOut, matchLength);
      if (score > bestScore) {
        bestScore = score;
        best = cand;
      }
    }
    return best;
  }

  function wsolaCorrelation(inChannels, outChannels, inPos, outPos, length) {
    let xy = 0, xx = 0, yy = 0;
    const channels = Math.min(2, inChannels.length, outChannels.length);
    for (let i = 0; i < length; i += 2) {
      let a = 0, b = 0;
      for (let c = 0; c < channels; c++) {
        a += inChannels[c][inPos + i] || 0;
        b += outChannels[c][outPos + i] || 0;
      }
      a /= channels;
      b /= channels;
      xy += a * b;
      xx += a * a;
      yy += b * b;
    }
    if (xx <= 1e-12 || yy <= 1e-12) return 0;
    return xy / Math.sqrt(xx * yy);
  }

  function defaultAutomation(type) {
    if (type === "lead") return [{ t: 0, v: 0.3 }, { t: 0.25, v: 1 }, { t: 0.6, v: 1 }, { t: 1, v: 0.5 }];
    if (type === "keys") return [{ t: 0, v: 0.85 }, { t: 0.5, v: 1 }, { t: 1, v: 0.7 }];
    return [{ t: 0, v: 1 }, { t: 1, v: 1 }];
  }

  // Vocal channel-strip FX state (per-track insert chain). Only surfaced/applied on
  // audioIn/bounce tracks (kind gating in the UI), but the model lives on every track
  // so save/restore is uniform. See 보컬-채널-스트립-설계.md §3. Stage B wires EQ + Comp;
  // hpf/gate/deEss fields exist now so later stages add engine code without a model change.
  function defaultVocalFx() {
    return {
      enabled: false,                                            // whole-strip bypass (A/B)
      hpf:   { on: false, freq: 90, slope: 24 },                 // slope 12|24 dB/oct (Stage D)
      gate:  { on: false, threshold: -42, ratio: 4, attack: 2, release: 120 }, // (Stage D)
      eq:    { on: false, geq: [0, 0, 0, 0, 0, 0, 0, 0, 0] },    // 9 bands, dB, aligned to EQ_FREQS
      comp:  { on: false, threshold: -18, ratio: 3, attack: 8, release: 120, makeup: 0 },
      deEss: { on: false, freq: 6800, threshold: -24, amount: 0.5 }, // (Stage E)
    };
  }

  // Deep-fill a (possibly partial or legacy-missing) vocalFx object over the defaults so
  // hydrate is safe for old projects and forward-compatible with partial saves.
  function normalizeVocalFx(v) {
    const d = defaultVocalFx();
    if (!v || typeof v !== "object") return d;
    const geq = (v.eq && Array.isArray(v.eq.geq))
      ? d.eq.geq.map((_, i) => (Number.isFinite(+v.eq.geq[i]) ? +v.eq.geq[i] : 0))
      : d.eq.geq.slice();
    return {
      enabled: !!v.enabled,
      hpf:   { ...d.hpf, ...(v.hpf || {}), on: !!(v.hpf && v.hpf.on) },
      gate:  { ...d.gate, ...(v.gate || {}), on: !!(v.gate && v.gate.on) },
      eq:    { on: !!(v.eq && v.eq.on), geq },
      comp:  { ...d.comp, ...(v.comp || {}), on: !!(v.comp && v.comp.on) },
      deEss: { ...d.deEss, ...(v.deEss || {}), on: !!(v.deEss && v.deEss.on) },
    };
  }

  // Meyda 라이브러리가 로드되지 않으면 BPM·Key 감지가 모두 무력화된다(조용히 null/false 반환).
  // 패키징 누락(예: build.files에 meyda.min.js 미포함)이나 스크립트 404 시 즉시 인지할 수 있도록
  // 최초 1회 콘솔에 명확한 경고를 남긴다.
  let _meydaWarned = false;
  function warnMeydaMissing(feature) {
    if (_meydaWarned) return;
    _meydaWarned = true;
    console.error(
      `[FocusDAW] Meyda 라이브러리가 로드되지 않아 ${feature} 감지를 사용할 수 없습니다. ` +
      `studio.html이 참조하는 meyda.min.js가 패키지(asar)에 포함되었는지 확인하세요 ` +
      `(package.json build.files).`
    );
  }

  // BPM 측정 (표준 onset detection + tempo estimation 흐름):
  //   1) 곡 중앙의 연속 구간(최대 ~75초)에서 spectral-flux onset strength 곡선 생성
  //   2) 전체 구간 자기상관(ACF)으로 periodicity 추정 + tempo prior 가중
  //   3) 다중 후보 중 옥타브(½×·2×) 해소 후 best tempo 선택, 포물선 보간으로 정밀화
  // 구간 분할/RMS 없이 단일 global 추정값을 반환한다.
  const BPM_MIN = 40;
  const BPM_MAX = 240;
  const BPM_PRIOR_CENTER = 120; // tempo prior 중심(BPM)
  const BPM_PRIOR_SIGMA = 0.9;  // log2 영역 표준편차(약 ±1 옥타브)

  // tempo prior: 로그정규 분포. 중심에서 멀수록(특히 옥타브 단위) 가중 감소.
  function tempoPrior(bpm) {
    const z = Math.log2(bpm / BPM_PRIOR_CENTER) / BPM_PRIOR_SIGMA;
    return Math.exp(-0.5 * z * z);
  }

  // 대표 구간에 대한 onset strength 곡선을 만들고 best tempo를 추정한다.
  // centerSample을 주면 그 지점을 중심으로, 없으면 곡 중앙을 분석한다.
  function estimateBpm(buffer, centerSample) {
    if (typeof Meyda === "undefined") { warnMeydaMissing("BPM"); return null; }
    const sr = buffer.sampleRate || 44100;
    const len = buffer.length || 0;
    if (!len) return null;

    // 1) 분석 구간: 지정 지점(기본 곡 중앙) 중심의 연속된 최대 75초 (periodicity 증거 보존)
    const spanLen = Math.min(len, Math.floor(sr * 75));
    const center = (centerSample == null) ? Math.floor(len / 2) : Math.floor(centerSample);
    let rangeStart = Math.max(0, center - Math.floor(spanLen / 2));
    let rangeEnd = Math.min(len, rangeStart + spanLen);
    rangeStart = Math.max(0, rangeEnd - spanLen);
    if ((rangeEnd - rangeStart) / sr < 4) return null; // periodicity 추정에 부족

    // 2) Spectral Flux onset strength 곡선
    const onset = computeOnsetEnvelope(buffer, rangeStart, rangeEnd);
    if (!onset || onset.curve.length < 32) return null;

    // 3) ACF + tempo prior + 옥타브 해소
    const bpm = estimateTempoFromOnset(onset.curve, onset.envelopeSR);
    if (!bpm) return null;
    return Math.max(BPM_MIN, Math.min(BPM_MAX, Math.round(bpm)));
  }

  // 한 버퍼의 곡 중앙 최대 120초 구간을 분석해 프레임별 정규화한 크로마를 누적 chroma에 더한다.
  // 여러 트랙을 하나의 chroma에 합산하면 곧 "전체 믹스의 화성 내용"을 분석하는 효과.
  function accumulateChroma(buffer, chroma) {
    if (typeof Meyda === "undefined") { warnMeydaMissing("Key"); return false; }
    if (!buffer) return false;
    const sr = buffer.sampleRate || 44100;
    const len = buffer.length || 0;
    if (!len) return false;

    // 분석 구간: 곡 중앙의 연속된 최대 120초 (구간이 길수록 으뜸음 통계가 안정적)
    const spanLen = Math.min(len, Math.floor(sr * 120));
    const center = Math.floor(len / 2);
    let rangeStart = Math.max(0, center - Math.floor(spanLen / 2));
    let rangeEnd = Math.min(len, rangeStart + spanLen);
    rangeStart = Math.max(0, rangeEnd - spanLen);
    // 0.5초 이상의 짧은 루프/샘플도 분석할 수 있도록 한도를 4초 -> 0.5초로 하향 조정
    if ((rangeEnd - rangeStart) / sr < 0.5) return false;

    const frameSize = 4096;
    const hopSize = 2048;
    Meyda.bufferSize = frameSize;
    Meyda.sampleRate = sr;
    Meyda.windowingFunction = "hanning";
    // Meyda caches the chroma filter bank for whatever bufferSize it first built it
    // with and never rebuilds it on a bufferSize change. If BPM detection ran earlier
    // (amplitudeSpectrum @ bufferSize 2048), the first chroma extract here would build
    // a stale 2048-sized bank → dimension mismatch → NaN/flat chroma → key always "C".
    // Clearing it forces a rebuild for the current frameSize/sampleRate.
    Meyda.chromaFilterBank = undefined;

    const channelData = buffer.getChannelData(0);
    let frames = 0;
    for (let i = rangeStart; i <= rangeEnd - frameSize; i += hopSize) {
      const frame = channelData.slice(i, i + frameSize);
      const c = Meyda.extract("chroma", frame);
      if (!c) continue;
      let sum = 0, max = 0;
      for (let k = 0; k < 12; k++) { sum += c[k]; if (c[k] > max) max = c[k]; }
      if (sum < 1e-6) continue; // 거의 무음인 프레임은 건너뛴다
      // 음정 게이팅: 크로마가 거의 평평한(비음정·타악·노이즈) 프레임은 키 정보가 없고
      // 노이즈 바닥만 더하므로 버린다. (최댓값 < 평균*1.6 이면 평평한 것으로 간주)
      if (max * 12 < sum * 1.6) continue;
      // 프레임별 정규화: 카덴차의 V 화음 같은 짧고 큰 화음이 평균을 지배해
      // 으뜸음(I) 대신 딸림음(V)이 뽑히는 perfect-fifth 오류를 줄인다.
      for (let k = 0; k < 12; k++) chroma[k] += c[k] / sum;
      frames++;
    }
    return frames > 0;
  }

  // 단일 버퍼의 키 추정. 예: "C", "G#m".
  function estimateKey(buffer) {
    const chroma = new Float64Array(12);
    if (!accumulateChroma(buffer, chroma)) return null;
    return keyFromChroma(chroma);
  }

  // --- Key transposition helpers (mirror app.jsx so the engine can recompute the
  // applied key from detectedKey + keyShift without depending on the UI layer). ---
  const KEY_PC_MAJOR = ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"];
  const KEY_PC_MINOR = ["Cm", "C#m", "Dm", "Ebm", "Em", "Fm", "F#m", "Gm", "G#m", "Am", "Bbm", "Bm"];
  function pitchClassOf(k) {
    if (!k) return -1;
    let name = k.endsWith("m") ? k.slice(0, -1) : k;
    switch (name) {
      case "C": return 0;
      case "C#": case "Db": return 1;
      case "D": return 2;
      case "D#": case "Eb": return 3;
      case "E": return 4;
      case "F": return 5;
      case "F#": case "Gb": return 6;
      case "G": return 7;
      case "G#": case "Ab": return 8;
      case "A": return 9;
      case "A#": case "Bb": return 10;
      case "B": return 11;
      default: return -1;
    }
  }
  // Transpose a key string by N semitones, preserving major/minor mode.
  function shiftKeyString(key, semitones) {
    const pc = pitchClassOf(key);
    if (pc === -1) return key || null;
    const arr = key.endsWith("m") ? KEY_PC_MINOR : KEY_PC_MAJOR;
    return arr[((pc + semitones) % 12 + 12) % 12];
  }
  // Smallest signed semitone distance (origKey -> targetKey), folded to -6..+6.
  function semitoneDiff(origKey, targetKey) {
    const o = pitchClassOf(origKey);
    const t = pitchClassOf(targetKey);
    if (o === -1 || t === -1) return 0;
    let diff = t - o;
    while (diff > 6) diff -= 12;
    while (diff < -6) diff += 12;
    return diff;
  }

  // 신뢰도 가중 결합: 각 트랙의 크로마를 따로 구해 "그 트랙이 어떤 키와 얼마나
  // 강하게 맞는지(피어슨 최대 상관)"를 신뢰도로 삼고, 그 가중치로 정규화 크로마를
  // 합산한 뒤 한 번에 키를 추정한다. 음정이 또렷한 트랙(베이스·피아노)은 큰 비중,
  // 드럼·노이즈처럼 평평한 트랙은 작은 비중을 갖는다.
  function estimateKeyFromBuffers(buffers, labels = []) {
    console.log("[KeyDetection] Starting key estimation on", buffers.length, "included buffers");
    const combined = new Float64Array(12);
    let totalWeight = 0;
    let validBuffers = [];

    for (let i = 0; i < buffers.length; i++) {
      const b = buffers[i];
      const c = new Float64Array(12);
      const label = labels[i] || `Buffer ${i}`;
      if (!accumulateChroma(b, c)) {
        console.log(`[KeyDetection] Buffer ${i} (${label}): accumulateChroma returned false (too short or silent)`);
        continue;
      }
      let sum = 0;
      for (let k = 0; k < 12; k++) sum += c[k];
      if (sum <= 0) {
        console.log(`[KeyDetection] Buffer ${i} (${label}): sum of chroma is 0`);
        continue;
      }
      
      validBuffers.push({ index: i, buffer: b, chroma: c, sum });
      const conf = Math.max(0, bestKeyCorrelation(c));
      const w = conf * conf; // 제곱으로 비음정 트랙을 더 강하게 억제
      console.log(`[KeyDetection] Buffer ${i} (${label}): max template correlation = ${conf.toFixed(4)}, weight = ${w.toFixed(4)}`);
      
      if (w <= 0) continue;
      for (let k = 0; k < 12; k++) combined[k] += (c[k] / sum) * w; // 정규화 후 가중 합
      totalWeight += w;
    }

    if (totalWeight <= 0) {
      if (validBuffers.length === 0) {
        console.warn("[KeyDetection] Key estimation failed: no valid buffers to analyze.");
        return null;
      }
      
      // Fallback: Weighted summation failed because all correlations were <= 0 (e.g. noisy/percussive tracks only,
      // or low-correlation melodic tracks). Use unweighted sum of normalized chromas so we still produce a best guess.
      console.log(`[KeyDetection] Weighted sum totalWeight is 0. Falling back to unweighted sum of ${validBuffers.length} valid buffers.`);
      const fallbackCombined = new Float64Array(12);
      for (const item of validBuffers) {
        for (let k = 0; k < 12; k++) {
          fallbackCombined[k] += item.chroma[k] / item.sum;
        }
      }
      const finalKey = keyFromChroma(fallbackCombined);
      console.log("[KeyDetection] Fallback detected key:", finalKey);
      return finalKey;
    }

    const finalKey = keyFromChroma(combined);
    console.log(`[KeyDetection] Successful key estimation: ${finalKey} (totalWeight = ${totalWeight.toFixed(4)})`);
    return finalKey;
  }

  // Albrecht & Shanahan(2013) 키 프로파일. 원래의 Krumhansl-Schmugler 대신 쓰는 이유는
  // 특성음(4도·이끔음)의 가중 차이가 훨씬 커서 으뜸/딸림(완전5도) 혼동을 크게 줄이기 때문.
  const KEY_PROFILE_MAJOR = [0.238, 0.006, 0.111, 0.006, 0.137, 0.094, 0.016, 0.214, 0.009, 0.080, 0.008, 0.081];
  const KEY_PROFILE_MINOR = [0.220, 0.006, 0.104, 0.123, 0.019, 0.103, 0.012, 0.214, 0.062, 0.022, 0.061, 0.052];
  // 관용적 조표 표기(샤프/플랫): 참조 사이트와 동일하게 읽히도록 장·단조별로 다르게 둔다.
  const KEY_MAJOR_NAMES = ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"];
  const KEY_MINOR_NAMES = ["Cm", "C#m", "Dm", "Ebm", "Em", "Fm", "F#m", "Gm", "G#m", "Am", "Bbm", "Bm"];

  // chroma를 shift만큼 회전해 후보 으뜸음을 인덱스 0에 정렬한 뒤 프로파일과 피어슨 상관 계산.
  function chromaCorr(chroma, profile, shift) {
    let sx = 0, sy = 0, sxy = 0, sx2 = 0, sy2 = 0;
    for (let i = 0; i < 12; i++) {
      const x = chroma[(i + shift) % 12];
      const y = profile[i];
      sx += x; sy += y; sxy += x * y; sx2 += x * x; sy2 += y * y;
    }
    const num = 12 * sxy - sx * sy;
    const den = Math.sqrt((12 * sx2 - sx * sx) * (12 * sy2 - sy * sy));
    return den === 0 ? -Infinity : num / den;
  }

  // 이 크로마가 24개 조성 중 가장 잘 맞는 정도(최대 상관) = 트랙 신뢰도.
  function bestKeyCorrelation(chroma) {
    let total = 0;
    for (let k = 0; k < 12; k++) total += chroma[k];
    if (total <= 0) return 0;
    let best = -Infinity;
    for (let s = 0; s < 12; s++) {
      const a = chromaCorr(chroma, KEY_PROFILE_MAJOR, s); if (a > best) best = a;
      const b = chromaCorr(chroma, KEY_PROFILE_MINOR, s); if (b > best) best = b;
    }
    return best;
  }

  // 결합 크로마를 12개 장조/12개 단조 후보와 피어슨 상관 비교해 최적 조성을 고른다.
  function keyFromChroma(chroma) {
    const major = KEY_PROFILE_MAJOR, minor = KEY_PROFILE_MINOR;
    const majorNames = KEY_MAJOR_NAMES, minorNames = KEY_MINOR_NAMES;
    let total = 0;
    for (let k = 0; k < 12; k++) total += chroma[k];
    if (total <= 0) return null;

    const corr = (profile, shift) => chromaCorr(chroma, profile, shift);

    const majScore = new Array(12), minScore = new Array(12);
    let best = { score: -Infinity, mode: "maj", tonic: 0 };
    for (let s = 0; s < 12; s++) {
      majScore[s] = corr(major, s);
      minScore[s] = corr(minor, s);
      if (majScore[s] > best.score) best = { score: majScore[s], mode: "maj", tonic: s };
      if (minScore[s] > best.score) best = { score: minScore[s], mode: "min", tonic: s };
    }

    // 딸림음 혼동 보정(장조): 검출기는 6/7음을 공유하는 딸림조(으뜸음 +완전5도)를
    // 으뜸조 대신 고르기 쉽다. 어떤 장조 X와 그 버금딸림조 Y=X+5는 정확히 한 음만 다른데
    // — X는 이끔음(X+11)을, Y는 X+10을 가진다. 이 두 크로마 빈을 직접 비교해 가린다.
    // (X가 맞으면 이끔음 X+11이 더 크고, 진짜가 Y면 X+10이 더 커서 안전하게 자기교정)
    if (best.mode === "maj") {
      const X = best.tonic;
      const Y = (X + 5) % 12; // 버금딸림조 으뜸음 (= X - 7)
      if (majScore[Y] > majScore[X] - 0.2) {
        const leadX = chroma[(X + 11) % 12]; // X의 이끔음
        const altY = chroma[(X + 10) % 12];  // Y를 가리키는 특성음
        if (altY > leadX) best = { score: majScore[Y], mode: "maj", tonic: Y };
      }
    } else if (best.mode === "min") {
      // 단조도 동일한 딸림음 혼동이 생긴다(예: Gm을 Dm으로). 자연단조 X와 그
      // 버금딸림조 Y=X+5는 한 음만 다르다 — X는 자연2도(X+2), Y는 X+1(b2).
      const X = best.tonic;
      const Y = (X + 5) % 12;
      if (minScore[Y] > minScore[X] - 0.2) {
        const degX = chroma[(X + 2) % 12]; // X단조의 자연2도 (X를 가리킴)
        const altY = chroma[(X + 1) % 12]; // Y단조를 가리키는 특성음
        if (altY > degX) best = { score: minScore[Y], mode: "min", tonic: Y };
      }
    }

    return best.mode === "maj" ? majorNames[best.tonic] : minorNames[best.tonic];
  }

  // STFT spectral flux → 로그 압축·국소 평균 차감으로 정규화한 onset strength 곡선.
  function computeOnsetEnvelope(buffer, rangeStart, rangeEnd) {
    const sr = buffer.sampleRate || 44100;
    const frameSize = 2048;
    const hopSize = 512;
    Meyda.bufferSize = frameSize;
    Meyda.windowingFunction = "hanning";

    const channelData = buffer.getChannelData(0);
    const fluxes = [];
    let prevSpectrum = null;
    for (let i = rangeStart; i <= rangeEnd - frameSize; i += hopSize) {
      const frame = channelData.slice(i, i + frameSize);
      let spectrum = Meyda.extract("amplitudeSpectrum", frame);
      if (!spectrum) spectrum = new Float32Array(frameSize / 2);
      // 로그 압축: 큰 저역 에너지가 flux를 지배하는 것을 완화 (librosa 방식)
      let flux = 0;
      const cur = new Float32Array(spectrum.length);
      for (let k = 0; k < spectrum.length; k++) {
        cur[k] = Math.log1p(spectrum[k]);
        if (prevSpectrum) {
          const diff = cur[k] - prevSpectrum[k];
          if (diff > 0) flux += diff; // half-wave rectify
        }
      }
      if (prevSpectrum) fluxes.push(flux);
      prevSpectrum = cur;
    }
    if (fluxes.length < 32) return null;

    // 국소 평균 차감(adaptive threshold)으로 DC·느린 에너지 드리프트 제거
    const envelopeSR = sr / hopSize;
    const win = Math.max(4, Math.round(envelopeSR * 0.5)); // ~0.5초 이동 평균
    const curve = new Float32Array(fluxes.length);
    let acc = 0;
    for (let i = 0; i < fluxes.length; i++) {
      acc += fluxes[i];
      if (i >= win) acc -= fluxes[i - win];
      const localMean = acc / Math.min(i + 1, win);
      curve[i] = Math.max(0, fluxes[i] - localMean);
    }
    return { curve, envelopeSR };
  }

  // onset 곡선의 자기상관 + tempo prior로 best tempo(BPM)를 산출한다.
  function estimateTempoFromOnset(curve, envelopeSR) {
    const n = curve.length;
    const lagMin = Math.max(1, Math.floor((60 * envelopeSR) / BPM_MAX));
    const lagMax = Math.min(n - 2, Math.ceil((60 * envelopeSR) / BPM_MIN));
    if (lagMax <= lagMin) return null;

    // biased 자기상관: r[lag] = (1/n)·Σ curve[i]·curve[i+lag].
    // 분모를 n으로 고정하면 큰 lag(낮은 BPM)에서 항 수가 줄어 자연히 감쇠 → 저-BPM 과대평가 방지.
    const r = new Float32Array(lagMax + 2);
    for (let lag = lagMin; lag <= lagMax; lag++) {
      let sum = 0;
      for (let i = 0; i < n - lag; i++) sum += curve[i] * curve[i + lag];
      r[lag] = sum / n;
    }

    const lagToBpm = (lag) => (60 * envelopeSR) / lag;

    // 후보: 자기상관의 국소 최대(peak)
    const candidates = [];
    for (let lag = lagMin + 1; lag < lagMax; lag++) {
      if (r[lag] > r[lag - 1] && r[lag] >= r[lag + 1] && r[lag] > 0) candidates.push(lag);
    }
    if (!candidates.length) return null;

    // 옥타브 해소: harmonic comb score × tempo prior로 fundamental 선택.
    // comb(L)=Σ_{m=1..4} r[m·L] 는 기본 템포 L이 자기 배음(2L·3L…) 피크의 지지를 흡수하므로,
    // half-tempo(2L) 후보보다 항상 강해져 "더 빠른 기본 템포"를 선택하게 된다.
    let bestLag = 0;
    let bestScore = -Infinity;
    for (const L of candidates) {
      let comb = 0;
      for (let m = 1; m <= 4; m++) {
        const ml = Math.round(m * L);
        if (ml > lagMax) break;
        comb += r[ml];
      }
      const score = comb * tempoPrior(lagToBpm(L));
      if (score > bestScore) {
        bestScore = score;
        bestLag = L;
      }
    }
    if (!bestLag) return null;

    // 옥타브 하향 보정: harmonic comb은 배음을 흡수해 빠른 템포를 선호하므로,
    // 결과가 빠른데(>160bpm) 그 절반 템포(2×lag) 부근의 실제 자기상관 피크가
    // 충분히(>1.15배) 더 강하면 빠른 값은 잘게 쪼갠 박(subdivision)이고 절반이
    // 진짜 기본 박이다. → 절반으로 내린다. (예: 185bpm r=22.7 vs 93bpm r=34.1)
    if (lagToBpm(bestLag) > 160) {
      const lo = Math.max(lagMin, bestLag * 2 - 2);
      const hi = Math.min(lagMax, bestLag * 2 + 2);
      let halfLag = -1, halfR = -Infinity;
      for (let l = lo; l <= hi; l++) { if (r[l] > halfR) { halfR = r[l]; halfLag = l; } }
      if (halfLag > 0 && halfR > r[bestLag] * 1.15) bestLag = halfLag;
    }

    // 포물선 보간으로 lag 정밀화
    const refinedLag = parabolicPeakLag(r, bestLag, lagMin, lagMax);
    return lagToBpm(refinedLag);
  }

  // y[L-1], y[L], y[L+1]을 이용한 포물선 정점 보간으로 소수점 lag를 추정한다.
  function parabolicPeakLag(y, L, lagMin, lagMax) {
    if (L <= lagMin || L >= lagMax) return L;
    const a = y[L - 1], b = y[L], c = y[L + 1];
    const denom = a - 2 * b + c;
    if (denom === 0) return L;
    const delta = (0.5 * (a - c)) / denom;
    if (delta < -1 || delta > 1) return L;
    return L + delta;
  }
  function automationCurve(bps, n) {
    const pts = [...bps].sort((a, b) => a.t - b.t);
    const c = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      // find segment
      let a = pts[0], b = pts[pts.length - 1];
      for (let k = 0; k < pts.length - 1; k++) {
        if (t >= pts[k].t && t <= pts[k + 1].t) { a = pts[k]; b = pts[k + 1]; break; }
      }
      const span = (b.t - a.t) || 1;
      const f = Math.min(1, Math.max(0, (t - a.t) / span));
      c[i] = Math.max(0.0001, a.v + (b.v - a.v) * f);
    }
    return c;
  }

  // Smooth volume envelope: piecewise cubic Hermite with monotone (Fritsch–Carlson)
  // tangents. Each segment is a cubic; passes through every control point and never
  // overshoots the neighbouring values, so gain stays within [0,1].
  function monotoneCubicCurve(bps, n) {
    const pts = [...bps].sort((a, b) => a.t - b.t);
    const c = new Float32Array(n);
    const m = pts.length;
    if (m === 0) { c.fill(1); return c; }
    if (m === 1) { c.fill(Math.max(0.0001, Math.min(1, pts[0].v))); return c; }
    const dx = new Array(m - 1), slope = new Array(m - 1);
    for (let i = 0; i < m - 1; i++) {
      dx[i] = (pts[i + 1].t - pts[i].t) || 1e-6;
      slope[i] = (pts[i + 1].v - pts[i].v) / dx[i];
    }
    const tan = new Array(m);
    tan[0] = slope[0];
    tan[m - 1] = slope[m - 2];
    for (let i = 1; i < m - 1; i++) {
      tan[i] = (slope[i - 1] * slope[i] <= 0) ? 0 : (slope[i - 1] + slope[i]) / 2;
    }
    for (let i = 0; i < m - 1; i++) {
      if (slope[i] === 0) { tan[i] = 0; tan[i + 1] = 0; continue; }
      const a = tan[i] / slope[i], b = tan[i + 1] / slope[i], s = a * a + b * b;
      if (s > 9) { const k = 3 / Math.sqrt(s); tan[i] = k * a * slope[i]; tan[i + 1] = k * b * slope[i]; }
    }
    let seg = 0;
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      while (seg < m - 2 && t > pts[seg + 1].t) seg++;
      const x0 = pts[seg].t, h = dx[seg];
      const u = Math.min(1, Math.max(0, (t - x0) / h)), u2 = u * u, u3 = u2 * u;
      const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
      const v = h00 * pts[seg].v + h10 * h * tan[seg] + h01 * pts[seg + 1].v + h11 * h * tan[seg + 1];
      c[i] = Math.max(0.0001, Math.min(1, v));
    }
    return c;
  }

  // dispatch: smooth curve when the track has curve-fitting enabled, else linear.
  // Memoized per track: recomputes only when automation array reference or autoCurve flag changes.
  function buildAutoCurve(track, n) {
    const auto = track.params.automation;
    const curved = !!track.params.autoCurve;
    let c = track._curveCache;
    if (!c || c.auto !== auto || c.curved !== curved) {
      c = { auto, curved };
      track._curveCache = c;
    }
    if (!c[n]) {
      c[n] = curved ? monotoneCubicCurve(auto, n) : automationCurve(auto, n);
    }
    return c[n];
  }

  // Point-evaluable automation sampler: returns f(t) -> gain in [0.0001, 1].
  // `curved` picks monotone cubic (Fritsch–Carlson) vs linear interpolation.
  // Tangents are precomputed once, so it is cheap to call per output sample —
  // used by _buildCompositeCurve (clip path) to honour the curve-fitting toggle.
  function makeAutoSampler(bps, curved) {
    const pts = [...bps].sort((a, b) => a.t - b.t);
    const m = pts.length;
    if (m === 0) return () => 1;
    if (m === 1) { const v = Math.max(0.0001, Math.min(1, pts[0].v)); return () => v; }
    let tan = null;
    if (curved) {
      const slope = new Array(m - 1);
      for (let i = 0; i < m - 1; i++) slope[i] = (pts[i + 1].v - pts[i].v) / ((pts[i + 1].t - pts[i].t) || 1e-6);
      tan = new Array(m);
      tan[0] = slope[0]; tan[m - 1] = slope[m - 2];
      for (let i = 1; i < m - 1; i++) tan[i] = (slope[i - 1] * slope[i] <= 0) ? 0 : (slope[i - 1] + slope[i]) / 2;
      for (let i = 0; i < m - 1; i++) {
        if (slope[i] === 0) { tan[i] = 0; tan[i + 1] = 0; continue; }
        const a = tan[i] / slope[i], b = tan[i + 1] / slope[i], s = a * a + b * b;
        if (s > 9) { const k = 3 / Math.sqrt(s); tan[i] = k * a * slope[i]; tan[i + 1] = k * b * slope[i]; }
      }
    }
    return (t) => {
      let seg = 0;
      while (seg < m - 2 && t > pts[seg + 1].t) seg++;
      const x0 = pts[seg].t, h = (pts[seg + 1].t - x0) || 1e-6;
      const u = Math.min(1, Math.max(0, (t - x0) / h));
      let v;
      if (curved) {
        const u2 = u * u, u3 = u2 * u;
        v = (2 * u3 - 3 * u2 + 1) * pts[seg].v + (u3 - 2 * u2 + u) * h * tan[seg]
          + (-2 * u3 + 3 * u2) * pts[seg + 1].v + (u3 - u2) * h * tan[seg + 1];
      } else {
        v = pts[seg].v + (pts[seg + 1].v - pts[seg].v) * u;
      }
      return Math.max(0.0001, Math.min(1, v));
    };
  }

  // return the tail of a sampled curve starting at fraction `frac` of its length,
  // with the first sample interpolated at exactly `frac` (≥2 samples for 0<frac<1).
  function sliceCurveFrom(curve, frac) {
    const n = curve.length;
    if (!(frac > 0)) return curve;
    if (frac >= 1) return curve.slice(n - 1);
    const fi = frac * (n - 1), i0 = Math.floor(fi), fr = fi - i0;
    const next = (curve[i0 + 1] !== undefined) ? curve[i0 + 1] : curve[i0];
    const out = new Float32Array(n - i0);
    out[0] = curve[i0] + (next - curve[i0]) * fr;
    for (let k = i0 + 1, j = 1; k < n; k++, j++) out[j] = curve[k];
    return out;
  }

  Engine.automationCurve = automationCurve;
  Engine.monotoneCubicCurve = monotoneCubicCurve;
  Engine.buildAutoCurve = buildAutoCurve;
  Engine.computePeaks = computePeaks;
  Engine.splitClip = Engine.splitClip.bind(Engine);
  Engine.joinClips = Engine.joinClips.bind(Engine);
  Engine.consolidateClips = Engine.consolidateClips.bind(Engine);
  Engine.canConsolidateClips = Engine.canConsolidateClips.bind(Engine);
  Engine.flattenComp = Engine.flattenComp.bind(Engine);
  Engine.canFlattenComp = Engine.canFlattenComp.bind(Engine);
  Engine.persistConsolidatedSources = Engine.persistConsolidatedSources.bind(Engine);
  Engine.setClipParam = Engine.setClipParam.bind(Engine);
  // Phase 5 clip editing (전략 B)
  Engine.moveClip = Engine.moveClip.bind(Engine);
  Engine.setClipGain = Engine.setClipGain.bind(Engine);
  Engine._resolveMovePosition = Engine._resolveMovePosition.bind(Engine);
  Engine.nudgeClip = Engine.nudgeClip.bind(Engine);
  // v1.22.0 multi-clip selection (rigid group move)
  Engine.moveClipsBy = Engine.moveClipsBy.bind(Engine);
  Engine.moveClipsByResolved = Engine.moveClipsByResolved.bind(Engine);
  Engine._clampGroupDelta = Engine._clampGroupDelta.bind(Engine);
  Engine._resolveGroupDelta = Engine._resolveGroupDelta.bind(Engine);
  Engine.deleteClips = Engine.deleteClips.bind(Engine);
  Engine.trimClipStart = Engine.trimClipStart.bind(Engine);
  Engine.trimClipEnd = Engine.trimClipEnd.bind(Engine);
  Engine.deleteClip = Engine.deleteClip.bind(Engine);
  Engine.deleteRange = Engine.deleteRange.bind(Engine);
  Engine.duplicateClip = Engine.duplicateClip.bind(Engine);
  Engine.copyClip = Engine.copyClip.bind(Engine);
  Engine.pasteClip = Engine.pasteClip.bind(Engine);
  Engine.copyClipToTrack = Engine.copyClipToTrack.bind(Engine);
  Engine.copyToTrackTargets = Engine.copyToTrackTargets.bind(Engine);
  window.DAW = Engine;
})();
