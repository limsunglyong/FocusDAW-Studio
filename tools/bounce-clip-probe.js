#!/usr/bin/env node
/* ============================================================
  bounce-clip-probe.js — Merge 바운스가 잘렸는지 "숫자로" 판정한다 (T-2.12.2-1 보조)

  귀·눈으로는 9개 스템 합에서 잘린 몇 ms 를 가려내기 어렵다. 대신 파일 자체를 잰다.

  사용:
    node tools/bounce-clip-probe.js <bounce.wav>                       ← 단독 진단
    node tools/bounce-clip-probe.js <bounce.wav> <stem1> <stem2> ...   ← + 널 테스트
    (스템 자리에 폴더 하나를 주고 --exclude "Vocals" 처럼 빼도 된다)

  단독 진단 (파일만 보고):
    • 포맷 — 32-bit float 이어야 0 dBFS 위를 담을 수 있다. 16-bit PCM 이면 그 자체로 잘린 파일.
    • |x| > 1.0 샘플 수 — float 바운스에 이것이 있으면 "넘친 합이 살아 있다" = 안 잘렸다.
    • 평평한 꼭대기(plateau) — |x| 가 큰 곳에서 같은 값이 3 샘플 이상 이어지는 구간.
      실제 음악은 거의 없다. 하드 클리핑(±1.0)·소프트 클리퍼(0.976 근처)는 여기서 수천~수만 개.
  널 테스트 (스템을 주면):
    스템을 바운스 레이트로 디코드 → 채널마다 최소제곱으로 트랙별 게인을 맞춤(볼륨·팬 흡수)
    → 잔차 = 바운스 − Σ게인×스템. "합이 1.0 을 넘는 샘플"과 "나머지"로 나눠 잔차를 잰다.
    잘렸다면 넘는 곳의 잔차만 수십 dB 크다. 안 잘렸다면 두 곳이 같은 바닥 수준이다.
  ffmpeg 는 앱의 ffmpeg-static(node_modules)을 쓴다 — 없으면 PATH 의 ffmpeg.
============================================================ */
"use strict";
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const args = process.argv.slice(2);
const exclude = [];
const files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--exclude") exclude.push(String(args[++i] || "").toLowerCase());
  else files.push(args[i]);
}
if (!files.length) { console.log("usage: node tools/bounce-clip-probe.js <bounce.wav> [stems... | stemFolder] [--exclude text]"); process.exit(1); }
const bouncePath = files.shift();
let stemPaths = [];
for (const f of files) {
  if (fs.statSync(f).isDirectory()) {
    for (const n of fs.readdirSync(f).sort()) if (/\.(wav|mp3|flac|aif+|m4a|ogg)$/i.test(n)) stemPaths.push(path.join(f, n));
  } else stemPaths.push(f);
}
stemPaths = stemPaths.filter((p) => !exclude.some((x) => x && path.basename(p).toLowerCase().includes(x)));

// ffmpeg: 앱이 쓰는 ffmpeg-static 을 먼저, 없으면 PATH 의 ffmpeg
let FFMPEG = "ffmpeg";
try { FFMPEG = require("ffmpeg-static") || "ffmpeg"; } catch (e) { /* PATH */ }

const dB = (x) => (x > 0 ? (20 * Math.log10(x)).toFixed(1) : "-inf");

// ---- WAV 헤더(포맷 태그만) ----
function wavFormat(p) {
  const b = fs.readFileSync(p);
  if (b.toString("ascii", 0, 4) !== "RIFF") return { tag: null, bits: null, rate: null, ch: null };
  let o = 12;
  while (o + 8 <= b.length) {
    const id = b.toString("ascii", o, o + 4), sz = b.readUInt32LE(o + 4);
    if (id === "fmt ") {
      let tag = b.readUInt16LE(o + 8);
      if (tag === 0xfffe && sz >= 40) tag = b.readUInt16LE(o + 8 + 24); // EXTENSIBLE → sub-format
      return { tag, ch: b.readUInt16LE(o + 10), rate: b.readUInt32LE(o + 12), bits: b.readUInt16LE(o + 22) };
    }
    o += 8 + sz + (sz & 1);
  }
  return { tag: null };
}

// ---- ffmpeg 로 float32 디코드 (클램프 없음) ----
function decode(p, rate, ch) {
  const a = ["-v", "error", "-i", p, "-f", "f32le", "-acodec", "pcm_f32le"];
  if (ch) a.push("-ac", String(ch));
  if (rate) a.push("-ar", String(rate), "-af", "aresample=filter_size=256:phase_shift=14:cutoff=0.97");
  a.push("-");
  const buf = execFileSync(FFMPEG, a, { maxBuffer: 2 ** 31 - 1 });
  const all = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  const n = Math.floor(all.length / ch), out = [];
  for (let c = 0; c < ch; c++) { const d = new Float32Array(n); for (let i = 0; i < n; i++) d[i] = all[i * ch + c]; out.push(d); }
  return out;
}

// ---- 1) 단독 진단 ----
const fmt = wavFormat(bouncePath);
const fmtName = fmt.tag === 3 ? `32-bit float` : fmt.tag === 1 ? `${fmt.bits}-bit PCM (integer)` : `tag ${fmt.tag}`;
console.log(`\n[파일] ${path.basename(bouncePath)}`);
console.log(`  포맷: ${fmtName}, ${fmt.rate} Hz, ${fmt.ch} ch`);
const B = decode(bouncePath, null, fmt.ch);
const N = B[0].length;
console.log(`  길이: ${(N / fmt.rate).toFixed(3)} s (${N} samples)`);

let verdictSolo = [];
for (let c = 0; c < B.length; c++) {
  const d = B[c];
  let peak = 0, over = 0, nearFs = 0;
  let plateaus = 0, plateauSamples = 0, run = 1;
  const plateauVals = new Map();
  for (let i = 0; i < d.length; i++) {
    const a = Math.abs(d[i]);
    if (a > peak) peak = a;
    if (a > 1.0) over++;
    if (a >= 0.999) nearFs++;
    if (i > 0 && d[i] === d[i - 1] && a > 0.25) run++;
    else {
      if (run >= 3) { plateaus++; plateauSamples += run; const k = Math.abs(d[i - 1]).toFixed(4); plateauVals.set(k, (plateauVals.get(k) || 0) + 1); }
      run = 1;
    }
  }
  const top = [...plateauVals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([v, n]) => `|${v}|×${n}`).join(", ");
  console.log(`  ch${c}: peak ${peak.toFixed(4)} (${dB(peak)} dBFS) | >1.0: ${over} | ≥0.999: ${nearFs} | 평평한 꼭대기(≥3샘플): ${plateaus}개/${plateauSamples}샘플${top ? "  주로 " + top : ""}`);
  verdictSolo.push({ peak, over, plateaus });
}
const anyOver = verdictSolo.some((v) => v.over > 0);
const anyPlateau = verdictSolo.some((v) => v.plateaus > 50);
console.log(`  → 단독 판정: ${fmt.tag !== 3 ? "16/24-bit 정수 파일 — 0 dBFS 위를 담을 수 없다(구 버전 바운스)." : anyOver ? "float 에 0 dBFS 를 넘는 샘플이 살아 있다 = 잘리지 않았다." : "float 이지만 1.0 을 넘는 샘플이 없다(합이 애초에 0 dBFS 아래였을 수 있음)."}${anyPlateau ? " ⚠ 평평한 꼭대기가 많다 = 클리핑 흔적." : " 평평한 꼭대기 없음."}`);

if (!stemPaths.length) process.exit(0);

// ---- 2) 널 테스트 ----
console.log(`\n[널 테스트] 스템 ${stemPaths.length}개를 ${fmt.rate} Hz 로 디코드…`);
const S = stemPaths.map((p) => { const d = decode(p, fmt.rate, fmt.ch); console.log(`  · ${path.basename(p)}`); return d; });
const L = Math.min(N, ...S.map((s) => s[0].length));

// 정렬: 합(게인 1)과 바운스 사이의 지연을 가장 큰 에너지 1초 창에서 ±60 ms 로 찾는다.
const sum0 = new Float32Array(L);
for (const s of S) for (let i = 0; i < L; i++) sum0[i] += s[0][i];
const W = fmt.rate, maxLag = Math.round(fmt.rate * 0.06);
let bestStart = maxLag, bestE = -1;
for (let st = maxLag; st + W + maxLag < L; st += W) { let e = 0; for (let i = st; i < st + W; i += 8) e += sum0[i] * sum0[i]; if (e > bestE) { bestE = e; bestStart = st; } }
let lag = 0, bestC = -Infinity;
for (let k = -maxLag; k <= maxLag; k++) { let cc = 0; for (let i = bestStart; i < bestStart + W; i++) cc += B[0][i - k] * sum0[i]; if (cc > bestC) { bestC = cc; lag = k; } }
// lag > 0: 바운스가 원본보다 lag 샘플 앞당겨져 있다 (bounce[i-lag] ≈ sum[i])
console.log(`  정렬: 바운스가 원본보다 ${lag === 0 ? "어긋남 없음 (0 샘플)" : `${Math.abs(lag)} 샘플 (${(Math.abs(lag) / fmt.rate * 1000).toFixed(2)} ms) ${lag > 0 ? "앞당겨짐" : "늦음"}`}`);

const lo = Math.max(0, lag), hi = Math.min(L, N + lag);
for (let c = 0; c < B.length; c++) {
  const K = S.length, b = B[c];
  // 최소제곱: (AᵀA) g = Aᵀb — "넘지 않는" 샘플만 써서 게인을 맞춘다(잘린 곳이 게인을 끌어내리지 않게)
  const M = Array.from({ length: K }, () => new Float64Array(K)), v = new Float64Array(K);
  for (let i = lo; i < hi; i += 4) {
    if (Math.abs(sum0[i]) > 0.9) continue;
    const y = b[i - lag];
    for (let p = 0; p < K; p++) { const sp = S[p][c][i]; v[p] += sp * y; for (let q = p; q < K; q++) M[p][q] += sp * S[q][c][i]; }
  }
  for (let p = 0; p < K; p++) for (let q = 0; q < p; q++) M[p][q] = M[q][p];
  const g = solve(M, v);
  let rOver = 0, nOver = 0, rUnder = 0, nUnder = 0, rAll = 0, eAll = 0, modelPeak = 0, worst = 0, worstAt = 0;
  for (let i = lo; i < hi; i++) {
    let m = 0; for (let p = 0; p < K; p++) m += g[p] * S[p][c][i];
    const r = b[i - lag] - m, am = Math.abs(m);
    if (am > modelPeak) modelPeak = am;
    rAll += r * r; eAll += m * m;
    if (am > 1.0) { rOver += r * r; nOver++; } else if (am < 0.9) { rUnder += r * r; nUnder++; }
    if (Math.abs(r) > worst) { worst = Math.abs(r); worstAt = i; }
  }
  const rms = (s, n) => (n ? Math.sqrt(s / n) : 0);
  console.log(`  ch${c}: 맞춘 게인(dB) [${g.map((x) => dB(Math.abs(x))).join(", ")}]`);
  console.log(`        원본 합 피크 ${modelPeak.toFixed(3)} (${dB(modelPeak)} dBFS), 1.0 넘는 샘플 ${nOver}`);
  console.log(`        잔차 전체 ${dB(Math.sqrt(rAll / Math.max(1e-30, eAll)))} dB(신호 대비) | 1.0 넘는 곳 RMS ${dB(rms(rOver, nOver))} dBFS | 나머지 RMS ${dB(rms(rUnder, nUnder))} dBFS | 최대 ${worst.toFixed(4)} @ ${(worstAt / fmt.rate).toFixed(3)} s`);
  // 게인 1 고정 널 — 트랙 볼륨이 기본값(0 dB)이면 이것이 정확한 판정이다. 위의 "맞춘 게인"은 추정이라
  //   1.00001 같은 미세 오차가 잔차(≈ −100 dB)로 남는다 — v2.13.0 실측: 맞춘 게인 −105 dBFS, 게인 1 은 그 아래.
  let u2 = 0, uN = 0, uMax = 0;
  for (let i = lo; i < hi; i++) {
    let m = 0; for (let p = 0; p < K; p++) m += S[p][c][i];
    const r = b[i - lag] - m; u2 += r * r; uN++; if (Math.abs(r) > uMax) uMax = Math.abs(r);
  }
  console.log(`        게인 1 고정(볼륨 기본값일 때의 정확한 비교): 잔차 RMS ${dB(Math.sqrt(u2 / Math.max(1, uN)))} dBFS, 최대 ${uMax.toExponential(2)}`);
  const gap = nOver ? 20 * Math.log10((rms(rOver, nOver) + 1e-12) / (rms(rUnder, nUnder) + 1e-12)) : 0;
  console.log(`        → ${!nOver ? "원본 합이 1.0 을 넘지 않는 채널 — 클리핑 판정 대상 없음." : gap > 12 ? `넘는 곳 잔차가 ${gap.toFixed(0)} dB 크다 = 잘렸다.` : `넘는 곳과 나머지의 잔차가 같다(차 ${gap.toFixed(1)} dB) = 잘리지 않았다.`}`);
}

function solve(A, y) {
  const n = y.length, M = A.map((r, i) => [...r, y[i]]);
  for (let i = 0; i < n; i++) M[i][i] += 1e-9;
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
  }
  return M.map((r, i) => r[n] / r[i]);
}
