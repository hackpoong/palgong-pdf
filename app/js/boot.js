// 시작 가속(일반 스크립트, 모듈보다 먼저 실행된다).
// Tauri가 넣어 주는 window.__ONPDF_BOOT에 열 파일이 있으면, 화면 모듈을 다 읽기 전에 엔진 워커를 먼저 띄운다.
// WASM 엔진 준비(약 0.2~0.4초)가 화면 준비와 겹쳐서 첫 쪽이 빨리 보인다. 엔진 객체(client.js Engine)가 이 워커를 넘겨받는다.
(function () {
  var boot = window.__ONPDF_BOOT;
  if (!boot || !boot.files || boot.early === false) return;
  try {
    var meta = document.querySelector('meta[name="onpdf-worker"]');
    var url = new URL(meta ? meta.content : 'js/engine/worker.js', document.baseURI);
    var early = { worker: new Worker(url, { type: 'module' }), msgs: [], error: null };
    early.worker.onmessage = function (ev) { early.msgs.push(ev.data); };
    early.worker.onerror = function (ev) { early.error = ev; };
    early.worker.onmessageerror = function () { early.error = { message: '워커 응답을 읽을 수 없습니다.' }; };
    window.__ONPDF_EARLY_ENGINE = early;
  } catch (e) { /* 보통 경로(Engine이 직접 만든다) */ }
})();
