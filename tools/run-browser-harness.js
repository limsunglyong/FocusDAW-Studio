// run-browser-harness.js — 브라우저 하네스(tools/*-harness.html)를 헤드리스 Chrome 으로 돌린다 (v2.13.0)
//   1) python -m http.server 5175 --bind 127.0.0.1          (프로젝트 루트에서)
//   2) chrome.exe --headless=new --remote-debugging-port=9333 --autoplay-policy=no-user-gesture-required --user-data-dir=<임시폴더> about:blank
//   3) node tools/run-browser-harness.js "http://127.0.0.1:5175/tools/sample-rate-harness.html?nc=1" [timeoutSec]
//   window.__RESULT 가 생길 때까지 기다렸다가 lines 를 출력한다.
//   🔴 --dump-dom 은 비동기 렌더가 끝나기 전에 DOM 을 찍는다 — 쓰지 말 것. HTML 을 고쳤으면 ?nc= 로 캐시를 깬다.
const url = process.argv[2], limit = (+process.argv[3] || 300) * 1000;
(async () => {
  const t = await (await fetch("http://127.0.0.1:9333/json/new?" + encodeURI(url), { method: "PUT" })).json();
  const ws = new WebSocket(t.webSocketDebuggerUrl); let id = 0; const pend = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } };
  await new Promise((r) => (ws.onopen = r));
  const call = (method, params) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const t0 = Date.now();
  while (Date.now() - t0 < limit) {
    const r = await call("Runtime.evaluate", { expression: "JSON.stringify(window.__RESULT||null)", returnByValue: true });
    const v = r.result && r.result.result && r.result.result.value;
    if (v && v !== "null") { const o = JSON.parse(v); console.log(o.error ? "ERROR " + o.error + "\n" + (o.lines || []).join("\n") : o.lines.join("\n")); break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (Date.now() - t0 >= limit) console.log("TIMEOUT");
  await call("Page.close", {}).catch(() => {}); process.exit(0);
})();
