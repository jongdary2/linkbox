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
    params.sort(); // 쿼리 파라미터 순서와 무관하게 같은 키로 묶는다 (?a=1&b=2 == ?b=2&a=1)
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

  // location.search 원문에서 add= 값을 꺼낸다.
  // URLSearchParams는 비인코딩 '+'를 공백으로 바꾸고 비인코딩 URL 안의 '&'에서 값을 끊는다.
  // - 값이 http(s)://로 시작하는 비인코딩 원본 주소면, '&' 뒤 이어지는 조각도 주소의 쿼리로 보고 끝까지 잇는다.
  //   단 알려진 앱 파라미터(title=, note=, kind=, text=, url=)로 시작하는 조각부터는 앱 파라미터로 본다(share_target 등과 구분).
  // - 그 밖에는 다음 '&'까지를 값으로 보고 decodeURIComponent를 시도하되 '+'는 공백으로 바꾸지 않는다.
  var ADD_STOP_RE = /^(title|note|kind|text|url)=/i;

  function parseAddParam(search) {
    var s = String(search == null ? '' : search);
    if (!s) return { found: false, value: null };
    if (s.charAt(0) === '?') s = s.slice(1);
    var re = /(^|&)add=/g;
    var m = re.exec(s);
    if (!m) return { found: false, value: null };
    var rest = s.slice(m.index + m[1].length + 4);
    var value;
    if (/^\s*https?:\/\//i.test(rest)) {
      var end = rest.length;
      var pos = 0;
      while (true) {
        var amp = rest.indexOf('&', pos);
        if (amp === -1) break;
        var after = rest.slice(amp + 1);
        if (ADD_STOP_RE.test(after)) {
          end = amp;
          break;
        }
        pos = amp + 1;
      }
      value = rest.slice(0, end);
    } else {
      var amp2 = rest.indexOf('&');
      var enc = amp2 === -1 ? rest : rest.slice(0, amp2);
      try {
        value = decodeURIComponent(enc);
      } catch (e) {
        value = enc;
      }
    }
    return { found: true, value: value };
  }

  global.LinkBoxUrl = {
    cleanUrl: cleanUrl,
    normalizeUrl: normalizeUrl,
    urlKey: urlKey,
    hostOf: hostOf,
    isSafeHttpUrl: isSafeHttpUrl,
    extractUrls: extractUrls,
    extractFirstUrl: extractFirstUrl,
    parseAddParam: parseAddParam,
    stripControl: stripControl
  };
})(typeof window !== 'undefined' ? window : globalThis);
