/* 첫 화면 깜빡임 방지: 저장된 테마를 그리기 전에 적용 (외부 스크립트 — CSP script-src 'self' 준수) */
(function () {
  'use strict';
  try {
    var s = JSON.parse(localStorage.getItem('linkbox.settings') || '{}');
    var t = s && s.theme ? s.theme : 'system';
    var dark = t === 'dark' || (t === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  } catch (e) {
    document.documentElement.setAttribute('data-theme', 'light');
  }
})();
