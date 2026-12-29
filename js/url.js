/*
 * LinkBox 공용 URL 검증·정규화 모듈 (v1.1)
 * - 저장·?add=·share_target·중복 판정·로그인 병합이 전부 이 모듈 하나만 쓴다.
 * - 제어문자 제거 → new URL() 파싱 → http:/https:만 허용 → 자격증명 URL 거부.
 * - 정규화 키: 호스트 소문자, www. 제거, 끝 슬래시 제거, utm_*·fbclid·gclid 제거, 해시 제외.
 */
(function (global) {
  'use strict';

  var CONTROL_RE = /[\u0000-\u001F\u007F]/g;
  var MAX_LEN = 2048;

  function stripControl(input) {
    return String(input == null ? '' : input).replace(CONTROL_RE, '').trim();
  }

  function hasScheme(s) {
    return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s);
  }

  // 사용자가 스킴 없이 example.com 처럼 넣은 경우만 https://를 보완한다.
  // javascript:, data: 처럼 명시적 스킴이 있는 입력은 절대 보완하지 않는다.
  function toAbsoluteInput(input) {
    var raw = stripControl(input);
    if (!raw || raw.length > MAX_LEN) return '';
    if (hasScheme(raw)) return raw;
    if (/^\/\//.test(raw)) return 'https:' + raw;
    if (/^[^\s/?#]+\.[^\s/?#]+/.test(raw) || /^localhost(:\d+)?([/?#]|$)/i.test(raw)) {
      return 'https://' + raw;
    }
    return '';
  }

  function parseHttpUrl(input, allowBareHost) {
    var raw = allowBareHost ? toAbsoluteInput(input) : stripControl(input);
    if (!raw || raw.length > MAX_LEN) return null;
    var u;
    try {
      u = new URL(raw);
    } catch (e) {
      return null;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    if (u.username || u.password) return null; // 자격 증명 포함 URL 거부
    if (u.hostname.indexOf('.') === -1 && u.hostname !== 'localhost' && !/^\d+\.\d+\.\d+\.\d+$/.test(u.hostname) && u.hostname.indexOf(':') === -1) {
      return null;
    }
    return u;
  }

  // 표시·열기용: 제어문자 제거·trim만 한 유효한 http(s) 주소(원본 보존, 스킴 없으면 https:// 보완)
  function cleanUrl(input) {
    var raw = toAbsoluteInput(input);
    if (!raw) return null;
    var u = parseHttpUrl(raw, false);
    if (!u) return null;
    return raw;
  }

  // 중복·병합용 정규화 키
  function normalizeUrl(input) {
    var u = parseHttpUrl(input, true);
    if (!u) return null;
    var host = u.hostname.toLowerCase().replace(/^www\./, '');
    var params = new URLSearchParams(u.search);
    var keys = [];
    params.forEach(function (_v, k) {
      keys.push(k);
    });
    keys.forEach(function (k) {
      if (/^utm_/i.test(k) || /^(fbclid|gclid)$/i.test(k)) params.delete(k);
    });
    var qs = params.toString();
    var path = u.pathname.replace(/\/+$/, '');
    if (path === '') path = '/';
    var port = u.port ? ':' + u.port : '';
    return u.protocol + '//' + host + port + path + (qs ? '?' + qs : '');
  }

  function urlKey(input) {
    return normalizeUrl(input) || '';
  }

  function hostOf(input) {
    var u = parseHttpUrl(input, true);
    return u ? u.hostname.toLowerCase().replace(/^www\./, '') : '';
  }

  function isSafeHttpUrl(input) {
    return !!parseHttpUrl(input, false);
  }

  // 텍스트 안의 http(s) URL들을 안전하게 추출한다. (제어문자·꺾쇠·따옴표 경계)
  function extractUrls(text) {
    var s = stripControl(text);
    if (!s) return [];
    var re = /https?:\/\/[^\s<>"'\u0000-\u001F\u007F]+/gi;
    var out = [];
    var m;
    while ((m = re.exec(s))) {
      var cand = m[0].replace(/[.,;:!?)\]}〉」』】]+$/g, '');
      if (!cand) continue;
      var cleaned = cleanUrl(cand);
      if (cleaned) out.push(cleaned);
    }
    return out;
  }

  function extractFirstUrl(text) {
    var list = extractUrls(text);
    return list.length ? list[0] : '';
  }

  global.LinkBoxUrl = {
    cleanUrl: cleanUrl,
    normalizeUrl: normalizeUrl,
    urlKey: urlKey,
    hostOf: hostOf,
    isSafeHttpUrl: isSafeHttpUrl,
    extractUrls: extractUrls,
    extractFirstUrl: extractFirstUrl,
    stripControl: stripControl
  };
})(typeof window !== 'undefined' ? window : globalThis);
