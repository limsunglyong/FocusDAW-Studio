/* ================= FocusDAW — track lanes, waveforms, automation ================= */
const HEADER_W = 274;
// Stable identity for the clip-selection prop — a fresh [] per render would churn TrackRow.
// Global on purpose: the renderers are transform-only (not bundled) and share one script
// scope, so app.jsx reads this same binding. Declare it in exactly ONE file — a duplicate
// top-level `const` in another renderer is a redeclaration SyntaxError that kills the app.
const EMPTY_CLIP_IDS = [];

// m:ss.mmm — millisecond precision for the clip start/end overlay, because the arrow-key
// nudge steps by 1 ms (ui-kit's fmtTime only resolves centiseconds, so a 1 ms nudge would
// look like nothing happened). Built from whole milliseconds so 999.6 ms can't print :60.
function fmtClipTime(s) {
  const total = Math.max(0, Math.round(s * 1000));
  const m = Math.floor(total / 60000);
  const sec = Math.floor((total % 60000) / 1000);
  return `${m}:${String(sec).padStart(2, "0")}.${String(total % 1000).padStart(3, "0")}`;
}
// Matches the track header's gain readout (className "mono", 9.5px, cream-2).
const CLIP_TIME_STYLE = { position: "absolute", fontSize: 9.5, color: "var(--cream-2)",
  pointerEvents: "none", whiteSpace: "nowrap", textShadow: "0 1px 3px rgba(0,0,0,.9)", zIndex: 2 };

// Select the coarsest peak level that still provides ≥1 bucket per pixel.
// Falls back to fine (highest resolution) when needed.
function choosePeaks(track, pxPerSec) {
  const bufDur = track.buffer ? track.buffer.duration : 0;
  if (!bufDur || !track.peaksCoarse) return track.peaks || [];
  const bucketsNeeded = pxPerSec * bufDur;
  if (bucketsNeeded <= 512) return track.peaksCoarse;
  if (bucketsNeeded <= 2048) return track.peaksMedium || track.peaks || [];
  return track.peaks || [];
}

// v2.13.4 — POWER 보기용 버킷별 평균 제곱(mean square). 피크 배열과 **같은 버킷 경계**
//   (computePeaks: block = floor(len / nb))로 버퍼에서 한 번 계산해 피크 배열을 키로 캐시한다.
//   피크 배열은 오디오가 바뀔 때마다 새 객체로 교체되므로 키가 곧 무효화 신호다. 같은 배열을
//   제자리에서 고치는 경로에 대비해 buffer·audioRev 도 확인한다. 좌우 채널 평균(피크는 ch0 만).
const _powerCache = new WeakMap();
function powerFor(track, peaks) {
  const buf = track && track.buffer;
  const nb = peaks ? Math.floor(peaks.length / 2) : 0;
  if (!buf || !nb || typeof peaks !== "object") return null;
  const hit = _powerCache.get(peaks);
  if (hit && hit.buffer === buf && hit.rev === track.audioRev) return hit.ms;
  const len = buf.length, block = Math.floor(len / nb);
  const chs = [];
  for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) chs.push(buf.getChannelData(c));
  const ms = new Float32Array(nb);
  if (block > 0 && chs.length) {
    for (let b = 0; b < nb; b++) {
      const s = b * block, e = Math.min(s + block, len);
      let sum = 0;
      for (const ch of chs) for (let i = s; i < e; i++) sum += ch[i] * ch[i];
      ms[b] = e > s ? sum / ((e - s) * chs.length) : 0;
    }
  }
  _powerCache.set(peaks, { buffer: buf, rev: track.audioRev, ms });
  return ms;
}

/* ---------- waveform canvas ---------- */
// waveView: "peak"(기본 — 샘플 피크, 클리핑·헤드룸) | "power"(RMS×√2 — 음량감·다이내믹스).
//   POWER 의 √2: 풀스케일 사인파가 PEAK 와 같은 높이로 차게 하는 사인 등가 RMS. 정규화는 하지 않는다 —
//   트랙끼리·볼륨 노브와의 크기 관계를 PEAK 와 똑같이 지킨다(MyEdit 류의 "자기 최대에 맞춰 늘리기"와 다름).
function Waveform({ track, clips, pxPerSec, ampZoom, height, volume = 1, normalizeToPeak = false, waveView = "peak" }) {
  const ref = useRef(null);
  const isVisibleRef = useRef(true);   // shared between observer and draw effects
  const scheduleRef  = useRef(null);   // latest schedule fn, for observer to trigger redraw
  const laneW = Math.max(1, DAW.duration * pxPerSec);

  // IntersectionObserver — created once on mount, never recreated on zoom/data changes.
  useEffect(() => {
    const cv = ref.current; if (!cv) return;
    const obsEl = cv.parentElement || cv;
    const obs = new IntersectionObserver(
      ([entry]) => {
        isVisibleRef.current = entry.isIntersecting;
        if (entry.isIntersecting && scheduleRef.current) scheduleRef.current();
      },
      { rootMargin: "200px 0px", threshold: 0 }
    );
    obs.observe(obsEl);
    return () => obs.disconnect();
  }, []); // mount / unmount only

  // Drawing effect — re-runs whenever zoom, data, or size changes.
  useEffect(() => {
    const cv = ref.current; if (!cv) return;
    const scrollHost = cv.closest("[data-arrange-scroll]");
    const dpr = window.devicePixelRatio || 1;
    const peaks = choosePeaks(track, pxPerSec);
    const nb = peaks.length / 2;
    const bufDur = track.buffer ? track.buffer.duration : 0;
    const clipArr = clips || [{ start: 0, end: bufDur, offset: 0, params: null }];
    const powMs = waveView === "power" && !normalizeToPeak ? powerFor(track, peaks) : null;
    let raf = null;

    const draw = () => {
      if (!isVisibleRef.current) return;
      const hostW = scrollHost ? scrollHost.clientWidth : window.innerWidth;
      const scrollLeft = scrollHost ? scrollHost.scrollLeft : 0;
      const overscan = 600;
      const drawStart = Math.max(0, scrollLeft - overscan);
      const drawW = Math.max(1, Math.min(laneW - drawStart, hostW + overscan * 2));
      const bitmapW = Math.max(1, Math.ceil(drawW * dpr));
      const bitmapH = Math.max(1, Math.ceil(height * dpr));
      if (cv.width !== bitmapW) cv.width = bitmapW;
      if (cv.height !== bitmapH) cv.height = bitmapH;
      cv.style.left = drawStart + "px";
      cv.style.width = drawW + "px";
      cv.style.height = height + "px";

      const c2d = cv.getContext("2d");
      c2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      // Clip boundaries were a hardcoded cream — invisible on the two LIGHT themes, where a
      // pale line sits on a pale background (사용자 보고 2026-08-31: Classical Ivory / Sage
      // Mist). A canvas cannot use var(), so the token is resolved here, ONCE per draw rather
      // than per clip: this runs on every scroll frame. This is the same class of defect
      // v1.44.21 swept out of the CSS; it survived because the colour lives in a JS string.
      const clipEdge = (getComputedStyle(document.documentElement)
        .getPropertyValue("--clip-edge") || "").trim() || "rgba(232,212,170,.30)";
      c2d.clearRect(0, 0, drawW, height);
      const drawLiveRecording = () => {
        const livePeaks = track.recording && Array.isArray(track._recordingPeaks) ? track._recordingPeaks : null;
        if (!livePeaks || livePeaks.length < 3) return;
        const sr = track._recordingSampleRate || 44100;
        const recordingStart = track._recordingStart || 0;
        const pointCount = Math.floor(livePeaks.length / 3);
        const lastSample = livePeaks[(pointCount - 1) * 3] || 1;
        const totalSeconds = lastSample / sr;
        // Loop-Take (Stage 3b): the recording runs continuously across Repeat iterations, so
        // wrap each point's timeline position back into [loopStart, loopEnd] — the passes
        // stack inside the region instead of trailing off to the right past the loop end.
        const rLoop = track._recordLoop && track._recordLoop.end > track._recordLoop.start ? track._recordLoop : null;
        if (rLoop) {
          const len = rLoop.end - rLoop.start;
          const wrapT = (t) => rLoop.start + (((t - rLoop.start) % len) + len) % len;
          const mid = height / 2;
          const stride = Math.max(1, Math.floor(pointCount / Math.max(1, drawW * 1.5)));
          // Each completed pass becomes a Take (A, B, C…). All passes wrap into the SAME region,
          // so the pass being recorded now (left of the head) is drawn ON TOP of the earlier ones.
          // In the track colour alone that overlap reads as "the old take is still bright" — so the
          // finished passes are faded (v1.36.6) AND the live pass is drawn in the recording red
          // (v1.36.7), matching the red head: red = recording now, faint = previous takes.
          const REC_COLOR = "#df5b52";
          const curPass = Math.floor((totalSeconds + 1e-6) / len);
          const drawPass = (wantCurrent, alpha, color) => {
            c2d.strokeStyle = color; c2d.lineWidth = 1; c2d.globalAlpha = alpha;
            c2d.beginPath();
            for (let i = 0; i < pointCount; i += stride) {
              const isCurrent = Math.floor((livePeaks[i * 3] / sr) / len) >= curPass;
              if (isCurrent !== wantCurrent) continue;
              const windowEnd = Math.min(pointCount, i + stride);
              let min = 0, max = 0;
              for (let j = i; j < windowEnd; j++) {
                const pMin = livePeaks[j * 3 + 1] || 0, pMax = livePeaks[j * 3 + 2] || 0;
                if (pMin < min) min = pMin; if (pMax > max) max = pMax;
              }
              const x = wrapT(recordingStart + (livePeaks[i * 3] / sr)) * pxPerSec - drawStart;
              if (x < 0 || x > drawW) continue;
              c2d.moveTo(x, mid - max * mid * .92 * ampZoom);
              c2d.lineTo(x, mid - min * mid * .92 * ampZoom);
            }
            c2d.stroke();
          };
          if (curPass > 0) drawPass(false, .2, track.color); // previous passes (Take A…), faded track colour
          drawPass(true, .95, REC_COLOR);                    // the pass being recorded now, recording red
          c2d.globalAlpha = 1;
          const headX = wrapT(recordingStart + totalSeconds) * pxPerSec - drawStart;
          c2d.fillStyle = "#df5b52"; c2d.fillRect(headX, 0, 1.5, height);
          return;
        }
        const visibleStartSeconds = Math.max(0, drawStart / pxPerSec - recordingStart);
        const visibleEndSeconds = Math.min(totalSeconds, (drawStart + drawW) / pxPerSec - recordingStart);
        const firstPoint = Math.max(0, Math.floor((visibleStartSeconds / Math.max(totalSeconds, .001)) * pointCount) - 2);
        const lastPoint = Math.min(pointCount, Math.ceil((visibleEndSeconds / Math.max(totalSeconds, .001)) * pointCount) + 2);
        const stride = Math.max(1, Math.floor((lastPoint - firstPoint) / Math.max(1, drawW * 1.5)));
        const mid = height / 2;
        c2d.strokeStyle = track.color;
        c2d.lineWidth = 1;
        c2d.globalAlpha = .9;
        c2d.beginPath();
        for (let i = firstPoint; i < lastPoint; i += stride) {
          // Aggregate min/max across the whole stride window. Skipping the
          // in-between points made recorded transients (claps) shrink each time
          // the growing take pushed stride past the next integer.
          const windowEnd = Math.min(lastPoint, i + stride);
          let min = 0, max = 0;
          for (let j = i; j < windowEnd; j++) {
            const pMin = livePeaks[j * 3 + 1] || 0;
            const pMax = livePeaks[j * 3 + 2] || 0;
            if (pMin < min) min = pMin;
            if (pMax > max) max = pMax;
          }
          const sample = livePeaks[i * 3];
          const x = (recordingStart + sample / sr) * pxPerSec - drawStart;
          c2d.moveTo(x, mid - max * mid * .92 * ampZoom);
          c2d.lineTo(x, mid - min * mid * .92 * ampZoom);
        }
        c2d.stroke();
        c2d.globalAlpha = 1;
        const endX = (recordingStart + totalSeconds) * pxPerSec - drawStart;
        c2d.fillStyle = "#df5b52";
        c2d.fillRect(endX, 0, 1.5, height);
      };
      if (!nb || !bufDur) {
        drawLiveRecording();
        return;
      }

      const mid = height / 2;
      // Loop recording (Loop-Punch Comp / loop-Take): fade the EXISTING waveform (the previous
      // take + base) extra-faint so the live take wrapping into the region reads clearly on top —
      // fainter than a plain/punch recording's dim. Keyed on _recordLoop, which is set only for
      // the two loop modes (single punch / normal recording keep the regular recording dim).
      const loopRec = !!(track.recording && track._recordLoop && track._recordLoop.end > track._recordLoop.start);
      // v2.12.3 — 데이터 자체가 0 dBFS 를 넘는 트랙(Merge bounce = float WAV, 피크 2.3 실측)은
      //   그 피크가 레인에 들어오게 줄여 그린다. 안 그러면 1.0 넘는 부분이 캔버스 밖으로 나가
      //   가장자리에서 평평하게 잘린 것처럼 보인다(T-2.12.2-1 2차 — 파일은 멀쩡했다).
      //   기준은 **파일 피크(peakAmp)만** — volume 은 그대로 곱해 볼륨 노브의 크기 피드백을 지킨다.
      //   peakAmp ≤ 1 인 보통 트랙은 종전과 1 픽셀도 다르지 않다.
      const dataFit = Math.max(1, Number(track.peakAmp) || 0);
      let peakScale = volume * 0.92 * ampZoom / dataFit;
      if (normalizeToPeak) {
        let maxPeak = Number.isFinite(track.peakAmp) ? track.peakAmp : 0;
        if (maxPeak <= 0) {
          for (let i = 0; i < peaks.length; i++) maxPeak = Math.max(maxPeak, Math.abs(peaks[i] || 0));
        }
        peakScale = maxPeak > 0.000001 ? 0.94 / maxPeak : 0;
      }
      clipArr.forEach((clip) => {
        const clipStartX = clip.start * pxPerSec;
        const clipEndX = clip.end * pxPerSec;
        const clipW = clipEndX - clipStartX;
        if (clipW <= 0 || clipEndX < drawStart || clipStartX > drawStart + drawW) return;

        const x0 = Math.max(0, Math.floor(clipStartX - drawStart));
        // x1 MUST be an integer pixel column. drawW can be fractional (laneW =
        // duration×pxPerSec, or a fractional host width), and when it is the
        // smaller term here x1 becomes fractional. The bottom-envelope fill loop
        // below starts AT x1 and steps down by 1, so every colMin[x - x0] index
        // would be fractional → undefined → NaN → lineTo(x, NaN) is dropped and
        // the entire LOWER half of the waveform vanished at fit-to-view zooms
        // (~px/s 13). The top loop starts at the integer x0 so it was unaffected.
        const x1 = Math.min(Math.floor(drawW), Math.ceil(clipEndX - drawStart));

        // baseline
        c2d.strokeStyle = "rgba(255,255,255,.05)"; c2d.lineWidth = 1;
        c2d.beginPath(); c2d.moveTo(x0, mid); c2d.lineTo(x1, mid); c2d.stroke();

        // waveform body (volume-scaled)
        // During a new take, keep the previous recording as a quiet visual
        // reference and draw the live take on top after all stored clips.
        // Each pixel column aggregates min/max over EVERY peak bucket it covers.
        // Sampling a single bucket per pixel made short transients (claps) land
        // between the sampled buckets and appear/vanish as zoom moved the grid.
        const cols = x1 - x0 + 1;
        const colMin = new Float32Array(cols);
        const colMax = new Float32Array(cols);
        const colPow = powMs ? new Float32Array(cols) : null;
        const bucketAt = (timelinePx) => {
          const clipPx = timelinePx - clipStartX;
          // Baked tracks (전략 B) store audio TIMELINE-indexed, so sample peaks by
          // timeline position; raw tracks are source-indexed, sample by clip.offset.
          const bufPos = track._layoutBaked
            ? (clip.start + (clipPx / clipW) * (clip.end - clip.start))
            : (clip.offset + (clipPx / clipW) * (clip.end - clip.start));
          return (bufPos / bufDur) * nb;
        };
        for (let x = x0; x <= x1; x++) {
          let b0 = Math.floor(bucketAt(drawStart + x));
          let b1 = Math.ceil(bucketAt(drawStart + x + 1));
          b0 = Math.min(nb - 1, Math.max(0, b0));
          b1 = Math.min(nb, Math.max(b0 + 1, b1));
          let mn = 0, mx = 0;
          for (let b = b0; b < b1; b++) {
            const bMin = peaks[b * 2] || 0;
            const bMax = peaks[b * 2 + 1] || 0;
            if (bMin < mn) mn = bMin;
            if (bMax > mx) mx = bMax;
          }
          colMin[x - x0] = mn;
          colMax[x - x0] = mx;
          if (colPow) {
            // 열이 덮는 버킷들의 평균 제곱 → RMS (버킷 길이가 같으니 단순 평균이 정확하다)
            let s = 0;
            for (let b = b0; b < b1; b++) s += powMs[b];
            colPow[x - x0] = Math.sqrt(s / (b1 - b0)) * Math.SQRT2;
          }
        }

        // v2.13.4 — 채운 파형 + 옅은 테두리(Cubase·Pro Tools 식). 예전엔 속을 20% 로만 칠하고
        //   테두리를 85% 로 그어, 피크가 천장에 붙은 마스터링 곡에서 테두리가 수평선으로 도드라져
        //   "잘린 것처럼" 보였다(이세계아이돌 MP3 비교 2026-12-03). 녹음 중 흐리게 하는 단계는 그대로.
        c2d.fillStyle = track.color + (loopRec ? "10" : track.recording ? "24" : "a6");
        c2d.strokeStyle = track.color;
        c2d.lineWidth = 1;
        c2d.beginPath();
        if (colPow) {
          for (let x = x0; x <= x1; x++) c2d.lineTo(x, mid - colPow[x - x0] * mid * peakScale);
          for (let x = x1; x >= x0; x--) c2d.lineTo(x, mid + colPow[x - x0] * mid * peakScale);
        } else {
          for (let x = x0; x <= x1; x++) c2d.lineTo(x, mid - colMax[x - x0] * mid * peakScale);
          for (let x = x1; x >= x0; x--) c2d.lineTo(x, mid - colMin[x - x0] * mid * peakScale);
        }
        c2d.closePath(); c2d.fill();
        c2d.globalAlpha = loopRec ? .12 : track.recording ? .22 : .5; c2d.stroke(); c2d.globalAlpha = 1;

        // clipping indicator: peak × volume > 1.0 (ampZoom 무관, 신호 레벨만 판정)
        // v2.12.2 — 게이트를 volume 만으로 두면 안 된다. Merge bounce(float WAV)는 볼륨 1.0
        // 에서도 1.0 을 넘는다 — 그 구간이 0 dBFS 위라는 것을 보여 준다(소리는 잘리지 않았다).
        //   표시는 **0 dBFS 선을 넘은 부분만** 칠한다. 예전처럼 열 전체를 칠하면 9개 스템을 합친
        //   bounce 는 거의 통째로 빨개져 "망가졌다"로 읽힌다(v2.12.2 실측). 선 = ±1.0/volume 의 화면 위치.
        if (volume * Math.max(1, Number(track.peakAmp) || 0) > 1.0) {
          const fs = 1.0 / Math.max(1e-9, volume);           // 버퍼 단위의 0 dBFS
          const yFsTop = mid - fs * mid * peakScale, yFsBot = mid + fs * mid * peakScale;
          c2d.fillStyle = "rgba(220,70,60,.70)";
          c2d.beginPath();
          for (let x = x0; x <= x1; x++) {
            const maxPk = colMax[x - x0];
            const minPk = colMin[x - x0];
            if (maxPk > fs) {
              const yTop = Math.max(0, mid - maxPk * mid * peakScale);
              c2d.rect(x, yTop, 1, Math.max(1, yFsTop - yTop));
            }
            if (-minPk > fs) {
              const yBot = Math.min(height, mid - minPk * mid * peakScale);
              c2d.rect(x, yFsBot, 1, Math.max(1, yBot - yFsBot));
            }
          }
          c2d.fill();
          // 0 dBFS 기준선(점선) — 줄여 그린 트랙에서 "어디부터가 0 dBFS 위인가"를 보여 준다.
          if (yFsTop > 0.5 && yFsBot < height - 0.5) {
            c2d.save();
            c2d.strokeStyle = "rgba(220,70,60,.55)"; c2d.lineWidth = 1; c2d.setLineDash([3, 3]);
            c2d.beginPath();
            c2d.moveTo(x0, Math.round(yFsTop) + 0.5); c2d.lineTo(x1 + 1, Math.round(yFsTop) + 0.5);
            c2d.moveTo(x0, Math.round(yFsBot) + 0.5); c2d.lineTo(x1 + 1, Math.round(yFsBot) + 0.5);
            c2d.stroke(); c2d.restore();
          }
        }

        // clip boundary lines
        c2d.strokeStyle = clipEdge; c2d.lineWidth = 1.5;
        const leftEdge = clipStartX - drawStart;
        const rightEdge = clipEndX - drawStart;
        if (leftEdge >= 0 && leftEdge <= drawW) {
          c2d.beginPath(); c2d.moveTo(leftEdge, 0); c2d.lineTo(leftEdge, height); c2d.stroke();
        }
        if (rightEdge >= 0 && rightEdge <= drawW) {
          c2d.beginPath(); c2d.moveTo(rightEdge, 0); c2d.lineTo(rightEdge, height); c2d.stroke();
        }
      });
      drawLiveRecording();
    };

    const schedule = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(draw);
    };
    scheduleRef.current = schedule;
    draw();
    scrollHost && scrollHost.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      scheduleRef.current = null;
      if (raf) cancelAnimationFrame(raf);
      scrollHost && scrollHost.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [pxPerSec, ampZoom, height, laneW, track, clips, track.audioRev, track.recording,
      track._recordingPeaks && track._recordingPeaks.length, volume, normalizeToPeak, waveView]);
  return <canvas ref={ref} style={{ position: "absolute", top: 0, height, display: "block" }} />;
}

/* ---------- volume automation overlay (editable) ---------- */
function AutomationOverlay({ track, pxPerSec, height, onBeforeChange }) {
  const laneW = Math.max(1, DAW.duration * pxPerSec);
  const auto = track.params.automation;
  const drag = useRef(null);
  const toXY = (p) => [p.t * laneW, (1 - p.v) * height];
  const update = (arr) => DAW.setTrackParam(track.id, "automation", arr);

  const onPtDown = (i) => (e) => {
    e.stopPropagation(); e.preventDefault();
    onBeforeChange && onBeforeChange();
    drag.current = i;
    const move = (ev) => {
      const host = document.getElementById("auto-" + track.id);
      const r = host.getBoundingClientRect();
      let t = (ev.clientX - r.left) / laneW;
      let v = 1 - (ev.clientY - r.top) / height;
      v = Math.max(0, Math.min(1, v));
      const arr = auto.map((p) => ({ ...p }));
      if (i === 0) t = 0; else if (i === arr.length - 1) t = 1;
      else t = Math.max(arr[i - 1].t + 0.001, Math.min(arr[i + 1].t - 0.001, t));
      arr[i] = { t, v };
      update(arr);
    };
    const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); drag.current = null; };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
  };
  const onPtRemove = (i) => (e) => {
    e.preventDefault(); e.stopPropagation();
    if (i === 0 || i === auto.length - 1) return;
    onBeforeChange && onBeforeChange();
    update(auto.filter((_, k) => k !== i));
  };
  const onLineDown = (e) => {
    onBeforeChange && onBeforeChange();
    const host = document.getElementById("auto-" + track.id);
    const r = host.getBoundingClientRect();
    const t = (e.clientX - r.left) / laneW;
    const v = Math.max(0, Math.min(1, 1 - (e.clientY - r.top) / height));
    const arr = [...auto, { t, v }].sort((a, b) => a.t - b.t);
    update(arr);
  };
  const curveFit = track.params.autoCurve;
  const pathD = auto.map((p, i) => { const [x, y] = toXY(p); return (i ? "L" : "M") + x.toFixed(1) + " " + y.toFixed(1); }).join(" ");
  // applied curve — memoized so SVG path is only recomputed when points/curve flag/size change.
  const appliedD = React.useMemo(() => {
    if (curveFit && DAW.monotoneCubicCurve && auto.length >= 2) {
      const N = Math.max(64, Math.min(512, Math.round(laneW / 3)));
      const c = DAW.monotoneCubicCurve(auto, N);
      let d = "";
      for (let i = 0; i < N; i++) { const x = (i / (N - 1)) * laneW; const y = (1 - c[i]) * height; d += (i ? "L" : "M") + x.toFixed(1) + " " + y.toFixed(1); }
      return d;
    }
    return pathD;
  }, [auto, curveFit, laneW, height, pathD]);
  const areaD = appliedD + ` L${laneW} ${height} L0 ${height} Z`;
  return (
    <svg id={"auto-" + track.id} width={laneW} height={height} onMouseDown={onLineDown}
      style={{ position: "absolute", inset: 0, cursor: "crosshair" }}>
      <path d={areaD} fill="color-mix(in srgb,var(--amber) 10%,transparent)" />
      {/* edit graph (control-point polyline): faint dashed when curve fitting is on */}
      {curveFit && <path d={pathD} fill="none" stroke="var(--amber)" strokeWidth="1.4" strokeLinejoin="round" opacity="0.35" strokeDasharray="4 3" />}
      {/* applied graph (what the audio actually uses) */}
      <path d={appliedD} fill="none" stroke="var(--amber)" strokeWidth="2" strokeLinejoin="round" />
      {auto.map((p, i) => { const [x, y] = toXY(p); return (
        <circle key={i} cx={x} cy={y} r={5.5} fill="var(--amber)" stroke="#241a0a" strokeWidth="1.5"
          style={{ cursor: "grab" }} onMouseDown={onPtDown(i)} onContextMenu={onPtRemove(i)} />
      ); })}
    </svg>
  );
}

/* ---------- track header ---------- */
function ScrollingTrackTitle({ name, compact, onRename }) {
  const wrapRef = useRef(null);
  const textRef = useRef(null);
  const inputRef = useRef(null);
  const [marquee, setMarquee] = useState({ distance: 0, duration: 6 });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);

  const startEdit = () => { if (!onRename) return; setDraft(name); setEditing(true); };
  const commitEdit = () => {
    setEditing(false);
    const v = (draft || "").trim();
    if (v && v !== name && onRename) onRename(v);
  };
  useEffect(() => {
    if (editing && inputRef.current) { inputRef.current.focus(); inputRef.current.select(); }
  }, [editing]);

  useEffect(() => {
    const wrap = wrapRef.current;
    const text = textRef.current;
    if (!wrap || !text) return;

    const measure = () => {
      const distance = Math.ceil(text.scrollWidth - wrap.clientWidth);
      if (distance > 2) {
        const duration = Math.max(5, Math.min(14, distance / 28 + 4));
        setMarquee((prev) => (
          prev.distance === distance && prev.duration === duration ? prev : { distance, duration }
        ));
      } else {
        setMarquee((prev) => (
          prev.distance === 0 && prev.duration === 6 ? prev : { distance: 0, duration: 6 }
        ));
      }
    };

    measure();
    let raf = requestAnimationFrame(measure);
    let ro = null;
    if (window.ResizeObserver) {
      ro = new ResizeObserver(() => {
        if (raf) cancelAnimationFrame(raf);
        raf = requestAnimationFrame(measure);
      });
      ro.observe(wrap);
      ro.observe(text);
    } else {
      window.addEventListener("resize", measure);
    }
    return () => {
      if (raf) cancelAnimationFrame(raf);
      if (ro) ro.disconnect();
      else window.removeEventListener("resize", measure);
    };
  }, [name, compact, editing]);

  if (editing) {
    return (
      <input
        ref={inputRef}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commitEdit}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.preventDefault(); commitEdit(); }
          else if (e.key === "Escape") { e.preventDefault(); setEditing(false); }
        }}
        style={{
          width: "100%", minWidth: 0, fontWeight: 600, fontSize: compact ? 12.5 : 13.5,
          color: "var(--cream)", background: "var(--bg)", border: "1px solid var(--amber)",
          borderRadius: 4, padding: "1px 5px", outline: "none",
        }} />
    );
  }

  return (
    <span
      ref={wrapRef}
      className={"track-title-marquee" + (marquee.distance > 0 ? " is-overflowing" : "")}
      title={onRename ? "Double-click to rename" : name}
      onDoubleClick={onRename ? (e) => { e.stopPropagation(); startEdit(); } : undefined}
      tabIndex={marquee.distance > 0 ? 0 : undefined}
      style={{
        fontWeight: 600,
        fontSize: compact ? 12.5 : 13.5,
        cursor: onRename ? "text" : undefined,
        "--marquee-distance": marquee.distance + "px",
        "--marquee-duration": marquee.duration + "s",
      }}>
      <span ref={textRef} className="track-title-text">{name}</span>
    </span>
  );
}

// Per-track FX indicator tag (VRB / ECHO). Sits in a fixed slot next to VOL AUTO: the slot
// always occupies its space (visibility toggles, not mounting) so VRB/ECHO never shift position
// when the other is off. Shown only when the effect send amount is non-zero.
function FxTag({ label, color, on, onClick, title }) {
  return (
    <span title={on ? (title != null ? title : `Open the ${label} knob in the mixer`) : undefined}
      onClick={on && onClick ? onClick : undefined}
      style={{ fontSize: 7.5, padding: "1px 2px", borderRadius: 3, fontWeight: 700, letterSpacing: 0,
        lineHeight: 1, whiteSpace: "nowrap", flex: "0 0 auto",
        background: `color-mix(in srgb, ${color} 18%, transparent)`, color,
        border: `1px solid color-mix(in srgb, ${color} 34%, transparent)`,
        cursor: on && onClick ? "pointer" : "default",
        visibility: on ? "visible" : "hidden" }}
      onMouseEnter={on ? (e) => { e.currentTarget.style.background = `color-mix(in srgb, ${color} 34%, transparent)`; } : undefined}
      onMouseLeave={on ? (e) => { e.currentTarget.style.background = `color-mix(in srgb, ${color} 18%, transparent)`; } : undefined}>
      {label}
    </span>
  );
}

const TRACK_ARM_BUTTON_BG = "linear-gradient(180deg,color-mix(in srgb,var(--input-gain-arm-button, #e33a48) 78%,#fff 22%) 0%,var(--input-gain-arm-button, #e33a48) 52%,color-mix(in srgb,var(--input-gain-arm-button, #e33a48) 76%,#000 24%) 100%)";
const TRACK_ARM_BUTTON_SHADOW = "inset 0 1px 0 rgba(255,255,255,.36), inset 0 -2px 0 rgba(0,0,0,.28), 0 2px 4px rgba(0,0,0,.22), 0 0 8px color-mix(in srgb,var(--input-gain-arm-button, #e33a48) 38%,transparent)";
const TRACK_AUDIO_INPUT_PORT_OPTIONS = [
  { label: "Input 1", channel: 0, stereo: false },
  { label: "Input 2", channel: 1, stereo: false },
  { label: "Input 1-2", channel: 0, stereo: true },
];
// Build the per-track input-port list from the interface's real input channels
// (reported by the native engine). Each channel gets a mono port; consecutive
// channels also get a stereo pair. Falls back to the static list when the device
// hasn't been opened yet (no channel names known).
function buildInputPortOptions(channelNames) {
  const names = Array.isArray(channelNames) ? channelNames : [];
  const n = names.length;
  if (n < 1) return TRACK_AUDIO_INPUT_PORT_OPTIONS;
  // WASAPI reports generic per-channel names like "Input channel 1"; show a clean
  // "Input N" instead. A real device-provided name (e.g. ASIO "Analogue 1") is
  // kept as-is so multichannel/ASIO interfaces read meaningfully.
  const label = (i) => {
    const raw = names[i] && String(names[i]).trim();
    return raw && !/^input channel \d+$/i.test(raw) ? raw : `Input ${i + 1}`;
  };
  const isGeneric = (i) => /^Input \d+$/.test(label(i));
  const opts = [];
  for (let i = 0; i < n; i++) opts.push({ label: label(i), channel: i, stereo: false });
  for (let i = 0; i + 1 < n; i += 2) {
    const pair = isGeneric(i) && isGeneric(i + 1) ? `Input ${i + 1}-${i + 2}` : `${label(i)} + ${label(i + 1)}`;
    opts.push({ label: pair, channel: i, stereo: true });
  }
  return opts;
}
const INPUT_GAIN_SLIDER_WIDTH = 69;
const INPUT_GAIN_THUMB_SIZE = 13;
const INPUT_GAIN_MIN = 0.1;
const INPUT_GAIN_MAX = 4;

function inputGainTickLeft(value) {
  const norm = Math.max(0, Math.min(1, (value - INPUT_GAIN_MIN) / (INPUT_GAIN_MAX - INPUT_GAIN_MIN)));
  const pad = INPUT_GAIN_THUMB_SIZE / 2;
  return pad + norm * (INPUT_GAIN_SLIDER_WIDTH - INPUT_GAIN_THUMB_SIZE);
}

function TrackHeader({ track, idx, playbackLevel, inputLevel, inputGr = 0, recordingActive = false, onParam, onRemove, laneH, sizeLaneH = laneH, onFocusFx, selected = false, onSelect, indent = 0, onMuteAllFiles, onRename, onHeaderMenu }) {
  const p = track.params;
  const inputGainValue = Math.max(0.1, Math.min(4, p.inputGain == null ? 1 : p.inputGain));
  const inputChannel = Math.max(0, Number.isFinite(+p.inputChannel) ? +p.inputChannel : 0);
  const inputStereo = !!p.inputStereo;
  const inputPortValue = `${inputStereo ? "stereo" : "mono"}:${inputChannel}`;
  const inputPortOptions = buildInputPortOptions(DAW.getInputChannelNames ? DAW.getInputChannelNames() : []);
  const commitInputPort = (value) => {
    const [mode, ch] = String(value || "mono:0").split(":");
    onParam("inputChannel", Math.max(0, Number(ch) || 0));
    onParam("inputStereo", mode === "stereo");
  };
  const armedInputLevel = p.arm ? Math.max(0, Math.min(1, inputLevel || 0)) : 0;
  const inputOverload = p.arm && armedInputLevel >= .92;
  // Limiter gain reduction (positive dB); meter fills 0..12 dB. Only meaningful
  // while armed with the limiter engaged.
  const armedInputGr = p.arm && p.limiter !== false ? Math.max(0, inputGr || 0) : 0;
  const inputGrFrac = Math.min(1, armedInputGr / 12);
  const noAudio = !!track.needsAudio;
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const volRef = useRef(null);
  const inputGainRef = useRef(null);
  // wheel over the volume fader = 0.1 dB per notch (display is dB)
  useWheelStep(volRef, (dir) => onParam("volume", nudgeGainDb(p.volume, dir, 2, 0.1)));
  useWheelStep(inputGainRef, (dir) => {
    const next = Math.max(0.1, Math.min(4, Math.round((inputGainValue + dir * 0.1) * 10) / 10));
    onParam("inputGain", next);
  });
  const effectiveSizeLaneH = sizeLaneH;
  const compact = effectiveSizeLaneH <= 76;
  const medium = effectiveSizeLaneH <= 104 && !compact;
  const audioInInlineControls = track.kind === "audioIn" && !compact;
  // Horizontal padding is a flat 8px at every size: the 274px header (−15px indent inside the
  // File Tracks group) has very little slack once the AUTO row carries AUTO + FX + the
  // VRB/ECHO/BPM slots + AUDIO + remove, and the old 10~11px sides pushed the right-hand
  // buttons out of line with a plain file track. Vertical padding is unchanged per size.
  const pad = compact ? "7px 8px" : medium ? "8px 8px" : "10px 8px";
  const gap = compact ? 5 : 6;
  const buttonSize = compact ? 22 : 24;
  const knobSize = compact ? 24 : 28;
  const meterH = compact ? 22 : medium ? 24 : 28;
  const bpmButtonStyle = {
    width: buttonSize,
    height: buttonSize,
    borderRadius: 5,
    display: "grid",
    placeItems: "center",
    fontSize: 10,
    fontWeight: 800,
    lineHeight: 1,
    cursor: "pointer",
    background: p.bpmSource ? "var(--amber)" : "var(--surface2)",
    color: p.bpmSource ? "var(--accent-fg)" : "var(--cream-2)",
    border: "1px solid " + (p.bpmSource ? "var(--amber)" : "var(--line-strong)"),
    boxShadow: p.bpmSource ? "0 0 10px color-mix(in srgb,var(--amber) 50%,transparent)" : "none",
    opacity: noAudio ? .38 : 1,
    cursor: noAudio ? "not-allowed" : "pointer",
  };
  // ARM is locked while a take is recording or counting in — toggling it then
  // would disarm the running take or reroute the input mid-record. The main
  // window's param() handler enforces this authoritatively; here we just reflect
  // it (disabled + dimmed) so the button visibly can't be used.
  const armLocked = track.kind === "audioIn" && recordingActive;
  const compactArmButtonStyle = {
    height: buttonSize,
    minWidth: 34,
    padding: "0 5px",
    borderRadius: 5,
    display: "grid",
    placeItems: "center",
    fontSize: 8.5,
    fontWeight: 800,
    lineHeight: 1,
    cursor: armLocked ? "not-allowed" : "pointer",
    opacity: armLocked ? 0.45 : 1,
    background: p.arm ? TRACK_ARM_BUTTON_BG : "var(--surface2)",
    color: p.arm ? "var(--arm-on-fg, #0d0d0d)" : "var(--cream-2)",
    border: "1px solid " + (p.arm ? "color-mix(in srgb,var(--input-gain-arm-button, #e33a48) 68%,#000 32%)" : "var(--line-strong)"),
    boxShadow: p.arm ? TRACK_ARM_BUTTON_SHADOW : "none",
    transform: p.arm ? "translateY(1px)" : "none",
  };
  return (
    <React.Fragment>
    {/* v2.13.2 — right button does NOT go to the selection handler: a plain right-press on
        one of several selected tracks would collapse the selection to that track before the
        menu opened, and "Merge 3 tracks" would become "1 track". The menu (onHeaderMenu,
        app.jsx) decides the selection itself. Controls inside the header (inputs, buttons,
        the title editor) keep the browser's own context menu. */}
    <div onMouseDown={(e) => { if (e.button === 2) return; if (onSelect) onSelect(e); }}
      onContextMenu={onHeaderMenu ? (e) => {
        if (e.target && e.target.closest && e.target.closest("input,select,textarea")) return;
        onHeaderMenu(e);
      } : undefined}
      style={{ width: HEADER_W - indent, flex: `0 0 ${HEADER_W - indent}px`, marginLeft: indent, position: "sticky", left: indent, zIndex: 6,
      background: track.kind === "audioIn"
        ? "var(--audio-in-track-bg)"
        : selected
        ? "linear-gradient(180deg, color-mix(in srgb, var(--surface3) 84%, var(--amber) 16%), color-mix(in srgb, var(--bg2) 88%, var(--amber) 12%))"
        : p.solo
          ? "linear-gradient(color-mix(in srgb,var(--amber) 5%,transparent),color-mix(in srgb,var(--amber) 5%,transparent)), linear-gradient(180deg,var(--surface),var(--bg2))"
          : "linear-gradient(180deg,var(--surface),var(--bg2))", borderRight: "1px solid var(--line-strong)",
      borderBottom: "1px solid var(--line)", padding: pad, height: laneH, minHeight: laneH,
      overflow: "hidden", display: "flex", flexDirection: "column", justifyContent: compact ? "space-between" : "flex-start", gap,
      boxShadow: selected ? "inset 4px 0 0 var(--amber)" : "none" }}>
      {/* Name / B / S / M — 4px gap at every size (was 6 compact / 8 otherwise) so the row
          leaves the track title as much room as possible in a 274px header. */}
      <div style={{ display: "flex", alignItems: "center", gap: 4, minHeight: compact ? 22 : 24 }}>
        <div style={{ width: 4, alignSelf: "stretch", borderRadius: 3, background: track.color, boxShadow: `0 0 8px ${track.color}66` }} />
        <span className="mono" style={{ fontSize: 10, color: "var(--faint)" }}>{String(idx + 1).padStart(2, "0")}</span>
        <ScrollingTrackTitle name={track.name} compact={compact} onRename={onRename ? (newName) => onRename(track.id, newName) : undefined} />
        {track.kind !== "audioIn" && <button title={noAudio ? "BPM source unavailable until audio is re-linked" : "Use this track for BPM detection"} disabled={noAudio} onClick={noAudio ? undefined : () => onParam("bpmSource", !p.bpmSource)} style={bpmButtonStyle}>B</button>}
        {(compact || audioInInlineControls) && track.kind === "audioIn" && <button title={armLocked ? "Recording — ARM locked" : p.arm ? "Disarm Audio In track" : "Arm Audio In track"} disabled={armLocked} onClick={armLocked ? undefined : () => onParam("arm", !p.arm)} style={compactArmButtonStyle}>ARM</button>}
        <SoloBtn size={buttonSize} on={p.solo} disabled={noAudio} onClick={() => onParam("solo", !p.solo)} />
        {/* The header's own mousedown is the track-SELECTION handler, and Shift there means
            "extend the selection" — a different gesture that happens to share the modifier.
            Without this the batch mute also swept tracks in and out of the selection
            (v2.3.3 사용자 보고). Only the Shift press is withheld; a plain Mute click still
            selects its track, as it always has. */}
        <MuteBtn size={buttonSize} on={p.mute} auto={DAW._anySolo() && !p.solo} disabled={noAudio}
          onMouseDown={(e) => { if (e && e.shiftKey && isFileGroupTrack(track) && onMuteAllFiles) e.stopPropagation(); }}
          onClick={(e) => {
            if (e && e.shiftKey && isFileGroupTrack(track) && onMuteAllFiles) onMuteAllFiles(!p.mute);
            else onParam("mute", !p.mute);
          }} />
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: compact ? 7 : 9, minWidth: 0, minHeight: compact ? 24 : 28 }}>
        {/* horizontal volume fader */}
        <div style={{ flex: 1, display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <Icon name="wave" size={compact ? 12 : 13} style={{ color: "var(--muted)", flex: "0 0 auto" }} />
          <div style={{ flex: 1, position: "relative", minWidth: 0 }}>
            <input ref={volRef} type="range" min="0" max="2.0" step="0.005" value={p.volume}
              onChange={(e) => onParam("volume", +e.target.value)} style={{ width: "100%", display: "block" }} />
            {/* 0dB tick: value=1.0 is at 1.0/2.0 = 50.0% of slider */}
            <div style={{ position: "absolute", left: "50%", bottom: 0, transform: "translateX(-50%)", width: 1.5, height: 4, background: "var(--muted)", borderRadius: 1, pointerEvents: "none" }} />
          </div>
          {!compact && <span className="mono" style={{ fontSize: 9.5, color: "var(--cream-2)", width: 28, textAlign: "right", flex: "0 0 auto" }}>{fmtDb(p.volume)}</span>}
        </div>
        <Knob value={p.pan} min={-1} max={1} size={knobSize} color="var(--pan-arc, var(--cream-2))"
          onChange={(v) => onParam("pan", v)} />
        <Meter level={playbackLevel} height={meterH} width={6} />
      </div>
      {!compact && track.kind === "audioIn" && <div style={{ display: "flex", alignItems: "flex-start", gap: 6, minHeight: audioInInlineControls ? 25 : 48 }}>
        <span style={{ display: "grid", gap: 4, width: 86, flex: "0 0 86px" }}>
          <span style={{ display: "flex", gap: 3 }}>
            {!audioInInlineControls && <button title={armLocked ? "Recording — ARM locked" : p.arm ? "Disarm Audio In track" : "Arm Audio In track"} disabled={armLocked} onClick={armLocked ? undefined : () => onParam("arm", !p.arm)} style={{ height: 22, padding: "0 5px", borderRadius: 5, fontSize: 9, fontWeight: 750,
              cursor: armLocked ? "not-allowed" : "pointer", opacity: armLocked ? 0.45 : 1,
              background: p.arm ? TRACK_ARM_BUTTON_BG : "transparent", color: p.arm ? "var(--arm-on-fg, #0d0d0d)" : "var(--muted)",
              border: "1px solid " + (p.arm ? "color-mix(in srgb,var(--input-gain-arm-button, #e33a48) 68%,#000 32%)" : "var(--line-strong)"),
              boxShadow: p.arm ? TRACK_ARM_BUTTON_SHADOW : "inset 0 1px 0 rgba(255,255,255,.05)",
              transform: p.arm ? "translateY(1px)" : "none" }}>ARM</button>}
            {audioInInlineControls && <select className="audio-input-port-select" value={inputPortValue} title="Input port for this Audio In track"
              onChange={(e) => commitInputPort(e.target.value)}
              onMouseDown={(e) => e.stopPropagation()}
              style={{ width: 68, height: 22, borderRadius: 5, padding: "0 4px",
                background: "var(--audio-input-port-bg, var(--surface2))",
                color: "var(--audio-input-port-fg, var(--cream-2))", border: "1px solid var(--line-strong)",
                fontSize: 9, fontWeight: 650, outline: "none" }}>
              {inputPortOptions.map((opt) => (
                <option key={`${opt.stereo ? "stereo" : "mono"}:${opt.channel}`} value={`${opt.stereo ? "stereo" : "mono"}:${opt.channel}`}
                  style={{ background: "var(--bg)", color: "var(--cream)" }}>
                  {opt.label}
                </option>
              ))}
            </select>}
            <button onClick={() => onParam("monitor", !p.monitor)} style={{ height: 22, padding: "0 5px", borderRadius: 5, fontSize: 9, fontWeight: 700,
              background: p.monitor ? "var(--amber-soft)" : "transparent", color: p.monitor ? "var(--amber)" : "var(--muted)", border: "1px solid " + (p.monitor ? "var(--amber-deep)" : "var(--line-strong)") }}>MON</button>
            <button onClick={() => onParam("limiter", p.limiter === false)} title="Input limiter · ceiling -1.0 dBFS"
              style={{ height: 22, padding: "0 4px", borderRadius: 5, fontSize: 8.5, fontWeight: 700,
                background: p.limiter !== false ? "var(--amber-soft)" : "transparent", color: p.limiter !== false ? "var(--amber)" : "var(--muted)",
                border: "1px solid " + (p.limiter !== false ? "var(--amber-deep)" : "var(--line-strong)") }}>LIM</button>
          </span>
          {!audioInInlineControls && <select className="audio-input-port-select" value={inputPortValue} title="Input port for this Audio In track"
            onChange={(e) => commitInputPort(e.target.value)}
            onMouseDown={(e) => e.stopPropagation()}
            style={{ width: "100%", height: 20, borderRadius: 5, padding: "0 5px",
              background: "var(--audio-input-port-bg, var(--surface2))",
              color: "var(--audio-input-port-fg, var(--cream-2))", border: "1px solid var(--line-strong)",
              fontSize: 9.5, fontWeight: 650, outline: "none" }}>
            {inputPortOptions.map((opt) => (
              <option key={`${opt.stereo ? "stereo" : "mono"}:${opt.channel}`} value={`${opt.stereo ? "stereo" : "mono"}:${opt.channel}`}
                style={{ background: "var(--bg)", color: "var(--cream)" }}>
                {opt.label}
              </option>
            ))}
          </select>}
        </span>
        <span style={{ marginLeft: "auto", display: "flex", alignItems: "flex-start", gap: 3 }}>
          <span className="mono" title={`Current input gain ${fmtDb(inputGainValue)} dB`}
            style={{ width: 28, height: 16, display: "grid", placeItems: "center", borderRadius: 3,
              border: "1px solid var(--line-strong)", background: "var(--panel-deep, #171512)",
              color: "var(--input-gain-readout-fg, var(--cream-2))", fontSize: 7.5, fontVariantNumeric: "tabular-nums" }}>
            {fmtDb(inputGainValue)}
          </span>
          <span className="mono" style={{ fontSize: 8.5,
            color: inputOverload ? "var(--red)" : p.arm ? "#55c879" : "var(--dim)",
            textShadow: inputOverload ? "0 0 5px rgba(223,91,82,.75)"
              : p.arm ? "0 0 4px rgba(85,200,121,.45)" : "none" }}>IN</span>
          <span style={{ position: "relative", width: INPUT_GAIN_SLIDER_WIDTH, height: 25, display: "block" }}>
            <span style={{ position: "absolute", left: 0, right: 0, top: 6, height: 4, borderRadius: 3, background: "#3a342c", overflow: "hidden" }}>
              <span style={{ display: "block", width: `${armedInputLevel * 100}%`, height: "100%", overflow: "hidden" }}>
                <span style={{ display: "block", width: INPUT_GAIN_SLIDER_WIDTH, height: "100%",
                  background: "linear-gradient(90deg,#55c879 0%,#55c879 64%,#e5c84b 74%,#e5c84b 84%,#df5b52 92%,#df5b52 100%)" }} />
              </span>
            </span>
            {/* Limiter gain-reduction meter: fills from the right as the limiter clamps (0..12 dB). */}
            <span title={`Limiter gain reduction ${armedInputGr.toFixed(1)} dB`}
              style={{ position: "absolute", left: 0, right: 0, top: 11.5, height: 2.5, borderRadius: 2, background: "#2a2620", overflow: "hidden", pointerEvents: "none" }}>
              <span style={{ position: "absolute", right: 0, top: 0, height: "100%", width: `${inputGrFrac * 100}%`,
                background: "linear-gradient(270deg,#df5b52 0%,#e5a13b 100%)", borderRadius: 2 }} />
            </span>
            <input ref={inputGainRef} className="input-level-slider" title={`Input gain ${fmtDb(inputGainValue)} dB · mouse wheel ±0.1`} type="range" min="0.1" max="4" step="0.1"
              value={inputGainValue} onChange={(e) => onParam("inputGain", +e.target.value)}
              style={{ position: "absolute", left: 0, top: 0, width: INPUT_GAIN_SLIDER_WIDTH, height: 16, margin: 0 }} />
            <span aria-hidden="true" style={{ position: "absolute", left: 0, right: 0, top: 16, height: 8, pointerEvents: "none" }}>
              {[0.5, 1.5, 2.5, 3.5].map((value) =>
                <span key={value} style={{ position: "absolute", left: inputGainTickLeft(value), top: 0, width: 1, height: 3,
                  background: "var(--dim)", transform: "translateX(-50%)" }} />
              )}
              {[1, 2, 3, 4].map((value) =>
                <span key={value} style={{ position: "absolute", left: inputGainTickLeft(value), top: 0, width: 1, height: 6,
                  background: "var(--cream-2)", transform: "translateX(-50%)" }} />
              )}
            </span>
          </span>
        </span>
      </div>}
      {/* AUTO / FX / indicators / AUDIO / remove — 4px gap (was 6). This row is the tightest in
          the header, so every px here goes to keeping AUDIO + remove aligned with a plain file
          track. (Not rendered at compact size.) */}
      {!compact && <div style={{ display: "flex", alignItems: "center", gap: 4, minHeight: medium ? 20 : 22,
        marginTop: 0 }}>
        {/* VOL AUTO — rounded toggle (replaces the old icon button) */}
        <button title="Volume automation on/off" onClick={() => onParam("autoOn", !p.autoOn)}
          style={{ display: "flex", alignItems: "center", gap: 5, height: 22, padding: "0 9px", borderRadius: 6,
            fontSize: 10, fontWeight: 700, letterSpacing: ".04em", cursor: "pointer",
            whiteSpace: "nowrap", flex: "0 0 auto",
            background: p.autoOn ? "var(--amber-soft)" : "transparent",
            color: p.autoOn ? "var(--amber)" : "var(--muted)",
            border: "1px solid " + (p.autoOn ? "var(--amber-deep)" : "var(--line-strong)") }}>
          <Icon name="auto" size={13} /> AUTO
        </button>
        {/* Vocal channel strip — audioIn/bounce only, opens in a window. Square icon button
            (not an "FX" label) so this row keeps the same right-hand alignment as a plain file
            track: the 244px header has almost no slack left once AUTO + the VRB/ECHO/BPM slots
            are reserved, and the wider text button pushed AUDIO / − out of place. The wave icon
            matches the strip window's own title icon. */}
        {(track.kind === "audioIn" || track.kind === "bounce") &&
          <button title="Vocal channel strip — HPF · Gate · EQ · Compressor · De-esser (opens in a window)"
            onClick={() => { if (window.electronAPI && window.electronAPI.openVocalStrip) window.electronAPI.openVocalStrip(track.id); }}
            style={{ width: 22, height: 22, borderRadius: 6, display: "grid", placeItems: "center",
              padding: 0, cursor: "pointer", flex: "0 0 auto",
              background: (p.vocalFx && p.vocalFx.enabled) ? "var(--amber)" : "transparent",
              color: (p.vocalFx && p.vocalFx.enabled) ? "var(--on-amber, var(--mixer-bar-fg, #241a0a))" : "var(--muted)",
              border: "1px solid " + ((p.vocalFx && p.vocalFx.enabled) ? "var(--amber-deep)" : "var(--line-strong)") }}>
            <Icon name="wave" size={13} />
          </button>}
        {/* fixed-position VRB / ECHO / BPM indicators (colors match the mixer VRB/ECHO knobs).
            Grouped so the row spends one gap, not two, on this tight (244px) header.
            BPM lights up (no animation) when Vari BPM playback tempo applies to this track. */}
        <div style={{ display: "flex", gap: 2, flex: "0 0 auto" }}>
          <FxTag label="VRB" color="var(--violet)" on={p.reverb > 0.001}
            onClick={onFocusFx ? () => onFocusFx(track.id, "reverb") : undefined} />
          <FxTag label="ECHO" color="var(--blue)" on={p.echo > 0.001}
            onClick={onFocusFx ? () => onFocusFx(track.id, "echo") : undefined} />
          <FxTag label="BPM" color="var(--red)"
            on={!!(DAW.tempo && DAW.tempo.variBpm && !p.mute && !(DAW._anySolo() && !p.solo))}
            title="Vari BPM active — playback tempo applied to this track" />
        </div>
        {/* Source chip — pushed to the right edge by marginLeft:auto rather than a <div flex:1>
            spacer. The spacer dates from the original 2-part row (AUTO … | chip · remove) and
            still worked, but being a flex item it burned the row gap TWICE (once on each side),
            so when the row filled up BPM sat 8px from the chip instead of 4. Same alignment,
            one gap. Every real track carries type "audio" — shown as SOURCE, since what this
            chip reports is whether the track's SOURCE audio is linked; demo tracks keep their
            own type (drums / bass / …). `.chip` upper-cases the text. */}
        {track.needsAudio
          ? <span title="Drop the audio file here to re-link" style={{ marginLeft: "auto", fontSize: 9, padding: "2px 4px", borderRadius: 4,
              fontWeight: 400, letterSpacing: ".04em", background: "rgba(217,106,78,.18)",
              color: "var(--red)", border: "1px solid rgba(217,106,78,.28)" }}>NO SRC</span>
          : <span className="chip" style={{ marginLeft: "auto", fontSize: 9, padding: "2px 4px", fontWeight: 400 }}>{track.type === "audio" ? "source" : track.type}</span>
        }
        {onRemove && <button title="Remove track" onClick={() => setConfirmRemove(true)}
          style={{ width: 22, height: 22, borderRadius: 5, display: "grid", placeItems: "center",
            background: "var(--surface2)", color: "var(--cream-2)", border: "1px solid var(--line-strong)",
            fontSize: 14, fontWeight: 700, lineHeight: 1, cursor: "pointer", transition: ".12s" }}
          onMouseEnter={(e) => { e.currentTarget.style.background = "var(--red)"; e.currentTarget.style.color = "#fff"; e.currentTarget.style.borderColor = "var(--red)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.background = "var(--surface2)"; e.currentTarget.style.color = "var(--cream-2)"; e.currentTarget.style.borderColor = "var(--line-strong)"; }}>−</button>}
      </div>}
      {/* L size only: Reset + Curve fitting controls under the VOL AUTO button */}
      {!compact && !medium && <div style={{ display: "flex", gap: 6, minHeight: 18 }}>
        <button title="Reset automation graph" onClick={() => setConfirmReset(true)}
          style={{ flex: 1, height: 20, borderRadius: 6, fontSize: 10, fontWeight: 600, cursor: "pointer",
            display: "flex", alignItems: "center", justifyContent: "center", gap: 4,
            background: "transparent", color: "var(--muted)", border: "1px solid var(--line-strong)" }}>
          <Icon name="loop" size={12} /> Reset
        </button>
        <button title="Curve fitting on/off" onClick={() => onParam("autoCurve", !p.autoCurve)}
          style={{ flex: 1, height: 20, borderRadius: 6, fontSize: 10, fontWeight: 600, cursor: "pointer",
            display: "flex", alignItems: "center", justifyContent: "center", gap: 4,
            background: p.autoCurve ? "var(--amber-soft)" : "transparent",
            color: p.autoCurve ? "var(--amber)" : "var(--muted)",
            border: "1px solid " + (p.autoCurve ? "var(--amber-deep)" : "var(--line-strong)") }}>
          <Icon name="auto" size={12} /> Curve
        </button>
      </div>}
    </div>
    {confirmReset && (
      <div style={{ position: "fixed", inset: 0, zIndex: 1200, background: "rgba(8,6,4,.6)", backdropFilter: "blur(3px)", display: "grid", placeItems: "center" }}
        onMouseDown={() => setConfirmReset(false)}>
        <div onMouseDown={(e) => e.stopPropagation()} style={{ width: 340, background: "var(--bg)", border: "1px solid var(--line-strong)", borderRadius: 14, boxShadow: "var(--shadow)", overflow: "hidden" }}>
          <div style={{ padding: "16px 20px", borderBottom: "1px solid var(--line)", display: "flex", alignItems: "center", gap: 10 }}>
            <Icon name="auto" size={17} style={{ color: "var(--amber)" }} />
            <span style={{ fontWeight: 600, fontSize: 14 }}>Reset automation</span>
          </div>
          <div style={{ padding: "18px 20px" }}>
            <div style={{ fontSize: 12.5, color: "var(--cream-2)", lineHeight: 1.6 }}>
              Reset every edited volume automation point on '{track.name}'? This cannot be undone.
            </div>
            <div style={{ display: "flex", gap: 10, marginTop: 18 }}>
              <button className="btn" style={{ flex: 1 }} onClick={() => setConfirmReset(false)}>Cancel</button>
              <button className="btn primary" style={{ flex: 1 }}
                onClick={() => { onParam("automation", [{ t: 0, v: 1 }, { t: 1, v: 1 }]); setConfirmReset(false); }}>Reset</button>
            </div>
          </div>
        </div>
      </div>
    )}
    {confirmRemove && (
      <div style={{ position: "fixed", inset: 0, zIndex: 1200, background: "rgba(8,6,4,.6)", backdropFilter: "blur(3px)", display: "grid", placeItems: "center" }}
        onMouseDown={() => setConfirmRemove(false)}>
        <div onMouseDown={(e) => e.stopPropagation()} style={{ width: 340, background: "var(--bg)", border: "1px solid var(--line-strong)", borderRadius: 14, boxShadow: "var(--shadow)", overflow: "hidden" }}>
          <div style={{ padding: "16px 20px", borderBottom: "1px solid var(--line)", display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{ width: 22, height: 22, borderRadius: 5, display: "grid", placeItems: "center", background: "var(--red)", color: "#fff", fontSize: 14, fontWeight: 700, lineHeight: 1 }}>−</span>
            <span style={{ fontWeight: 600, fontSize: 14 }}>Delete track</span>
          </div>
          <div style={{ padding: "18px 20px" }}>
            <div style={{ fontSize: 12.5, color: "var(--cream-2)", lineHeight: 1.6 }}>
              Delete the track '{track.name}'? This cannot be undone.
            </div>
            <div style={{ display: "flex", gap: 10, marginTop: 18 }}>
              <button className="btn" style={{ flex: 1 }} onClick={() => setConfirmRemove(false)}>Cancel</button>
              <button className="btn primary" style={{ flex: 1 }}
                onClick={() => { setConfirmRemove(false); onRemove(); }}>Delete</button>
            </div>
          </div>
        </div>
      </div>
    )}
    </React.Fragment>
  );
}

// v2.13.2 — the Convert to Bounce Track rule (unchanged from v2.6.0), shared by the track
// menu in app.jsx: an imported FILE track (not already clip-editable) whose audio is loaded.
// Legacy tracks saved before `kind` existed read as file-group too (ui-kit isFileGroupTrack),
// so `!track.kind` counts as a file track here as well.
function canConvertTrackToBounce(track) {
  if (!track) return false;
  const clipEditable = !track.lockedToZero && (track.kind === "audioIn" || track.kind === "bounce");
  return !clipEditable && !track.needsAudio && (track.kind === "file" || !track.kind);
}

/* ---------- one track row (header + lane) ---------- */
// Right-click menu for a clip: the edit actions with their keyboard shortcuts.
// Positioned at the cursor and clamped so it never spills out of the window.
//
// PORTALED TO document.body ON PURPOSE. Rendered inside the track lane it was
// trapped in the lane's stacking context: later siblings (the OUTPUT FX lane)
// painted OVER it, so the playhead line showed through the menu and — worse —
// the menu rows overlapping that lane were covered, making Duplicate/Delete
// unclickable while Copy (higher up, still inside its own lane) worked. The
// portal also stops menu clicks from bubbling into the lane's onClick, which
// was firing a seek and moving the playhead out from under "Paste at playhead".
function ClipContextMenu({ x, y, items, hint, onClose }) {
  const W = 232;
  // v2.6.1 — every menu now ends with a line saying how to dismiss it. The file-track menu
  // (one item, no clip selected) passed hint=null and so had NO footer at all: nothing on
  // screen told the user it could be closed, and they had to discover Esc. Clip menus keep
  // their own longer hint, which already ends with the same instruction.
  const footer = hint || "Esc or click away to close";
  const H = items.length * 32 + 44;
  const left = Math.max(8, Math.min(x, window.innerWidth - W - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - H - 8));
  useEffect(() => {
    const close = (e) => {
      // closest() lives on Element; a press can land on a non-Element target, and a stray
      // throw here would leave the menu stuck open with no way back except Esc.
      const t = e.target;
      if (t && t.closest && t.closest("[data-clip-menu]")) return;
      onClose();
    };
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    // 🔴 CAPTURE, not bubble (v2.6.1). React 17+ attaches its listeners to the ROOT
    // CONTAINER, and a synthetic stopPropagation() also stops the underlying NATIVE event
    // there — so it never reaches a bubble-phase window listener. This menu sits over a
    // timeline full of handlers that legitimately stop propagation (clip hit-areas, the
    // take badge, the menu itself), and any one of them swallowed the dismiss. Capture runs
    // before all of them, so "click anywhere else" closes the menu no matter what is under
    // the pointer. Reported on the v2.6.0 file-track menu, which only Esc would close.
    window.addEventListener("mousedown", close, true);
    window.addEventListener("keydown", onKey, true);
    return () => { window.removeEventListener("mousedown", close, true); window.removeEventListener("keydown", onKey, true); };
  }, [onClose]);
  return ReactDOM.createPortal(
    // stopPropagation is REQUIRED even though this is portaled: React propagates
    // events through the REACT tree, not the DOM tree, so a press here would still
    // reach the lane's onMouseDown — which seeks — and yank the playhead to wherever
    // the menu row happens to sit, right before "Paste at playhead" reads it.
    <div data-clip-menu="1" onContextMenu={(e) => e.preventDefault()}
      onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}
      style={{ position: "fixed", left, top, width: W, background: "var(--surface)", border: "1px solid var(--line-strong)",
        borderRadius: 10, boxShadow: "var(--shadow)", padding: 6, zIndex: 4000 }}>
      {items.map((it, i) => it.sep ? (
        <div key={i} style={{ height: 1, background: "var(--line)", margin: "5px 6px" }} />
      ) : it.heading ? (
        <div key={i} style={{ padding: "6px 10px 3px", fontSize: 9.5, fontWeight: 700, letterSpacing: ".1em",
          color: "var(--muted)", textTransform: "uppercase" }}>{it.label}</div>
      ) : (
        <div key={i} title={it.title || undefined}
          onClick={() => { if (it.disabled) return; onClose(); it.onClick && it.onClick(); }}
          style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 10px", borderRadius: 7,
            cursor: it.disabled ? "default" : "pointer", fontSize: 12.5, opacity: it.disabled ? 0.38 : 1 }}
          onMouseEnter={(e) => { if (!it.disabled) e.currentTarget.style.background = "var(--surface3)"; }}
          onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}>
          {it.icon && <Icon name={it.icon} size={15} style={{ color: "var(--amber)", flex: "0 0 auto" }} />}
          <span style={{ flex: 1 }}>{it.label}</span>
          {it.hint && <span className="mono" style={{ fontSize: 10, color: "var(--faint)" }}>{it.hint}</span>}
        </div>
      ))}
      {footer && <React.Fragment>
        <div style={{ height: 1, background: "var(--line)", margin: "5px 6px" }} />
        <div style={{ padding: "2px 10px 4px", fontSize: 10.5, color: "var(--faint)", lineHeight: 1.5, whiteSpace: "pre-line" }}>{footer}</div>
      </React.Fragment>}
    </div>,
    document.body
  );
}

// Confirmation modal shown after "Recording Offset Cal." folds a clip's manual alignment
// into the global Recording offset. Shows the before/after value so the user knows exactly
// what became the new setting. Portaled + Esc/backdrop to close (matches app dialog style).
function RecordingOffsetCalModal({ prev, next, recOff, moveMs, onClose }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape" || e.key === "Enter") onClose(); };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return ReactDOM.createPortal(
    <div onMouseDown={onClose}
      style={{ position: "fixed", inset: 0, zIndex: 5000, background: "rgba(8,6,4,.6)", backdropFilter: "blur(3px)", display: "grid", placeItems: "center" }}>
      <div onMouseDown={(e) => e.stopPropagation()}
        style={{ width: 380, background: "var(--bg)", border: "1px solid var(--line-strong)", borderRadius: 14, boxShadow: "var(--shadow)", overflow: "hidden" }}>
        <div style={{ padding: "15px 20px", borderBottom: "1px solid var(--line)", display: "flex", alignItems: "center", gap: 10 }}>
          <Icon name="disc" size={18} style={{ color: "var(--amber)" }} />
          <span style={{ fontWeight: 600, fontSize: 15 }}>Recording offset updated</span>
        </div>
        <div style={{ padding: "18px 20px 20px" }}>
          <div style={{ fontSize: 12.5, color: "var(--cream-2)", lineHeight: 1.5, marginBottom: 16 }}>
            The clip's manual alignment has been folded into the global <b>Recording offset</b>.
            It now applies to future takes.
          </div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 14,
            padding: "14px 12px", background: "var(--surface)", border: "1px solid var(--line)", borderRadius: 10 }}>
            <div style={{ textAlign: "center" }}>
              <div style={{ fontSize: 10, letterSpacing: ".06em", textTransform: "uppercase", color: "var(--muted)", marginBottom: 4 }}>Previous</div>
              <div className="mono" style={{ fontSize: 16, color: "var(--faint)" }}>{prev}ms</div>
            </div>
            <Icon name="chevron" size={16} style={{ color: "var(--muted)" }} />
            <div style={{ textAlign: "center" }}>
              <div style={{ fontSize: 10, letterSpacing: ".06em", textTransform: "uppercase", color: "var(--amber)", marginBottom: 4 }}>New offset</div>
              <div className="mono" style={{ fontSize: 20, fontWeight: 700, color: "var(--amber)" }}>{next}ms</div>
            </div>
          </div>
          {/* Decomposition in the user's terms: record-time offset + how far the clip was
              pulled earlier = the new offset (e.g. recorded 10ms + moved 90ms = 100ms). */}
          <div className="mono" style={{ textAlign: "center", fontSize: 11, color: "var(--muted)", marginTop: 10 }}>
            {`recorded ${recOff}ms ${moveMs >= 0 ? "+" : "−"} ${Math.abs(moveMs)}ms = ${next}ms`}
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 18 }}>
            <button className="btn" onClick={onClose}
              style={{ padding: "8px 20px", fontSize: 13, background: "var(--amber)", color: "var(--bg)", border: "none", borderRadius: 8, cursor: "pointer", fontWeight: 600 }}>
              OK
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}

function TrackRow({ track, idx, pxPerSec, ampZoom, waveView = "peak", laneH, sizeLaneH = laneH, playhead, playbackLevel, inputLevel = 0, inputGr = 0, recordingActive = false, onParam, onRemove, onSeek, tool, onSplit, onJoin, onBeforeChange, onFocusFx, selected = false, onSelect, headerIndent = 0, onMuteAllFiles, onRename, onHeaderMenu, selectedClipId = null, selectedClipIds = EMPTY_CLIP_IDS, nudge = null, onSelectClip, onMoveClip, onMoveClips, onTrimStart, onTrimEnd, onSetClipGain, onDeleteClip, onCopyClip, onCopyClipToTrack, onConvertToBounce, onPasteClip, onDuplicateClip, onConsolidateClips, onFlattenComp, onSetCompRegion, onClearComp, onDeselectClip, onSetTool, onSetActiveTake, onDeleteTake, countIn = null, viewScrollLeft = 0 }) {
  const laneW = Math.max(1, DAW.duration * pxPerSec);
  const phx = (playhead / DAW.duration) * laneW;
  const p = track.params;
  const [hoveredClipId, setHoveredClipId] = useState(null);
  // Phase 6 Stage 4 — Take Lanes. An Audio In track that holds Takes can expand a lane per
  // Take below its main lane; clicking a lane makes it active, and only the active Take is
  // baked/played (Stage 3a). Take data (incl. per-source peaks to draw inactive lanes) comes
  // from the engine; a track with 0–1 takes shows no expander.
  const [takesOpen, setTakesOpen] = useState(false);
  const takeLanes = (track.kind === "audioIn" && DAW.getTakeLanes) ? DAW.getTakeLanes(track.id) : [];
  const takeLaneH = Math.max(40, Math.round((track.kind === "audioIn" ? laneH : laneH) * 0.5));
  // Comp Lane (Phase 7): per-region take assignment; each lane highlights the sub-regions
  // currently assigned to it. v1.46.0 — getComp returns the EFFECTIVE comp, which always has
  // one segment per Take Group (= per clip). A plain per-clip choice therefore has exactly as
  // many segments as groups; MORE segments means the user actually swiped a sub-region, which
  // is what puts the lanes into "comp" presentation (dimmed lane + highlighted slices).
  const comp = (track.kind === "audioIn" && DAW.getComp) ? DAW.getComp(track.id) : null;
  const groupCount = takeLanes.length ? takeLanes[0].groupCount : 0;
  const compSplit = !!(comp && groupCount && comp.length > groupCount);

  // Phase 5 (전략 B): clip move/trim on Audio In / Bounce tracks. During a drag we
  // only move a visual "ghost" and commit the engine edit (which re-bakes t.buffer)
  // once on mouse-up, so the buffer isn't re-baked on every mousemove.
  const clipEditable = !track.lockedToZero && (track.kind === "audioIn" || track.kind === "bounce");
  // v2.13.2 — a file track's lane right-click opens the TRACK menu (onHeaderMenu, app.jsx),
  // which now holds Convert to Bounce Track together with Merge / Delete. It used to open a
  // one-item lane menu of its own (v2.6.0).
  const clipDrag = useRef(null);
  const [, bumpDrag] = useState(0);
  // clipId null = the menu was opened over empty lane space (paste target only).
  const [clipMenu, setClipMenu] = useState(null); // { clipId, x, y }
  const closeClipMenu = useCallback(() => setClipMenu(null), []);
  // Recording Offset Cal. confirmation modal payload: { prev, next } (ms). null = hidden.
  const [calResult, setCalResult] = useState(null);
  const openClipMenu = (e, clip) => {
    if (!clipEditable) {
      if (onHeaderMenu) { e.preventDefault(); e.stopPropagation(); onHeaderMenu(e); }
      return;
    }
    e.preventDefault(); e.stopPropagation();
    // Right-clicking a clip that is part of a multi-selection must KEEP that selection,
    // otherwise the menu's Delete would silently drop to a single clip.
    if (clip && onSelectClip && !selectedClipIds.includes(clip.id)) onSelectClip(track.id, clip.id, false);
    setClipMenu({ clipId: clip ? clip.id : null, x: e.clientX, y: e.clientY });
  };
  // Right-click on empty lane space: offer Paste so a copied clip can be dropped
  // where there is no clip to right-click on.
  const openLaneMenu = (e) => {
    if (tool !== "select" || p.autoOn) return;
    if (!clipEditable && !onHeaderMenu) return;
    if (e.target.closest("[data-clip-hit]")) return; // the clip's own handler owns this
    openClipMenu(e, null);
  };
  // Recomputed per menu open (cheap, and track names/kinds change under the user).
  const copyTargets = (clipMenu && DAW.copyToTrackTargets) ? DAW.copyToTrackTargets(track.id) : [];
  const clipMenuItems = (clip) => {
    if (!clip) return [
      { label: "Paste at playhead", hint: "Ctrl+V", disabled: !DAW._clipboard,
        onClick: () => onPasteClip && onPasteClip(track.id, DAW.getPlayhead()) },
    ];
    // Split at the right-click point (Split tool is also on shortcut C); Join merges
    // with the adjacent clip (Join tool on J) — next if there is one, else previous.
    // With 2+ clips selected the single-clip actions (Copy/Duplicate/Split/Join) still act
    // on the right-clicked clip only; Delete acts on the whole selection, so it says so.
    const groupN = selectedClipIds.includes(clip.id) ? selectedClipIds.length : 1;
    // Phase 6 Stage 5-B (방안 B, v1.34.2) — "Recording Offset Cal.": fold this take's manual
    // alignment into the GLOBAL Recording offset so future takes land pre-aligned. shiftMs =
    // (start - recordedStart)*1000 is the user's own movement (negative = pulled earlier), and
    // is what the menu shows. The new offset re-bases off THIS take's RECORD-TIME offset
    // (recordedOffsetMs), NOT the current global offset — otherwise re-calibrating a moved take
    // compounds the value (110 + 90 → 200 instead of 10 + 90 → 100). Recording offset is
    // positive-pulls-earlier, so new = recordedOffsetMs − shiftMs. Clamped to the Settings
    // field's −100..+500, Auto cleared (manual override wins). curOff is only the modal's "prev".
    const OFF_MS_KEY = "focusdaw-record-offset-ms", OFF_AUTO_KEY = "focusdaw-record-offset-auto";
    const shiftMs = Number.isFinite(clip.recordedStart) ? Math.round((clip.start - clip.recordedStart) * 1000) : 0;
    const canCal = Number.isFinite(clip.recordedStart) && Math.abs(shiftMs) >= 1;
    const curOff = Number(localStorage.getItem(OFF_MS_KEY)) || 0;      // current global (modal "prev")
    const recOff = Number.isFinite(clip.recordedOffsetMs) ? clip.recordedOffsetMs : 0; // record-time offset
    const newOff = Math.max(-100, Math.min(500, recOff - shiftMs));
    // v2.0.0 — Pitch Editor entry point. The clip's right-click menu (not a track-header
    // button) because pitch editing targets ONE CLIP, and because the 244px header has no
    // horizontal slack left (the vocal-strip FX control had to shrink to an icon for exactly
    // this reason — see the header row below).
    // v2.6.0 — Audio In ONLY. Bounce tracks used to qualify, but pitch editing is meant for a
    // recorded vocal take, so offering it on a bounce blurred what the feature is for (user
    // decision). ⚠️ This does NOT undo v2.5.1 — that fix seeded `_rawBuffers` on bounce tracks
    // and unblocked THREE things: Pitch Editor, Analyze and De-noise. The latter two still run
    // on bounce tracks from the vocal strip, so the seeding stays load-bearing.
    // To pitch-edit imported audio: convert the file track to a bounce (v2.6.0 track menu),
    // copy its clip onto an Audio In track, and edit it there.
    const canPitchEdit = track.kind === "audioIn"
      && !!(window.electronAPI && window.electronAPI.openPitchEditor);
    return [
      { label: groupN > 1 ? `Deselect (${groupN} selected)` : "Deselect", hint: "Esc",
        onClick: () => onDeselectClip && onDeselectClip() },
      ...(canPitchEdit ? [
        { sep: true },
        { label: "Pitch Editor...",
          onClick: () => window.electronAPI.openPitchEditor(track.id, clip.id) },
      ] : []),
      // Copy this clip into another clip-editable track, at the same timeline position.
      // Listed inline rather than in a submenu: a project has a handful of Audio In / bounce
      // tracks, and the menu has no submenu machinery to justify building for that.
      // The engine already carried source metadata + raw audio across for paste (pasteClip);
      // what was missing was only a way to NAME the destination — Ctrl+V always resolves back
      // to the track the copied clip came from, and an empty track has no clip to click.
      ...(copyTargets.length && onCopyClipToTrack ? [
        { sep: true },
        { heading: true, label: "Copy to track" },
        ...copyTargets.map((d) => ({
          label: d.name || "(unnamed)",
          hint: d.kind === "bounce" ? "BOUNCE" : "AUDIO IN",
          title: `Copy this clip to "${d.name}" at the same position`,
          onClick: () => onCopyClipToTrack(track.id, clip.id, d.id),
        })),
      ] : []),
      ...(canCal ? [
        { sep: true },
        { label: (
            <span style={{ display: "flex", flexDirection: "column", lineHeight: 1.3 }}>
              <span>Recording Offset Cal.</span>
              {/* User's own movement only (matches the clip badge), not the combined result. */}
              <span className="mono" style={{ fontSize: 10.5, color: "var(--cream-2)" }}>{`moved ${shiftMs > 0 ? "+" : ""}${shiftMs}ms`}</span>
            </span>
          ),
          onClick: () => {
            localStorage.setItem(OFF_MS_KEY, String(newOff));
            localStorage.setItem(OFF_AUTO_KEY, "0"); // manual value overrides Auto
            setCalResult({ prev: curOff, next: newOff, recOff, moveMs: -shiftMs });
          } },
      ] : []),
      { sep: true },
      { label: "Copy", hint: "Ctrl+C", onClick: () => onCopyClip && onCopyClip(track.id, clip.id) },
      { label: "Paste at playhead", hint: "Ctrl+V", disabled: !DAW._clipboard,
        onClick: () => onPasteClip && onPasteClip(track.id, DAW.getPlayhead()) },
      { label: "Duplicate", hint: "Ctrl+D", onClick: () => onDuplicateClip && onDuplicateClip(track.id, clip.id) },
      { sep: true },
      // Split/Join do NOT act immediately — they switch to the scissors/join tool
      // (same as the C/J shortcuts). The menu closes and the cursor changes; the user
      // then clicks the clip to split (at click point) or join (with adjacent clip).
      { label: "Split", hint: "C", onClick: () => onSetTool && onSetTool("scissors") },
      // v1.37.3 — Join and Consolidate were one operation under two names (Join fell back to
      // consolidating whenever the pieces were not source-contiguous), which is exactly the
      // distinction a user cannot see. Now one command: with 2+ clips selected it merges them
      // immediately; otherwise it arms the merge tool so a click merges a clip with its
      // neighbour. The engine picks heal-vs-render, so both routes behave identically.
      { label: groupN > 1 ? `Merge ${groupN} clips` : "Merge Clips", hint: "J",
        title: groupN > 1
          ? "Merge the selected clips into one."
          : "Click a clip to merge it with its neighbour, or Ctrl+click several clips first.",
        onClick: () => {
          if (groupN > 1 && onConsolidateClips) onConsolidateClips(track.id, selectedClipIds);
          else if (onSetTool) onSetTool("join");
        } },
      { sep: true },
      { label: groupN > 1 ? `Delete ${groupN} clips` : "Delete", hint: "Del", icon: "trash",
        onClick: () => onDeleteClip && onDeleteClip(track.id, clip.id) },
    ];
  };
  const startClipDrag = (e, clip, mode) => {
    if (!clipEditable) return;
    if (e.button !== 0) return; // right/middle press must not start a drag — only the context menu
    e.stopPropagation(); e.preventDefault();
    const additive = e.ctrlKey || e.metaKey;
    // Ctrl+click toggles membership and never starts a drag — a toggle that also dragged
    // would move a group the user was still assembling.
    if (additive && mode === "move") { if (onSelectClip) onSelectClip(track.id, clip.id, true); return; }
    // Plain-press on a clip already in a multi-selection keeps the selection and drags the
    // GROUP (standard DAW behaviour). Pressing an unselected clip replaces the selection.
    // Trim handles always act on their own clip.
    const inSel = selectedClipIds.includes(clip.id);
    const groupIds = (mode === "move" && inSel && selectedClipIds.length > 1) ? selectedClipIds.slice() : null;
    if (!groupIds && onSelectClip) onSelectClip(track.id, clip.id, false);
    const startX = e.clientX, startY = e.clientY;
    const gainH = Math.max(1, laneH - 4);            // clip box inner height (top:2 bottom:2)
    const origGain = (clip.gain == null ? 1 : clip.gain);
    const d = { clipId: clip.id, mode, startX, moved: false, groupIds, groupDelta: 0,
      origStart: clip.start, origEnd: clip.end,
      ghostStart: clip.start, ghostEnd: clip.end,
      origGain, ghostGain: origGain };
    clipDrag.current = d; bumpDrag((n) => n + 1);
    const move = (ev) => {
      if (mode === "gain") {
        // Vertical drag, cut-only: down reduces gain (top = 0 dB = unity, bottom = mute).
        const dy = ev.clientY - startY;
        if (Math.abs(dy) > 2) d.moved = true;
        d.ghostGain = Math.max(0, Math.min(1, origGain - dy / gainH));
        bumpDrag((n) => n + 1);
        return;
      }
      const dsec = ((ev.clientX - startX) / laneW) * DAW.duration;
      if (Math.abs(ev.clientX - startX) > 2) d.moved = true;
      const len = d.origEnd - d.origStart;
      if (mode === "move" && groupIds) {
        // Rigid group: one shared delta. Preview the RESOLVED drop position so the group can
        // jump a neighbour (before A / after D) live, exactly like a single clip — null (no
        // side fits) pins back to origin. (Nudge still butts via _clampGroupDelta.)
        const r = DAW._resolveGroupDelta ? DAW._resolveGroupDelta(track, groupIds, dsec) : dsec;
        d.groupDelta = (r == null) ? 0 : r;
        d.ghostStart = d.origStart + d.groupDelta; d.ghostEnd = d.ghostStart + len;
      }
      else if (mode === "move") {
        // Preview the RESOLVED drop position live: directional snap (before/after the
        // overlapped clip) or, if blocked both sides, pin back to the origin so the user
        // sees "it won't fit here" before releasing.
        const raw = Math.max(0, d.origStart + dsec);
        let ns = raw;
        if (DAW._resolveMovePosition) {
          const r = DAW._resolveMovePosition(track, clip.id, raw, len);
          ns = (r == null) ? d.origStart : r;
        }
        d.ghostStart = ns; d.ghostEnd = ns + len;
      }
      else if (mode === "trimStart") { d.ghostStart = Math.min(Math.max(0, d.origStart + dsec), d.origEnd - 0.02); }
      else if (mode === "trimEnd") { d.ghostEnd = Math.max(d.origStart + 0.02, d.origEnd + dsec); }
      bumpDrag((n) => n + 1);
    };
    const up = () => {
      window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up);
      const dd = clipDrag.current; clipDrag.current = null; bumpDrag((n) => n + 1);
      if (!dd) return;
      if (!dd.moved) {
        // Pure click on a member of a multi-selection = collapse to just that clip.
        if (dd.groupIds && onSelectClip) onSelectClip(track.id, clip.id, false);
        return;
      }
      if (mode === "gain") {
        if (Math.abs(dd.ghostGain - dd.origGain) > 1e-4 && onSetClipGain) onSetClipGain(track.id, clip.id, dd.ghostGain);
      }
      else if (mode === "move" && dd.groupIds) {
        if (Math.abs(dd.groupDelta) > 1e-6 && onMoveClips) onMoveClips(track.id, dd.groupIds, dd.groupDelta);
      }
      else if (mode === "move" && Math.abs(dd.ghostStart - dd.origStart) > 1e-3 && onMoveClip) onMoveClip(track.id, clip.id, dd.ghostStart);
      else if (mode === "trimStart" && Math.abs(dd.ghostStart - dd.origStart) > 1e-3 && onTrimStart) onTrimStart(track.id, clip.id, dd.ghostStart);
      else if (mode === "trimEnd" && Math.abs(dd.ghostEnd - dd.origEnd) > 1e-3 && onTrimEnd) onTrimEnd(track.id, clip.id, dd.ghostEnd);
    };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
  };

  // Stage 3: one Audio In track can hold several Takes, but only the SELECTED take's clips
  // are live (baked/played/exported), so the main lane shows just those — alternate takes
  // don't stack as overlapping ghost clips; they live in the take lanes below.
  //
  // v1.46.0 — the selection is per Take Group (per clip/region), read straight from the
  // engine so the main lane draws exactly the lanes marked active in getTakeLanes and exactly
  // what plays/exports. Previously this read the single track-wide activeTakeId, which both
  // hid the other clips' takes and disagreed with a swipe comp. A track with no takes
  // (file/bounce/legacy) gets null → every clip renders, as before.
  const selectedTakeIds = (track.takes && track.takes.length && DAW.getSelectedTakeIds)
    ? DAW.getSelectedTakeIds(track.id) : null;
  const isActiveClip = (c) => !c.takeId || !selectedTakeIds || selectedTakeIds.has(c.takeId);
  const activeClips = (track.clips || []).filter(isActiveClip);
  // The clips the user can actually SEE, in timeline order. The render skips
  // zero-duration placeholders, so the scissors/join tools must ignore them too —
  // otherwise they can be picked as a join partner or shift the neighbour lookup.
  const visibleClips = () => activeClips
    .filter(c => (c.end - c.start) > 0)
    .sort((a, b) => a.start - b.start);
  // The pair a join click would merge: this clip + its NEXT visible neighbour (or the
  // previous one for the last clip). The hover highlight and the click both go through
  // here, so what is highlighted is always exactly what gets joined.
  const joinPairForClip = (clipId) => {
    const vis = visibleClips();
    const i = vis.findIndex(c => c.id === clipId);
    if (i < 0) return null;
    if (i < vis.length - 1) return [vis[i], vis[i + 1]];
    if (i > 0) return [vis[i - 1], vis[i]];
    return null; // only one clip on the track — nothing to join with
  };
  const clipAtSec = (sec) => visibleClips().find(c => sec >= c.start && sec < c.end) || null;

  // v2.13.5 — the Split (C) / Join (J) tools act on clip-editable tracks only, like move,
  // trim and the clip menu. On a plain file track they fall back to a normal seek click.
  const clipTool = clipEditable && (tool === 'scissors' || tool === 'join') ? tool : null;
  const laneMouseMove = (e) => {
    if (!clipTool) { setHoveredClipId(null); return; }
    const r = e.currentTarget.getBoundingClientRect();
    const sec = ((e.clientX - r.left) / laneW) * DAW.duration;
    const clip = clipAtSec(sec);
    setHoveredClipId(clip ? clip.id : null);
  };

  const laneClick = (e) => {
    if (e.target.closest("svg")) return;
    const r = e.currentTarget.getBoundingClientRect();
    const sec = ((e.clientX - r.left) / laneW) * DAW.duration;

    if (clipTool === 'scissors') {
      const clip = clipAtSec(sec);
      if (clip) onSplit(track.id, clip.id, sec);
      return;
    }
    if (clipTool === 'join') {
      const clip = clipAtSec(sec);
      const pair = clip ? joinPairForClip(clip.id) : null;   // same helper as the highlight
      if (pair && onJoin) onJoin(track.id, pair[0].id, pair[1].id);
      return;
    }
    onSeek(sec);
  };

  const toolCursor = clipTool === 'scissors' ? 'crosshair' : clipTool === 'join' ? 'cell' : 'text';

  return (
    <React.Fragment>
    <div style={{ display: "flex", minWidth: "min-content" }}>
      <TrackHeader track={track} idx={idx} playbackLevel={playbackLevel} inputLevel={inputLevel} inputGr={inputGr} recordingActive={recordingActive} onParam={onParam} onRemove={onRemove} laneH={laneH} sizeLaneH={sizeLaneH} onFocusFx={onFocusFx} selected={selected} onSelect={onSelect} indent={headerIndent} onMuteAllFiles={onMuteAllFiles} onRename={onRename} onHeaderMenu={onHeaderMenu} />
      <div onMouseDown={(e) => { if (e.button !== 0) return; if (onSelect) onSelect(e); if (!(e.ctrlKey || e.metaKey || e.shiftKey)) laneClick(e); }}
        onContextMenu={openLaneMenu} onMouseMove={laneMouseMove} onMouseLeave={() => setHoveredClipId(null)}
        style={{ position: "relative", width: laneW, height: laneH,
          background: track.kind === "audioIn"
            ? "linear-gradient(90deg,color-mix(in srgb,var(--blue) 8%,transparent),transparent 42%)"
            : selected
            ? "linear-gradient(90deg, color-mix(in srgb,var(--amber) 8%,transparent), transparent 38%)"
            : idx % 2 ? "rgba(255,255,255,.012)" : "transparent",
          // isolate: make the lane its own stacking context so the absolutely-positioned playhead
          // (and any overlay) can never paint above the sibling sticky TrackHeader when it scrolls
          // left of the viewport (seek-back + time zoom-in). Header (zIndex 6) sits above the lane.
          isolation: "isolate",
          borderBottom: "1px solid var(--line)", overflow: "hidden", cursor: toolCursor }}>
        <TimeGrid pxPerSec={pxPerSec} height={laneH} />
        <Waveform track={track} clips={activeClips} pxPerSec={pxPerSec} ampZoom={ampZoom} height={laneH} volume={track.params.volume} waveView={waveView} />
        {p.autoOn && <AutomationOverlay track={track} pxPerSec={pxPerSec} height={laneH} onBeforeChange={onBeforeChange} />}
        {/* Take Lanes expander — only when this Audio In track actually holds Takes. The lane's
            own overflow:hidden traps position:sticky inside it, so instead we pin the badge to
            the viewport's left edge (just right of the sticky header) by absolute-positioning it
            at the current horizontal scroll offset: viewport-x = HEADER_W + 6, independent of
            scroll (lane-x scrollLeft maps to just past the header). Keeps it visible zoomed in. */}
        {takeLanes.length > 0 && (
          <button type="button"
            // Stop mousedown from bubbling to the lane div, whose onMouseDown seeks (laneClick →
            // onSeek) + selects the track. The button's own toggle is on onClick, and click fires
            // AFTER mousedown, so stopPropagation on onClick can't cancel the already-bubbled seek
            // — the guard must be on mousedown. Without it, tapping the take badge jumped the play bar.
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); setTakesOpen(o => !o); }}
            title={takesOpen ? "Hide take lanes" : "Show take lanes"}
            style={{ position: "absolute", left: viewScrollLeft + 6, top: 6, zIndex: 7,
              display: "inline-flex", alignItems: "center", gap: 4, height: 18, padding: "0 7px",
              borderRadius: 9, border: "1px solid color-mix(in srgb,var(--amber) 35%,transparent)", cursor: "pointer",
              background: "color-mix(in srgb, var(--surface2) 82%, var(--amber) 18%)",
              color: "var(--amber)", fontSize: 9.5, fontWeight: 700, whiteSpace: "nowrap" }}>
            <span style={{ transition: "transform .16s", transform: takesOpen ? "rotate(0deg)" : "rotate(-90deg)" }}>▾</span>
            {takeLanes[0].groupCount > 1
              ? `${takeLanes[0].groupCount} clips · ${takeLanes.length} takes`
              : `${takeLanes.length} take${takeLanes.length > 1 ? "s" : ""}`}
          </button>
        )}
        {/* scissors hover highlight */}
        {hoveredClipId && tool === 'scissors' && (() => {
          const clip = track.clips.find(c => c.id === hoveredClipId);
          if (!clip) return null;
          return <div style={{ position: "absolute", top: 0, bottom: 0,
            left: clip.start * pxPerSec, width: (clip.end - clip.start) * pxPerSec,
            background: "color-mix(in srgb,var(--amber) 7%,transparent)", border: "1px solid color-mix(in srgb,var(--amber) 30%,transparent)",
            pointerEvents: "none" }} />;
        })()}
        {/* join hover highlight */}
        {hoveredClipId && tool === 'join' && (() => {
          const pair = joinPairForClip(hoveredClipId);
          if (!pair) return null;
          const [clipA, clipB] = pair;
          const x1 = Math.min(clipA.start, clipB.start) * pxPerSec;
          const x2 = Math.max(clipA.end, clipB.end) * pxPerSec;
          return <div style={{ position: "absolute", top: 0, bottom: 0,
            left: x1, width: x2 - x1,
            background: "rgba(159,191,122,.07)", border: "1px solid rgba(159,191,122,.3)",
            pointerEvents: "none" }} />;
        })()}
        {/* Clip boundaries for the scissors/join tools. The draggable rects below exist
            only in select mode, so without this the user has NO way to see where a clip
            actually starts/ends while splitting or joining — and since v1.21.8 a clip
            joined across a gap carries that silence INSIDE one clip, which looks exactly
            like two clips. Read-only (pointerEvents:none) so the lane still receives the
            split/join clicks. */}
        {clipEditable && (tool === "scissors" || tool === "join") && !p.autoOn && activeClips.map((clip) => {
          if ((clip.end - clip.start) <= 0) return null;
          return <div key={`bound-${clip.id}`} style={{ position: "absolute", top: 2, bottom: 2,
            left: clip.start * pxPerSec, width: Math.max(2, (clip.end - clip.start) * pxPerSec),
            boxSizing: "border-box", borderRadius: 4, border: "1px dashed rgba(255,255,255,.34)",
            pointerEvents: "none", zIndex: 5 }} />;
        })}
        {/* Phase 5 clip-editing overlay: draggable clip bodies + trim handles.
            Only on editable (Audio In / Bounce) tracks, in select mode, when not
            editing automation. Clip rects cover only clip ranges, so lane gaps
            remain click-to-seek. */}
        {clipEditable && tool === "select" && !p.autoOn && activeClips.map((clip) => {
          const cd = clipDrag.current;
          const dr = cd && cd.clipId === clip.id ? cd : null;
          // During a rigid group drag every OTHER selected clip ghosts by the same delta.
          const groupDr = !dr && cd && cd.groupIds && cd.groupIds.includes(clip.id) ? cd : null;
          // Arrow-key nudge ghost: uncommitted offset held while the key is down.
          const nd = !dr && !groupDr && nudge && nudge.clipIds.includes(clip.id) ? nudge.delta : 0;
          const s = dr ? dr.ghostStart : groupDr ? clip.start + groupDr.groupDelta : clip.start + nd;
          const en = dr ? dr.ghostEnd : groupDr ? clip.end + groupDr.groupDelta : clip.end + nd;
          const left = s * pxPerSec;
          const width = Math.max(2, (en - s) * pxPerSec);
          const sel = selectedClipIds.length ? selectedClipIds.includes(clip.id) : selectedClipId === clip.id;
          const dragging = !!(dr || groupDr);
          const moving = dragging || nd !== 0;   // uncommitted move in progress
          if ((clip.end - clip.start) <= 0) return null; // skip empty placeholder clip
          return (
            <div key={clip.id} title="Drag to move · Ctrl+click to multi-select · drag edges to trim · right-click for actions"
              data-clip-hit="1"
              onMouseDown={(e) => startClipDrag(e, clip, "move")}
              onContextMenu={(e) => openClipMenu(e, clip)}
              style={{ position: "absolute", top: 2, bottom: 2, left, width,
                boxSizing: "border-box", borderRadius: 4, cursor: "grab", zIndex: 6,
                border: sel ? "1.5px solid var(--amber)" : "1px solid rgba(255,255,255,.16)",
                background: moving ? "color-mix(in srgb,var(--amber) 14%,transparent)" : sel ? "color-mix(in srgb,var(--amber) 6%,transparent)" : "transparent",
                boxShadow: sel ? "0 0 0 1px color-mix(in srgb,var(--amber) 25%,transparent) inset" : "none" }}>
              <div onMouseDown={(e) => startClipDrag(e, clip, "trimStart")}
                style={{ position: "absolute", left: -1, top: 0, bottom: 0, width: 8, cursor: "ew-resize",
                  borderLeft: sel ? "2px solid var(--amber)" : "2px solid transparent" }} />
              <div onMouseDown={(e) => startClipDrag(e, clip, "trimEnd")}
                style={{ position: "absolute", right: -1, top: 0, bottom: 0, width: 8, cursor: "ew-resize",
                  borderRight: sel ? "2px solid var(--amber)" : "2px solid transparent" }} />
              {/* Clip-volume line (cut-only). Grab and drag DOWN to lower this clip's volume;
                  top = 0 dB (unity), bottom = mute. Static clip.gain baked into the buffer —
                  separate from track volume (output) and track automation. Shown on the selected
                  clip and on any already-reduced clip; inset past the trim handles. */}
              {width >= 24 && (() => {
                const gainDragging = dr && dr.mode === "gain";
                const gv = gainDragging ? dr.ghostGain : (clip.gain == null ? 1 : clip.gain);
                if (!(sel || gainDragging || gv < 0.999)) return null;
                const topPct = Math.max(0, Math.min(1, 1 - gv)) * 100;
                const active = sel || gainDragging;
                const dbLabel = gv <= 1e-4 ? "−∞ dB" : `${(20 * Math.log10(gv)).toFixed(1)} dB`;
                return (
                  <React.Fragment>
                    <div title="Drag down to lower this clip's volume (cut-only, 0 dB at top)"
                      onMouseDown={(e) => startClipDrag(e, clip, "gain")}
                      style={{ position: "absolute", left: 8, right: 8, top: `${topPct}%`,
                        height: 8, transform: "translateY(-4px)", cursor: "ns-resize", zIndex: 7 }}>
                      <div style={{ position: "absolute", left: 0, right: 0, top: 3, height: 2, borderRadius: 2,
                        background: active ? "var(--amber)" : "color-mix(in srgb,var(--amber) 45%,transparent)",
                        boxShadow: active ? "0 0 4px color-mix(in srgb,var(--amber) 55%,transparent)" : "none", pointerEvents: "none" }} />
                    </div>
                    {gainDragging && (
                      <span className="mono" style={{ position: "absolute", right: 4, top: `${topPct}%`,
                        transform: "translateY(-50%)", fontSize: 9.5, fontWeight: 700, color: "var(--amber)",
                        background: "rgba(0,0,0,.55)", padding: "0 3px", borderRadius: 3, pointerEvents: "none", zIndex: 8 }}>
                        {dbLabel}
                      </span>
                    )}
                  </React.Fragment>
                );
              })()}
              {/* Selected clip: start time top-left, end time bottom-right. Reads the ghost
                  position, so the numbers track a drag/nudge live. */}
              {sel && (
                <span className="mono" style={{ ...CLIP_TIME_STYLE, top: 2, left: 4 }}>{fmtClipTime(s)}</span>
              )}
              {sel && (
                <span className="mono" style={{ ...CLIP_TIME_STYLE, bottom: 2, right: 4 }}>{fmtClipTime(en)}</span>
              )}
              {/* Under the start time on the selected clip, show which Take is playing here and
                  how many alternatives THIS CLIP has ("Take B · 2/4"). v1.46.0: the count is the
                  clip's own Take Group, not the track total — with several recorded spots the
                  track total said nothing about the choices available here. Shifts right of the
                  moving spinner (top:15,left:4) so both are readable during a drag. */}
              {sel && clip.takeId && (() => {
                const lane = takeLanes.find((l) => l.id === clip.takeId);
                if (!lane) return null;
                const peers = takeLanes.filter((l) => l.groupIndex === lane.groupIndex);
                const pos = peers.findIndex((l) => l.id === lane.id) + 1;
                return <span className="mono" style={{ ...CLIP_TIME_STYLE, top: 15, left: moving ? 18 : 4,
                  color: "var(--amber)", opacity: .85 }}>
                  {peers.length > 1 ? `${lane.name} · ${pos}/${peers.length}` : lane.name}
                </span>;
              })()}
              {/* Phase 6 Stage 5 (방안 B) — how far this take has been nudged from where it was
                  recorded. Reads the live ghost start `s`, so the number tracks a drag in real
                  time: align the take by ear against the backing, then read the shift. Sign
                  convention (user, v1.34.1): pulling the clip EARLIER (left) reads NEGATIVE —
                  i.e. the raw timeline delta (s - recordedStart). Right-click ▸ Recording
                  Offset Cal. bakes this into the global Recording offset. Hidden when unmoved
                  (<0.5 ms) or on derived clips (recordedStart == null). */}
              {sel && Number.isFinite(clip.recordedStart) && Math.abs(s - clip.recordedStart) >= 0.0005 && (() => {
                const shiftMs = Math.round((s - clip.recordedStart) * 1000); // <0 = pulled earlier
                return <span className="mono"
                  title={`Shifted ${shiftMs > 0 ? "+" : ""}${shiftMs} ms from where it was recorded (negative = pulled earlier).\nRight-click ▸ Recording Offset Cal. to fold this into the global Recording offset.`}
                  style={{ ...CLIP_TIME_STYLE, bottom: 2, left: 4, color: "var(--cream)", opacity: .9 }}>
                  {`off ${shiftMs > 0 ? "+" : ""}${shiftMs}ms`}
                </span>;
              })()}
              {/* Move in progress (drag or held arrow key): the engine re-bake is deferred
                  to the commit, so this marks "position not written yet". */}
              {sel && moving && (
                <span title="Moving…" style={{ position: "absolute", top: 15, left: 4,
                  width: 9, height: 9, borderRadius: "50%", boxSizing: "border-box",
                  border: "1.5px solid var(--amber-soft)", borderTopColor: "var(--amber)",
                  animation: "spin .7s linear infinite", pointerEvents: "none", zIndex: 2 }} />
              )}
            </div>
          );
        })}
        {clipMenu && (() => {
          const clip = clipMenu.clipId ? (track.clips || []).find((c) => c.id === clipMenu.clipId) : null;
          if (clipMenu.clipId && !clip) return null; // clip vanished (deleted/undo) — drop the menu
          return <ClipContextMenu x={clipMenu.x} y={clipMenu.y} items={clipMenuItems(clip)}
            hint={clip ? "Drag to move · drag edges to trim\nCtrl+click clips to select several · ←/→ nudges\nEsc or click away to deselect" : null}
            onClose={closeClipMenu} />;
        })()}
        {calResult && <RecordingOffsetCalModal prev={calResult.prev} next={calResult.next}
          recOff={calResult.recOff} moveMs={calResult.moveMs} onClose={() => setCalResult(null)} />}
        {countIn && (
          <div style={{ position: "absolute", top: 0, bottom: 0, left: countIn.atSec * pxPerSec,
            pointerEvents: "none", zIndex: 11 }}>
            {/* punch marker line + countdown badge at the record start position */}
            <div style={{ position: "absolute", top: 0, bottom: 0, left: 0, width: 2,
              background: "var(--red)", boxShadow: "0 0 8px rgba(223,91,82,.8)" }} />
            <div className="record-blink" style={{ position: "absolute", top: 6, left: 5,
              display: "inline-flex", alignItems: "center", gap: 5, padding: "3px 9px", borderRadius: 999,
              background: "rgba(20,14,6,.9)", border: "1px solid var(--amber)", whiteSpace: "nowrap",
              boxShadow: "0 0 14px var(--amber-soft)" }}>
              <span style={{ width: 8, height: 8, borderRadius: "50%", background: "var(--red)" }} />
              <span style={{ fontSize: 9, letterSpacing: ".12em", color: "var(--cream-2)" }}>
                {countIn.kind === "preroll" ? "PRE-ROLL" : "COUNT-IN"}
              </span>
              <span className="mono" style={{ fontSize: 13, fontWeight: 700, color: "var(--amber)" }}>{countIn.label}</span>
            </div>
          </div>
        )}
        {/* Loop recording (Loop-Punch Comp / loop-Take): show which Take is being captured NOW,
            anchored just RIGHT of the Repeat region's right edge — but flipped to inside the region
            when there is no room on the right (region at the project end), so it is never clipped by
            the lane's overflow:hidden (v1.36.2 right-align → v1.36.4 edge flip). The pass index comes
            from elapsed recording time (live peaks) ÷ pass length; takeBase aligns the letter with
            the final Take Lane numbering (v1.36.1). */}
        {(() => {
          const rLoop = track.recording && track._recordLoop && track._recordLoop.end > track._recordLoop.start
            ? track._recordLoop : null;
          const lp = rLoop && Array.isArray(track._recordingPeaks) ? track._recordingPeaks : null;
          if (!rLoop || !lp || lp.length < 3) return null;
          const sr = track._recordingSampleRate || 44100;
          const elapsed = (lp[(Math.floor(lp.length / 3) - 1) * 3] || 0) / sr;
          const passDur = Math.max(0.05, rLoop.end - rLoop.start);
          const idx = (rLoop.takeBase || 0) + Math.max(0, Math.floor(elapsed / passDur));
          const letter = (n => { let x = Math.max(0, n | 0), s = ""; do { s = String.fromCharCode(65 + (x % 26)) + s; x = Math.floor(x / 26) - 1; } while (x >= 0); return s; })(idx);
          // Place the badge just right of the region. But the lane is width=laneW + overflow:hidden,
          // so when the region sits at the project end (regionRight ≈ laneW) the badge would fall
          // past the edge and be CLIPPED — invisible (v1.36.3 stopped growing duration during loop
          // recording, so there is no longer spare room out there). If it would not fit on the
          // right, flip it to right-align at the region's right edge (extending left, inside), which
          // is always within laneW and therefore visible.
          const regionRightPx = rLoop.end * pxPerSec;
          const EST_W = 124; // approx badge width + margin; generous so we flip before clipping
          const fitsRight = regionRightPx + 6 + EST_W <= laneW;
          const posStyle = fitsRight
            ? { left: regionRightPx + 6 }
            : { left: Math.max(0, regionRightPx - 5), transform: "translateX(-100%)" };
          return (
            <div style={{ position: "absolute", top: 6, ...posStyle,
              pointerEvents: "none", zIndex: 11 }}>
              <div className="record-blink" style={{ display: "inline-flex", alignItems: "center", gap: 5,
                padding: "3px 9px", borderRadius: 999, background: "rgba(20,14,6,.9)", border: "1px solid var(--red)",
                whiteSpace: "nowrap", boxShadow: "0 0 12px rgba(223,91,82,.5)" }}>
                <span style={{ width: 8, height: 8, borderRadius: "50%", background: "var(--red)" }} />
                <span style={{ fontSize: 9, letterSpacing: ".1em", color: "var(--cream-2)" }}>REC</span>
                <span className="mono" style={{ fontSize: 12, fontWeight: 700, color: "var(--amber)" }}>{"Take " + letter}</span>
              </div>
            </div>
          );
        })()}
        <div style={{ position: "absolute", top: 0, bottom: 0, left: phx, width: 1.5, background: "var(--cream)", boxShadow: "0 0 6px rgba(239,230,212,.6)", pointerEvents: "none", zIndex: 10 }} />
      </div>
    </div>
    {/* v1.46.0 — lanes arrive grouped per clip/region. When the track has more than one
        group, head each group with its clip number and time span so it is obvious that the
        takes below belong to THAT clip and are chosen independently of the others. */}
    {takesOpen && takeLanes.map((tk, i) => (
      <React.Fragment key={tk.id}>
        {tk.groupCount > 1 && (i === 0 || takeLanes[i - 1].groupIndex !== tk.groupIndex) && (
          <div style={{ display: "flex", minWidth: "min-content" }}>
            <div style={{ width: HEADER_W, flex: `0 0 ${HEADER_W}px`, position: "sticky", left: 0, zIndex: 7,
              display: "flex", alignItems: "center", gap: 6, padding: "3px 10px 3px 26px",
              background: "var(--surface2)", borderRight: "1px solid var(--line-strong)",
              fontSize: 9.5, fontWeight: 700, letterSpacing: ".04em", color: "var(--amber)" }}>
              {`CLIP ${tk.groupIndex + 1}`}
              <span style={{ color: "var(--muted)", fontWeight: 600 }}>
                {`${tk.groupSize} take${tk.groupSize > 1 ? "s" : ""}`}
              </span>
            </div>
            <div style={{ width: laneW, background: "var(--surface2)", display: "flex", alignItems: "center",
              padding: "1px 10px", fontSize: 9.5, color: "var(--muted)" }}>
              {`${fmtClipTime(tk.groupStart)} – ${fmtClipTime(tk.groupEnd)}`}
            </div>
          </div>
        )}
        <TakeLaneRow take={tk} trackId={track.id} laneW={laneW} laneH={takeLaneH}
          pxPerSec={pxPerSec} ampZoom={ampZoom} waveView={waveView} playhead={playhead}
          comp={comp} compActive={compSplit}
          onActivate={() => { if (!tk.active && onSetActiveTake) onSetActiveTake(track.id, tk.id); }}
          onCompRegion={(start, end) => onSetCompRegion && onSetCompRegion(track.id, start, end, tk.id)}
          onDelete={() => onDeleteTake && onDeleteTake(track.id, tk.id)} />
      </React.Fragment>
    ))}
    {/* Phase 7 Stage 4 — commit the comp. Lives INSIDE the expanded take lanes: it only
        makes sense once the user is actually choosing between takes, and keeping it out of
        the always-visible header stops it being hit by accident. */}
    {takesOpen && takeLanes.length > 0 && (
      <div style={{ display: "flex", minWidth: "min-content" }}>
        <div style={{ width: HEADER_W, flex: `0 0 ${HEADER_W}px`, position: "sticky", left: 0, zIndex: 7,
          display: "flex", gap: 6, padding: "6px 10px 8px 26px", background: "var(--surface2)",
          borderRight: "1px solid var(--line-strong)", borderBottom: "1px solid var(--line-strong)" }}>
          <button type="button"
            onClick={(e) => { e.stopPropagation(); onFlattenComp && onFlattenComp(track.id); }}
            title={`Commit the comp: EACH clip's selected take (plus the shared audio) becomes one clip, and the other takes are dropped.\nUndo restores them, and the recorded WAV files stay on disk.`}
            style={{ flex: 1, height: 22, borderRadius: 6, cursor: "pointer",
              border: "1px solid var(--line-strong)", background: "var(--surface3)",
              color: "var(--cream-2)", fontSize: 10, fontWeight: 700, letterSpacing: ".02em" }}>
            Flatten Comp
          </button>
          {compSplit && (
            <button type="button"
              onClick={(e) => { e.stopPropagation(); onClearComp && onClearComp(track.id); }}
              title="Clear the swiped regions — each clip goes back to playing one whole take."
              style={{ flex: "0 0 auto", height: 22, padding: "0 8px", borderRadius: 6, cursor: "pointer",
                border: "1px solid var(--line-strong)", background: "transparent",
                color: "var(--muted)", fontSize: 10, fontWeight: 700, letterSpacing: ".02em" }}>
              Clear
            </button>
          )}
        </div>
        <div style={{ width: laneW, borderBottom: "1px solid var(--line-strong)",
          background: "var(--surface2)", display: "flex", alignItems: "center",
          padding: "0 12px", fontSize: 9.5, color: "var(--muted)" }}>
          {groupCount > 1
            ? "Each clip picks its own take — click a lane to choose it for THAT clip. Swipe to comp part of a lane in. Flatten commits every clip's choice; Undo restores all takes."
            : (compSplit
              ? "Swipe across a take lane to comp that region in. Flatten commits the comp; Undo restores every take."
              : "Swipe across a take lane to comp part of it in, or click a lane to make it the whole take. Undo restores everything.")}
        </div>
      </div>
    )}
    </React.Fragment>
  );
}

/* ---------- one Take lane (Phase 6 Stage 4) ----------
   Renders an inactive/active Take's waveform on its own row under the track. The Take's
   audio is NOT in the track's baked buffer (only the active one is), so it draws from a
   pseudo-track built on the SOURCE raw buffer + peaks (tk.render) sampled by clip.offset. */
function TakeLaneRow({ take, trackId, laneW, laneH, pxPerSec, ampZoom, waveView = "peak", playhead, comp = null, compActive = false, onActivate, onCompRegion, onDelete }) {
  const phx = (playhead / Math.max(0.001, DAW.duration)) * laneW;
  const active = take.active;
  const laneRef = useRef(null);
  const [swipe, setSwipe] = useState(null); // { a, b } px once dragging, drives the selection rect
  // The timeline sub-regions this take supplies to the comp (comp segments naming it), in px.
  const mineSegs = (compActive && Array.isArray(comp))
    ? comp.filter(s => s.takeId === take.id).map(s => ({ l: s.start * pxPerSec, w: Math.max(1, (s.end - s.start) * pxPerSec) }))
    : null;

  // Swipe = comp a region into this take; a bare click (no drag past threshold) = activate.
  const onDown = (e) => {
    if (e.button !== 0 || !onCompRegion) return;
    const rect = laneRef.current && laneRef.current.getBoundingClientRect();
    if (!rect) return;
    const x0 = e.clientX - rect.left;
    const move = (ev) => {
      const x = ev.clientX - rect.left;
      if (Math.abs(x - x0) >= 4) setSwipe({ a: Math.min(x, x0), b: Math.max(x, x0) });
    };
    const up = (ev) => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      const x = ev.clientX - rect.left;
      setSwipe(null);
      if (Math.abs(x - x0) >= 4) onCompRegion(Math.min(x, x0) / pxPerSec, Math.max(x, x0) / pxPerSec);
      else if (onActivate) onActivate();
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  return (
    <div style={{ display: "flex", minWidth: "min-content" }}>
      <div style={{ width: HEADER_W, flex: `0 0 ${HEADER_W}px`, position: "sticky", left: 0, zIndex: 7,
        height: laneH, padding: "0 10px 0 26px", display: "flex", alignItems: "center", gap: 8,
        background: active ? "color-mix(in srgb, var(--surface2) 80%, var(--amber) 20%)"
                           : "color-mix(in srgb, var(--surface2) 96%, var(--amber) 4%)",
        borderRight: "1px solid var(--line-strong)", borderBottom: "1px solid var(--line)",
        cursor: "pointer" }}
        onClick={onActivate}
        title={active
          ? (take.groupCount > 1 ? "Playing for this clip" : "Active take")
          : (take.groupCount > 1 ? "Click to use this take for this clip" : "Click to make this the active take")}>
        <span style={{ width: 9, height: 9, borderRadius: "50%", flex: "0 0 9px",
          background: active ? "var(--amber)" : "transparent",
          border: active ? "none" : "1.5px solid var(--dim)" }} />
        <span style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 1 }}>
          <span style={{ fontSize: 11, fontWeight: 700, color: active ? "var(--amber)" : "var(--cream-2)" }}>
            {take.name}{take.partial ? " (partial)" : ""}
          </span>
          <span style={{ fontSize: 9, color: "var(--muted)", fontWeight: 600 }}>
            {compActive ? (mineSegs && mineSegs.length ? "in comp — swipe to add" : "swipe to comp in")
                        : (active ? "active" : "click or swipe")}
          </span>
        </span>
        <button type="button" title="Delete this take"
          onClick={(e) => { e.stopPropagation(); onDelete(); }}
          style={{ marginLeft: "auto", width: 20, height: 20, borderRadius: 5, flex: "0 0 20px",
            border: "1px solid var(--line-strong)", background: "transparent", color: "var(--muted)",
            cursor: "pointer", fontSize: 12, lineHeight: 1, display: "grid", placeItems: "center" }}>×</button>
      </div>
      <div ref={laneRef} style={{ position: "relative", width: laneW, height: laneH, overflow: "hidden",
        isolation: "isolate", borderBottom: "1px solid var(--line)",
        cursor: onCompRegion ? "ew-resize" : "pointer",
        background: active ? "color-mix(in srgb,var(--amber) 5%,transparent)" : "rgba(255,255,255,.008)" }}
        onMouseDown={onDown}>
        <TimeGrid pxPerSec={pxPerSec} height={laneH} />
        {take.render && <Waveform track={take.render} clips={take.clips} pxPerSec={pxPerSec}
          ampZoom={ampZoom} height={laneH} volume={1} waveView={waveView} />}
        {/* When a comp is active, dim the whole lane and cut holes over the regions this take
            supplies — those read at full brightness so the comp is visible at a glance. */}
        {compActive
          ? <>
              <div style={{ position: "absolute", inset: 0, background: "rgba(10,14,22,.52)", pointerEvents: "none" }} />
              {mineSegs && mineSegs.map((s, i) => (
                <div key={i} style={{ position: "absolute", top: 0, bottom: 0, left: s.l, width: s.w,
                  background: "color-mix(in srgb,var(--amber) 14%,transparent)", boxShadow: "inset 0 0 0 1px color-mix(in srgb,var(--amber) 55%,transparent)",
                  pointerEvents: "none", zIndex: 4 }} />
              ))}
            </>
          : (!active && <div style={{ position: "absolute", inset: 0, background: "rgba(10,14,22,.34)", pointerEvents: "none" }} />)}
        {swipe && <div style={{ position: "absolute", top: 0, bottom: 0, left: swipe.a, width: Math.max(1, swipe.b - swipe.a),
          background: "color-mix(in srgb,var(--amber) 28%,transparent)", boxShadow: "inset 0 0 0 1px var(--amber)", pointerEvents: "none", zIndex: 6 }} />}
        <div style={{ position: "absolute", top: 0, bottom: 0, left: phx, width: 1.5,
          background: "var(--cream)", opacity: .5, pointerEvents: "none", zIndex: 10 }} />
      </div>
    </div>
  );
}

/* ---------- collapsible file-track group ---------- */
function FileTrackGroupHeader({ tracks, count, collapsed, onToggle, pxPerSec, playhead, stats, selectedCount = 0, onMergeSelected }) {
  const laneW = Math.max(1, DAW.duration * pxPerSec);
  const phx = (playhead / Math.max(0.001, DAW.duration)) * laneW;
  const label = collapsed ? "Expand file tracks" : "Collapse file tracks";
  const rowH = 38;
  const mutedCount = stats && stats.mutedCount || 0;
  const soloCount = stats && stats.soloCount || 0;
  const audibleCount = stats && stats.audibleCount || 0;
  const groupLevel = stats && Number.isFinite(stats.level) ? stats.level : 0;
  const canMerge = selectedCount >= 2;

  return (
    <div style={{ display: "flex", minWidth: "min-content", height: rowH }}>
      <button type="button" onClick={onToggle} aria-expanded={!collapsed} aria-label={label} title={label}
        style={{ width: HEADER_W, flex: `0 0 ${HEADER_W}px`, position: "sticky", left: 0, zIndex: 7,
          height: rowH, padding: "0 12px", display: "flex", alignItems: "center", gap: 9,
          background: "color-mix(in srgb, var(--surface2) 88%, var(--amber) 12%)",
          color: "var(--cream-2)", border: 0, borderRight: "1px solid var(--line-strong)",
          borderBottom: "1px solid var(--line-strong)", cursor: "pointer", textAlign: "left" }}>
        <span aria-hidden="true" style={{ width: 18, height: 18, display: "grid", placeItems: "center",
          color: "var(--amber)", transition: "transform .16s ease",
          transform: collapsed ? "rotate(-90deg)" : "rotate(0deg)" }}>
          <svg viewBox="0 0 20 20" width="15" height="15">
            <path d="M4 7l6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2"
              strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
        <span style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 1 }}>
          <span style={{ fontSize: 11, fontWeight: 750, letterSpacing: ".08em", textTransform: "uppercase" }}>
            File Tracks
          </span>
          <span style={{ fontSize: 9.5, color: "var(--muted)", fontWeight: 600, whiteSpace: "nowrap" }}>
            {count} trk · {audibleCount} active
          </span>
        </span>
        <span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 4 }}>
          {soloCount > 0 && <span title={`${soloCount} soloed file track${soloCount === 1 ? "" : "s"}`}
            style={{ minWidth: 18, height: 17, borderRadius: 4, display: "grid", placeItems: "center",
              background: "var(--amber)", color: "var(--accent-fg)", fontSize: 9, fontWeight: 800 }}>S{soloCount > 1 ? soloCount : ""}</span>}
          {mutedCount > 0 && <span title={`${mutedCount} muted file track${mutedCount === 1 ? "" : "s"}`}
            style={{ minWidth: 18, height: 17, borderRadius: 4, display: "grid", placeItems: "center",
              background: "var(--red)", color: "#fff", fontSize: 9, fontWeight: 800 }}>M{mutedCount > 1 ? mutedCount : ""}</span>}
          <span style={{ fontSize: 9, color: "var(--dim)", letterSpacing: ".04em", textTransform: "uppercase" }}>
            {collapsed ? "Show" : "Hide"}
          </span>
        </span>
      </button>
      <button type="button" onClick={onToggle} aria-label={label} tabIndex={-1}
        style={{ position: "relative", width: laneW, height: rowH, padding: "0 16px",
          display: "flex", alignItems: "center", gap: 9, overflow: "hidden",
          background: "color-mix(in srgb, var(--surface2) 94%, var(--amber) 6%)",
          color: "var(--muted)", border: 0, borderBottom: "1px solid var(--line-strong)",
          cursor: "pointer", textAlign: "left" }}>
        {collapsed && (
          <span aria-hidden="true" style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
            {(tracks || []).filter((track) => !(track.params && track.params.mute)).map((track) => (
              <span key={track.id} style={{ position: "absolute", inset: 0, opacity: .42 }}>
                <Waveform track={track} clips={track.clips} pxPerSec={pxPerSec}
                  ampZoom={1} height={rowH} volume={1} normalizeToPeak={true} />
              </span>
            ))}
          </span>
        )}
        <span style={{ width: 18, height: 14, borderRadius: "3px 3px 2px 2px",
          border: "1px solid var(--amber-deep)", background: "var(--amber-soft)",
          position: "relative", flex: "0 0 auto", zIndex: 2 }}>
          <span style={{ position: "absolute", left: 2, top: -4, width: 8, height: 4,
            borderRadius: "2px 2px 0 0", background: "var(--amber-deep)" }} />
        </span>
        <span style={{ position: "relative", zIndex: 2, fontSize: 10.5, fontWeight: 600,
          padding: "2px 6px", borderRadius: 5,
          background: collapsed ? "color-mix(in srgb, var(--bg2) 78%, transparent)" : "transparent",
          textShadow: collapsed ? "0 1px 3px var(--bg)" : "none" }}>
          {collapsed ? `${count} file ${count === 1 ? "track" : "tracks"} hidden` : "File-based tracks"}
        </span>
        <span style={{ position: "relative", zIndex: 2, display: "flex", alignItems: "center", gap: 6,
          fontSize: 9.5, fontWeight: 650, color: "var(--cream-2)" }}>
          <span style={{ width: 46, height: 6, borderRadius: 999, overflow: "hidden",
            background: "rgba(0,0,0,.32)", border: "1px solid var(--line)" }}>
            <span style={{ display: "block", width: `${Math.max(0, Math.min(1, groupLevel)) * 100}%`,
              height: "100%", borderRadius: 999, background: "var(--green)", boxShadow: "0 0 5px var(--green)" }} />
          </span>
        </span>
        <span onClick={(e) => { e.stopPropagation(); if (canMerge && onMergeSelected) onMergeSelected(); }}
          title={canMerge ? "Merge selected file tracks" : "Select two or more file tracks"}
          aria-disabled={!canMerge}
          // Enabled = a FILLED accent chip; disabled = a quiet outline that melts into the
          // header band. The old pairing (accent text on a translucent accent wash vs --dim
          // text) inverted itself in themes whose accent is close to surface2: in Ocean the
          // enabled chip measured 1.4:1 against the band while the disabled one measured
          // 2.1:1, so the active state looked LESS clickable than the inactive one
          // (사용자 보고, Modern Blue·Ocean). Filling with --amber/--accent-fg makes enabled
          // ≥4.7:1 in all ten themes, several times the disabled contrast.
          style={{ position: "relative", zIndex: 4, marginLeft: "auto", height: 22, padding: "0 9px",
            borderRadius: 6, display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6,
            fontSize: 9.5, fontWeight: 750, letterSpacing: ".04em", textTransform: "uppercase",
            // Longhands, and NO transition: transitioning the `background` shorthand between
            // `transparent` and a var() colour left Chromium stuck on the interpolated (fully
            // transparent) value, so the enabled chip rendered unfilled even though the inline
            // style read var(--amber).
            backgroundColor: canMerge ? "var(--amber)" : "transparent",
            color: canMerge ? "var(--accent-fg)" : "color-mix(in srgb, var(--muted) 70%, var(--cream) 30%)",
            border: "1px solid " + (canMerge ? "var(--amber)" : "color-mix(in srgb, var(--line-strong) 70%, transparent)"),
            boxShadow: canMerge ? "0 0 10px color-mix(in srgb, var(--amber) 40%, transparent)" : "none",
            cursor: canMerge ? "pointer" : "default" }}>
          {selectedCount > 0 && <span className="mono" style={{ fontSize: 9, minWidth: 12, textAlign: "center" }}>
            {selectedCount}
          </span>}
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"
            style={{ flex: "0 0 auto", color: "currentColor" }}>
            <path d="M3 1.8h6.4L13 5.4v8.8H3z" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
            <path d="M9.4 1.8v3.6H13" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
            <path d="M5.3 7.8h5.2M5.3 10.2h5.2" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" opacity=".72" />
          </svg>
          Merge Tracks...
        </span>
        <span style={{ position: "absolute", top: 0, bottom: 0, left: phx, width: 1.5,
          background: "var(--amber)", opacity: .8, pointerEvents: "none", zIndex: 3 }} />
      </button>
    </div>
  );
}

/* ---------- time grid lines ---------- */
function TimeGrid({ pxPerSec, height }) {
  // Sub-second step is 0.2 (not 0.25): ruler labels resolve to 1 decimal (0.1s), and 0.25s
  // ticks land on 10.25/10.75 which round to "10.3"/"10.8" — a 50ms label-vs-tick mismatch.
  // 0.2s ticks are exact at 1-decimal, so grid lines stay aligned with the ruler's labels.
  const steps = [0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800];
  const majorStep = steps.find((s) => s * pxPerSec >= 96) || steps[steps.length - 1];
  const minorStep = majorStep / 2;
  const lines = [];
  for (let i = 0; i * minorStep <= DAW.duration + 1e-6; i++) {
    const t = i * minorStep;
    const x = t * pxPerSec;
    const isMajor = i % 2 === 0;
    lines.push(<div key={i} style={{ position: "absolute", top: 0, bottom: 0, left: x, width: 1,
      background: isMajor ? "rgba(232,212,170,.10)" : "rgba(232,212,170,.04)" }} />);
  }
  return <div style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>{lines}</div>;
}

/* ---------- ruler (time scale) ---------- */
function rulerLabel(t, step) {
  const m = Math.floor(t / 60), s = t % 60;
  if (step < 1) return `${m}:${String(Math.floor(s)).padStart(2, "0")}.${Math.round((s % 1) * 10)}`;
  return `${m}:${String(Math.floor(s)).padStart(2, "0")}`;
}
function Ruler({ pxPerSec, playhead, onSeek, onAddTrack, onAddAudioIn }) {
  const laneW = Math.max(1, DAW.duration * pxPerSec);
  // 0.2 (not 0.25) as the smallest step so every labeled tick is exact at the label's
  // 1-decimal (0.1s) resolution — 0.25s ticks (10.25/10.75) round to 10.3/10.8 and read as
  // a ~50ms misalignment against the playhead/clip times. See rulerLabel.
  const STEPS = [0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800];
  const step = STEPS.find((s) => s * pxPerSec >= 76) || STEPS[STEPS.length - 1];
  const marks = [];
  for (let i = 0; i * step <= DAW.duration + 1e-6; i++) {
    const t = i * step;
    const x = t * pxPerSec;
    marks.push(
      <div key={i} style={{ position: "absolute", left: x, top: 0, bottom: 0, display: "flex", alignItems: "flex-end", paddingBottom: 3 }}>
        <div style={{ width: 1, background: "var(--line-strong)", position: "absolute", top: 10, bottom: 0 }} />
        <span className="mono" style={{ fontSize: 10, color: "var(--dim)", paddingLeft: 5 }}>{rulerLabel(t, step)}</span>
      </div>
    );
    // minor tick at half-step
    const hx = x + (step / 2) * pxPerSec;
    if ((i + 0.5) * step <= DAW.duration + 1e-6)
      marks.push(<div key={i + "h"} style={{ position: "absolute", left: hx, top: 18, bottom: 0, width: 1, background: "rgba(232,212,170,.06)" }} />);
  }
  const phx = (playhead / DAW.duration) * laneW;
  const seek = (e) => { const r = e.currentTarget.getBoundingClientRect(); onSeek(((e.clientX - r.left) / laneW) * DAW.duration); };
  return (
    // minWidth:min-content — without it this sticky flex shrinks to the viewport width (unlike
    // TrackRow/OutputTrack which set it), so the time-row flex item shrinks below laneW and its
    // background (var(--bg2)) cuts off mid-timeline while the absolutely-positioned ticks still
    // span the full width. Growing to content width keeps the ruler background full-length.
    <div style={{ display: "flex", minWidth: "min-content", position: "sticky", top: 0, zIndex: 8 }}>
      <div style={{ width: HEADER_W, flex: `0 0 ${HEADER_W}px`, position: "sticky", left: 0, zIndex: 9,
        background: "var(--bg2)", borderRight: "1px solid var(--line-strong)", borderBottom: "1px solid var(--line-strong)",
        height: 30, display: "flex", alignItems: "center", gap: 7, padding: "0 12px" }}>
        <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: ".04em", color: "var(--muted)", textTransform: "uppercase" }}>Track</span>
        <button onClick={onAddTrack} title="Add track"
          style={{ width: 18, height: 18, display: "grid", placeItems: "center", borderRadius: 5, flex: "0 0 auto",
            background: "var(--surface2)", color: "var(--cream-2)", border: "1px solid var(--line-strong)", cursor: "pointer", padding: 0 }}>
          <Icon name="plus" size={12} />
        </button>
        <button onClick={onAddAudioIn} title="Add Audio In track"
          style={{ height: 18, padding: "0 6px", borderRadius: 5, flex: "0 0 auto", fontSize: 9, fontWeight: 700,
            background: "var(--surface2)", color: "var(--cream-2)", border: "1px solid var(--line-strong)", cursor: "pointer" }}>
          + Audio In
        </button>
        <span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: ".04em", color: "var(--muted)", textTransform: "uppercase" }}>Time</span>
          <span className="mono" style={{ fontSize: 9.5, color: "var(--faint)" }}>m:ss</span>
        </span>
      </div>
      <div onMouseDown={seek} style={{ position: "relative", width: laneW, height: 30, background: "var(--bg2)",
        // isolate: keep the playhead line/marker below the sticky ruler corner (see TrackRow lane).
        isolation: "isolate",
        borderBottom: "1px solid var(--line-strong)", cursor: "text" }}>
        {marks}
        <div style={{ position: "absolute", top: 0, bottom: 0, left: phx, width: 1.5, background: "var(--amber)", zIndex: 10 }} />
        <div style={{ position: "absolute", top: 0, left: phx - 5, width: 10, height: 8, background: "var(--amber)", clipPath: "polygon(0 0,100% 0,50% 100%)", zIndex: 10 }} />
      </div>
    </div>
  );
}

Object.assign(window, { Waveform, AutomationOverlay, TrackHeader, TrackRow, FileTrackGroupHeader, Ruler, TimeGrid, HEADER_W, ClipContextMenu, canConvertTrackToBounce });
