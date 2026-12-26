/*
 * LinkBox 자동 출처 감지 (한국 생활형 도메인 규칙)
 * - 도메인(호스트)만 보고 아이콘·라벨·색상을 정한다. 네트워크 요청 없음.
 */
(function (global) {
  'use strict';

  var SOURCES = [
    { key: 'youtube',   label: 'YouTube',    icon: '▶',  color: '#dc2626', fg: '#ffffff', re: /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i },
    { key: 'instagram', label: 'Instagram',  icon: '◎',  color: '#c13584', fg: '#ffffff', re: /(^|\.)(instagram\.com|instagr\.am)$/i },
    { key: 'x',         label: 'X',          icon: 'X',  color: '#111827', fg: '#ffffff', re: /(^|\.)(x\.com|twitter\.com|t\.co)$/i },
    { key: 'threads',   label: 'Threads',    icon: '@',  color: '#111827', fg: '#ffffff', re: /(^|\.)threads\.(net|com)$/i },
    { key: 'news',      label: '뉴스',         icon: '📰', color: '#b45309', fg: '#ffffff', re: /(^|\.)(news\.naver\.com|news\.google\.com|yonhapnews\.co\.kr|yna\.co\.kr|khan\.co\.kr|chosun\.com|joongang\.co\.kr|hani\.co\.kr|mk\.co\.kr|hankyung\.com|bbc\.com|cnn\.com|reuters\.com|kbs\.co\.kr|imbc\.com|ytn\.co\.kr)$/i },
    { key: 'naver-blog', label: '네이버 블로그', icon: 'B', color: '#03c75a', fg: '#ffffff', re: /(^|\.)(blog\.naver\.com|blog\.me)$/i },
    { key: 'naver-cafe', label: '네이버 카페',   icon: 'C', color: '#03c75a', fg: '#ffffff', re: /(^|\.)cafe\.naver\.com$/i },
    { key: 'naver',     label: '네이버',       icon: 'N',  color: '#03c75a', fg: '#ffffff', re: /(^|\.)(naver\.com|naver\.me)$/i },
    { key: 'kakao',     label: '카카오',       icon: 'T',  color: '#fee500', fg: '#191600', re: /(^|\.)(kakao\.com|kakao\.co\.kr|kakaocorp\.com|kakaotalk\.com)$/i },
    { key: 'coupang',   label: '쿠팡',         icon: 'C',  color: '#e52528', fg: '#ffffff', re: /(^|\.)(coupang\.com|coupangmobile\.com)$/i },
    { key: 'karrot',    label: '당근',         icon: '당', color: '#ff6f0f', fg: '#ffffff', re: /(^|\.)(daangn\.com|karrotmarket\.com)$/i },
    { key: 'github',    label: 'GitHub',       icon: 'GH', color: '#24292f', fg: '#ffffff', re: /(^|\.)(github\.com|github\.io|githubusercontent\.com|github\.dev)$/i },
    { key: 'notion',    label: 'Notion',       icon: 'N',  color: '#1f2937', fg: '#ffffff', re: /(^|\.)(notion\.so|notion\.site|notion\.com)$/i },
    { key: 'work',      label: '채용',         icon: 'W',  color: '#1d4ed8', fg: '#ffffff', re: /(^|\.)(work24\.go\.kr|work\.go\.kr|saramin\.co\.kr|jobkorea\.co\.kr|jobaba\.net|incruit\.com|wanted\.co\.kr|alio\.go\.kr|job\.go\.kr)$/i }
  ];

  var DEFAULT_SOURCE = { key: 'web', label: '일반 웹', icon: '🔗', color: '#0f766e', fg: '#ffffff' };
  var NEWS_SOURCE = DEFAULT_SOURCE;
  for (var n = 0; n < SOURCES.length; n++) {
    if (SOURCES[n].key === 'news') NEWS_SOURCE = SOURCES[n];
  }

  function hostOf(url) {
    try {
      var u = new URL(url);
      return (u.hostname || '').toLowerCase().replace(/^www\./, '');
    } catch (e) {
      return '';
    }
  }

  function detectSource(url) {
    var host = hostOf(url);
    if (!host) return DEFAULT_SOURCE;
    for (var i = 0; i < SOURCES.length; i++) {
      if (SOURCES[i].re.test(host)) return SOURCES[i];
    }
    // news.example.com 처럼 'news.' 하위 도메인이면 뉴스로 본다.
    if (/(^|\.)news\./i.test(host)) return NEWS_SOURCE;
    return DEFAULT_SOURCE;
  }

  function sourceByKey(key) {
    if (!key) return DEFAULT_SOURCE;
    for (var i = 0; i < SOURCES.length; i++) {
      if (SOURCES[i].key === key) return SOURCES[i];
    }
    return DEFAULT_SOURCE;
  }

  function sourceOrder(key) {
    for (var i = 0; i < SOURCES.length; i++) {
      if (SOURCES[i].key === key) return i;
    }
    return key === DEFAULT_SOURCE.key ? 999 : 998;
  }

  global.LinkBoxSources = {
    SOURCES: SOURCES,
    DEFAULT: DEFAULT_SOURCE,
    detectSource: detectSource,
    sourceByKey: sourceByKey,
    sourceOrder: sourceOrder,
    hostOf: hostOf
  };
})(window);
