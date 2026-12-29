/*
 * LinkBox 0원 한국어 태그 자동 추천 (v1.1, 클라이언트 전용 · 서버 함수 0개)
 * - Intl.Segmenter('ko', {granularity:'word'}) 우선 + 미지원 환경 정규식 폴백
 * - 말미 조사 1~2글자 제거, 불용어 제거, 동의어 정규화
 * - 도메인 규칙(최대 3.0) + 경로 키워드(1.5) + 제목 키워드(1.0×빈도) + 내 태그(0.5)
 * - 사용자 학습(accepted/rejected/manual/dismissed)은 (도메인, 태그) 쌍별로만 반영
 * - 상위 3개만 제안, 자동 적용 없음. 새 태그(내가 쓴 적 없는 태그)는 최대 1개.
 */
(function (global) {
  'use strict';

  var SEG = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('ko', { granularity: 'word' })
    : null;

  var JOSA = /(에게서|한테서|으로부터|까지|부터|에서|에게|한테|으로|처럼|보다|은|는|이|가|을|를|에|로|와|과|의|도|만)$/;

  var STOP = new Set([
    '방법','정리','추천','최신','오늘','그리고','위한','대한','사용법','후기','정보','내용','관련','이유','때문',
    '경우','이것','저것','무엇','어떻게','왜','더','잘','안','못','이번','그냥','정말','진짜','가장','모든','어떤',
    '이런','그런','저런','하는','되는','있는','없는','한다','된다','이다','아니다','입니다','합니다','하지만','그러나',
    '그래서','통해','관해','관한','대해','대한','함께','다시','이제','직접','무료','유료','완전','매우','아주','조금',
    '많이','너무','등','및','후','전','때','중','건','개','곳','명','원','년','월','일','시','분','볼','볼만한','모음',
    '정리해','알려주는','소개','비교','체크','가이드','총정리','한번에','쉽게','빠르게','제대로'
  ]);

  // 일부 예시가 아니라 한국 생활형 사이트 위주 기본 번들 규칙표. 호스트가 규칙 도메인과 같거나 '.<도메인>'으로 끝나면 매칭.
  var DOMAIN_RULES = [
    { domains: ['blog.naver.com'], tags: ['블로그', '네이버'] },
    { domains: ['cafe.naver.com'], tags: ['카페', '네이버'] },
    { domains: ['news.naver.com'], tags: ['뉴스', '네이버'] },
    { domains: ['naver.com', 'naver.me'], tags: ['네이버'] },
    { domains: ['cafe.daum.net'], tags: ['카페', '다음'] },
    { domains: ['daum.net'], tags: ['다음'] },
    { domains: ['youtube.com', 'youtu.be', 'youtube-nocookie.com'], tags: ['영상', '유튜브'] },
    { domains: ['netflix.com'], tags: ['영상', '넷플릭스'] },
    { domains: ['tv.naver.com'], tags: ['영상', '네이버'] },
    { domains: ['instagram.com', 'instagr.am'], tags: ['인스타그램', 'SNS'] },
    { domains: ['brunch.co.kr'], tags: ['브런치', '블로그'] },
    { domains: ['tistory.com'], tags: ['블로그', '티스토리'] },
    { domains: ['velog.io'], tags: ['블로그', '개발'] },
    { domains: ['clien.net'], tags: ['클리앙', '커뮤니티'] },
    { domains: ['daangn.com', 'karrotmarket.com'], tags: ['당근', '중고거래'] },
    { domains: ['joonggonara.com'], tags: ['중고나라', '중고거래'] },
    { domains: ['coupang.com', 'coupangmobile.com'], tags: ['쿠팡', '쇼핑'] },
    { domains: ['gmarket.co.kr'], tags: ['지마켓', '쇼핑'] },
    { domains: ['11st.co.kr'], tags: ['11번가', '쇼핑'] },
    { domains: ['auction.co.kr'], tags: ['옥션', '쇼핑'] },
    { domains: ['aliexpress.com'], tags: ['알리', '쇼핑'] },
    { domains: ['github.com', 'github.io', 'github.dev'], tags: ['개발', '깃허브'] },
    { domains: ['notion.so', 'notion.site', 'notion.com'], tags: ['노션'] },
    { domains: ['saramin.co.kr'], tags: ['구직', '사람인'] },
    { domains: ['jobkorea.co.kr'], tags: ['구직', '잡코리아'] },
    { domains: ['work24.go.kr', 'work.go.kr'], tags: ['구직', '채용'] },
    { domains: ['wanted.co.kr'], tags: ['구직', '원티드'] },
    { domains: ['x.com', 'twitter.com'], tags: ['SNS', 'X'] },
    { domains: ['threads.net', 'threads.com'], tags: ['SNS', '스레드'] },
    { domains: ['facebook.com', 'fb.com'], tags: ['SNS', '페이스북'] },
    { domains: ['namu.wiki'], tags: ['위키'] },
    { domains: ['dcinside.com'], tags: ['커뮤니티'] },
    { domains: ['ppomppu.co.kr'], tags: ['커뮤니티', '핫딜'] },
    { domains: ['inven.co.kr'], tags: ['게임', '커뮤니티'] },
    { domains: ['spotify.com'], tags: ['음악'] },
    { domains: ['melon.com'], tags: ['음악'] },
    { domains: ['yes24.com', 'aladin.co.kr', 'kyobobook.co.kr'], tags: ['책'] },
    { domains: ['google.com'], tags: ['검색'] },
    { domains: ['kakao.com', 'kakao.co.kr'], tags: ['카카오'] }
  ];

  var PATH_RULES = [
    { re: /\/(news|article)\b/i, tag: '뉴스' },
    { re: /\/(docs?|documentation|guide|manual)\b/i, tag: '문서' },
    { re: /\/(shop|products?|goods|item)\b/i, tag: '쇼핑' },
    { re: /\/blog\b/i, tag: '블로그' },
    { re: /\/watch\b/i, tag: '영상' },
    { re: /\/status\b/i, tag: 'SNS' },
    { re: /\/(recipe|recipes)\b/i, tag: '레시피' },
    { re: /\/(jobs?|careers?|recruit)\b/i, tag: '구직' },
    { re: /\/(course|lecture|learn)\b/i, tag: '강의' },
    { re: /\/wiki\b/i, tag: '위키' },
    { re: /\/api\b/i, tag: '개발' },
    { re: /\/trending\b/i, tag: '트렌드' }
  ];

  var SYNONYMS = {
    '유투브': '유튜브', '유툽': '유튜브', '유튭': '유튜브',
    '인스타': '인스타그램', '인스타그램': '인스타그램',
    '페이북': '페이스북', '페북': '페이스북',
    '깃헙': '깃허브', '깃허브': '깃허브', 'github': '깃허브',
    '넷플': '넷플릭스', '넷플릭스': '넷플릭스',
    '카톡': '카카오톡', '카카오톡': '카카오톡',
    '중고나라': '중고나라', '중고거래': '중고거래',
    '브런치': '브런치', '티스토리': '티스토리'
  };

  // 제목 토큰 → 태그 사전 (한국어 생활·업무 주제 위주)
  var KEYWORD_TAGS = {
    '강의': ['강의'], '수업': ['강의'], '교육': ['교육'], '학습': ['교육'], '공부': ['공부'],
    '코딩': ['코딩', '개발'], '개발': ['개발'], '프로그래밍': ['개발'],
    '파이썬': ['파이썬', '개발'], 'python': ['파이썬', '개발'], '자바스크립트': ['자바스크립트', '개발'],
    'javascript': ['자바스크립트', '개발'], '자바': ['자바', '개발'], 'java': ['자바', '개발'],
    '리액트': ['리액트', '개발'], 'react': ['리액트', '개발'], '깃': ['깃허브', '개발'],
    '깃허브': ['깃허브', '개발'], 'github': ['깃허브', '개발'], '알고리즘': ['알고리즘', '개발'],
    'ai': ['AI'], '에이아이': ['AI'], '인공지능': ['AI'], '챗지피티': ['AI'], 'chatgpt': ['AI'],
    '클로드': ['AI'], 'claude': ['AI'], '제미나이': ['AI'], 'gemini': ['AI'],
    '디자인': ['디자인'], 'figma': ['디자인'], '피그마': ['디자인'],
    '마케팅': ['마케팅'], '브랜딩': ['마케팅'], '창업': ['창업'], '사업': ['사업'],
    '스타트업': ['스타트업', '창업'], '회사': ['회사'], '업무': ['업무'], '생산성': ['생산성'],
    '노션': ['노션'], 'notion': ['노션'], '엑셀': ['엑셀'], 'excel': ['엑셀'],
    '구글': ['구글'], '스프레드시트': ['스프레드시트'], '문서': ['문서'], '가이드': ['가이드'],
    '뉴스': ['뉴스'], '정치': ['정치'], '경제': ['경제'], '주식': ['주식', '투자'],
    '투자': ['투자'], '재테크': ['재테크'], '부동산': ['부동산'], '세금': ['세금'],
    '보조금': ['보조금', '정부지원'], '지원금': ['지원금', '정부지원'], '정부': ['정부지원'],
    '쇼핑': ['쇼핑'], '할인': ['할인', '쇼핑'], '세일': ['할인', '쇼핑'], '핫딜': ['핫딜', '쇼핑'],
    '쿠폰': ['쿠폰', '쇼핑'], '생활용품': ['생활용품'], '가전': ['가전'],
    '요리': ['요리', '레시피'], '레시피': ['레시피'], '음식': ['음식'], '맛집': ['맛집'],
    '여행': ['여행'], '숙소': ['여행'], '호텔': ['여행'], '항공': ['여행'],
    '건강': ['건강'], '운동': ['운동'], '다이어트': ['다이어트', '건강'], '병원': ['건강'],
    '육아': ['육아'], '아이': ['육아'], '초등': ['교육'], '어린이': ['교육'],
    '영화': ['영화'], '드라마': ['드라마'], '예능': ['예능'], '영상': ['영상'], '유튜브': ['유튜브', '영상'],
    '음악': ['음악'], '노래': ['음악'], '플레이리스트': ['음악'], '게임': ['게임'],
    '책': ['책'], '독서': ['독서', '책'], '소설': ['책'], '만화': ['만화'],
    '자기계발': ['자기계발'], '습관': ['습관'], '루틴': ['루틴'], '일기': ['일기'],
    '구직': ['구직'], '채용': ['채용'], '취업': ['구직', '취업'], '이력서': ['구직', '이력서'],
    '면접': ['면접', '구직'], '자격증': ['자격증'], '시험': ['시험'], '영어': ['영어'], '수학': ['수학'],
    '과학': ['과학'], '역사': ['역사'], '철학': ['철학'], '종교': ['종교'],
    '방폭': ['방폭'], '폭발': ['방폭'], '산업안전': ['안전', '산업안전'], '안전': ['안전'],
    '전기': ['전기'], '전자': ['전자'], '기계': ['기계'], '설비': ['설비'], '제조': ['제조'],
    '보안': ['보안'], '해킹': ['보안'], '개인정보': ['보안', '개인정보'], '비밀번호': ['보안'],
    '아이폰': ['아이폰'], 'iphone': ['아이폰'], '안드로이드': ['안드로이드'], 'android': ['안드로이드'],
    '스마트폰': ['스마트폰'], '컴퓨터': ['컴퓨터'], '노트북': ['노트북'], '윈도우': ['윈도우'], '맥': ['맥'],
    '인터넷': ['인터넷'], '통신': ['통신'], '요금': ['요금'], '앱': ['앱'], '웹': ['웹'],
    '자동화': ['자동화'], '업무자동화': ['자동화', '업무'], '템플릿': ['템플릿'], '서식': ['서식'],
    '무료': ['무료'], '이벤트': ['이벤트'], '공모': ['공모'], '체험': ['체험'],
    '수영': ['수영', '운동'], '등산': ['등산'], '캠핑': ['캠핑'], '차': ['자동차'], '자동차': ['자동차'],
    '부모': ['육아'], '가족': ['가족'], '결혼': ['결혼'], '집': ['집'], '인테리어': ['인테리어'],
    '반려동물': ['반려동물'], '고양이': ['반려동물'], '강아지': ['반려동물'],
    '사진': ['사진'], '카메라': ['사진'], '그림': ['그림'], '미술': ['미술'],
    '역학': ['과학'], '통계': ['통계', '데이터'], '데이터': ['데이터'], '데이터분석': ['데이터', '분석']
  };

  function normalizeTag(raw) {
    var s = String(raw == null ? '' : raw)
      .replace(/[\u0000-\u001F\u007F]/g, '')
      .trim()
      .replace(/^#+/, '')
      .replace(/\s+/g, ' ')
      .slice(0, 30)
      .trim();
    if (!s) return '';
    var key = s.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(SYNONYMS, key)) return SYNONYMS[key];
    if (Object.prototype.hasOwnProperty.call(SYNONYMS, s)) return SYNONYMS[s];
    return s;
  }

  function normalizeTagKey(raw) {
    return normalizeTag(raw).toLowerCase();
  }

  function stripJosa(tok) {
    var t = String(tok || '');
    // 사전에 있는 단어(예: 고양이)는 조사로 오인해 어간을 자르지 않는다.
    if (KEYWORD_TAGS[t.toLowerCase()]) return t;
    var s = t;
    for (var i = 0; i < 2; i++) {
      var next = s.replace(JOSA, '');
      if (next.length >= 2 && next !== s) s = next;
      else break;
    }
    return s;
  }

  function tokenizeKo(text) {
    var out = [];
    if (!text) return out;
    var str = String(text).normalize ? String(text).normalize('NFC') : String(text);
    if (SEG) {
      var iter = SEG.segment(str);
      // Segmenter는 iterator 또는 배열 모두 순회 가능
      for (var it = iter[Symbol.iterator](), step = it.next(); !step.done; step = it.next()) {
        var seg = step.value;
        if (!seg || !seg.isWordLike) continue;
        var word = seg.segment;
        if (!word || word.length < 2 || /^\d+$/.test(word)) continue;
        var stem = stripJosa(word);
        if (stem.length >= 2 && !STOP.has(stem)) out.push(stem);
      }
    } else {
      var parts = str.split(/[^0-9A-Za-z가-힣]+/);
      for (var i = 0; i < parts.length; i++) {
        var t = parts[i];
        if (t.length < 2 || /^\d+$/.test(t)) continue;
        var s = stripJosa(t);
        if (s.length >= 2 && !STOP.has(s)) out.push(s);
      }
    }
    return out;
  }

  function hostOf(url) {
    if (global.LinkBoxUrl && global.LinkBoxUrl.hostOf) return global.LinkBoxUrl.hostOf(url);
    try {
      return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    } catch (e) {
      return '';
    }
  }

  function pathOf(url) {
    try {
      var u = new URL(global.LinkBoxUrl && global.LinkBoxUrl.cleanUrl ? global.LinkBoxUrl.cleanUrl(url) || url : url);
      return (u.pathname || '/') + (u.search || '');
    } catch (e) {
      return '';
    }
  }

  function domainKey(host) {
    return String(host || '').toLowerCase().replace(/^www\./, '');
  }

  function normEventDomain(ev) {
    if (!ev) return '';
    if (ev.domain) return domainKey(ev.domain);
    if (ev.url) return domainKey(hostOf(ev.url));
    return '';
  }

  // (도메인, 태그) 쌍별 통계만 만든다. 전역 페널티는 만들지 않는다.
  function countPairs(events) {
    var counts = {};
    (events || []).forEach(function (ev) {
      if (!ev) return;
      var action = ev.action;
      if (['accepted', 'rejected', 'manual', 'dismissed'].indexOf(action) === -1) return;
      var tagKey = normalizeTagKey(ev.tag);
      if (!tagKey) return;
      var dom = normEventDomain(ev);
      var key = dom + '|' + tagKey;
      if (!counts[key]) counts[key] = { accepted: 0, rejected: 0, dismissed: 0, manual: 0 };
      if (action === 'accepted') counts[key].accepted++;
      else if (action === 'rejected') counts[key].rejected++;
      else if (action === 'dismissed') counts[key].dismissed++;
      else if (action === 'manual') counts[key].manual++;
    });
    return counts;
  }

  function recommendSync(input, opts) {
    input = input || {};
    opts = opts || {};
    var url = input.url || '';
    var domain = domainKey(hostOf(url));
    var path = pathOf(url);
    var title = String(input.title || '');
    var titleLower = title.toLowerCase();
    var events = opts.events || [];
    var counts = opts.counts || countPairs(events);
    var displayByKey = {};
    (events || []).forEach(function (ev) {
      if (!ev) return;
      var n = normalizeTag(ev.tag);
      if (n) displayByKey[n.toLowerCase()] = n;
    });

    var myTags = {};
    (input.allTags || []).forEach(function (t) {
      var n = normalizeTag(t);
      if (n) myTags[n.toLowerCase()] = n;
    });
    var excluded = {};
    (input.currentTags || []).forEach(function (t) {
      var n = normalizeTag(t);
      if (n) excluded[n.toLowerCase()] = true;
    });

    var candidates = {};
    function ensure(tag) {
      var n = normalizeTag(tag);
      if (!n) return null;
      var k = n.toLowerCase();
      if (!candidates[k]) {
        candidates[k] = {
          tag: n,
          domainHit: false,
          pathHit: false,
          titleFreq: 0,
          isMine: !!myTags[k],
          accepted: 0,
          rejected: 0,
          dismissed: 0,
          manual: 0,
          learned: false,
          score: 0
        };
      }
      return candidates[k];
    }

    // 1) 도메인 규칙
    DOMAIN_RULES.forEach(function (rule) {
      var hit = rule.domains.some(function (d) {
        return domain === d || domain.slice(-(d.length + 1)) === '.' + d;
      });
      if (!hit) return;
      rule.tags.forEach(function (t) {
        var c = ensure(t);
        if (c) c.domainHit = true;
      });
    });

    // 2) 경로 키워드
    PATH_RULES.forEach(function (rule) {
      if (rule.re.test(path)) {
        var c = ensure(rule.tag);
        if (c) c.pathHit = true;
      }
    });

    // 3) 제목 키워드 (토큰화 + 조사 제거 + 불용어 제거 + 사전 매칭)
    var tokens = tokenizeKo(title);
    var tokenSeen = {};
    tokens.forEach(function (tok) {
      var raw = String(tok || '').trim();
      if (!raw) return;
      var syn = normalizeTag(raw);
      var lookup = (SYNONYMS[raw.toLowerCase()] || SYNONYMS[syn.toLowerCase()] || syn).toLowerCase();
      var matched = KEYWORD_TAGS[lookup] || KEYWORD_TAGS[raw.toLowerCase()];
      if (matched) {
        matched.forEach(function (tag) {
          var c = ensure(tag);
          if (c) c.titleFreq++;
        });
      } else {
        // 합성어(예: 파이썬강의) 안에 사전 키워드가 있으면 매칭
        var lowerTok = raw.toLowerCase();
        var keys = Object.keys(KEYWORD_TAGS);
        for (var i = 0; i < keys.length; i++) {
          var key = keys[i];
          if (key.length < 2) continue;
          if (lowerTok.indexOf(key) !== -1) {
            KEYWORD_TAGS[key].forEach(function (tag) {
              var c = ensure(tag);
              if (c) c.titleFreq++;
            });
          }
        }
      }
      // 내가 이미 쓴 태그와 토큰이 같으면 내 태그로 먼저 매칭
      if (myTags[syn.toLowerCase()]) {
        var mine = ensure(myTags[syn.toLowerCase()]);
        if (mine) mine.titleFreq = Math.max(mine.titleFreq, 1);
      }
      tokenSeen[syn.toLowerCase()] = true;
    });

    // 제목 문자열 안에 내 태그가 그대로 들어 있으면(띄어쓰기·조사 차이 보완) 후보로 올린다.
    Object.keys(myTags).forEach(function (k) {
      var t = myTags[k];
      if (t.length < 2 || tokenSeen[k]) return;
      if (titleLower.indexOf(k) !== -1) {
        var c = ensure(t);
        if (c) c.titleFreq = Math.max(c.titleFreq, 1);
      }
    });

    // 4) 사용자 학습: 같은 도메인에서 수락·직접입력한 태그는 후보로 올리고, (도메인,태그) 쌍별 점수에만 반영
    Object.keys(counts).forEach(function (key) {
      var parts = key.split('|');
      var dom = parts[0];
      var tagKey = parts.slice(1).join('|');
      if (dom !== domain) return;
      var st = counts[key];
      if ((st.accepted > 0 || st.manual > 0) && !candidates[tagKey]) {
        ensure(displayByKey[tagKey] || tagKey);
      }
    });

    var list = Object.keys(candidates).map(function (k) {
      var c = candidates[k];
      var st = counts[domain + '|' + k] || { accepted: 0, rejected: 0, dismissed: 0, manual: 0 };
      c.accepted = st.accepted;
      c.rejected = st.rejected;
      c.dismissed = st.dismissed;
      c.manual = st.manual;
      c.learned = !!(st.accepted || st.rejected || st.dismissed || st.manual);
      c.isMine = !!myTags[k];
      c.score =
        (c.domainHit ? 3.0 : 0) +
        (c.pathHit ? 1.5 : 0) +
        (c.titleFreq * 1.0) +
        (c.isMine ? 0.5 : 0) +
        (1.5 * Math.log1p(c.accepted)) +
        (0.75 * Math.log1p(c.manual)) -
        (1.0 * c.rejected) / (1 + c.accepted) -
        (0.5 * c.dismissed) / (1 + c.accepted);
      return c;
    }).filter(function (c) {
      return !excluded[c.tag.toLowerCase()] && c.score > 0.1;
    });

    list.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      if (!!b.domainHit !== !!a.domainHit) return b.domainHit ? 1 : -1;
      if (!!b.isMine !== !!a.isMine) return b.isMine ? 1 : -1;
      if (b.titleFreq !== a.titleFreq) return b.titleFreq - a.titleFreq;
      return a.tag.localeCompare(b.tag, 'ko');
    });

    // 일관성: 이미 내가 쓴 태그를 우선하고, 처음 보는 태그는 상위 3개 안에 최대 1개만.
    var picked = [];
    var newCount = 0;
    for (var i = 0; i < list.length && picked.length < 3; i++) {
      var item = list[i];
      if (!item.isMine) {
        if (newCount >= 1) continue;
        newCount++;
      }
      picked.push({
        tag: item.tag,
        score: Math.round(item.score * 1000) / 1000,
        isNew: !item.isMine,
        reason: {
          domain: item.domainHit,
          path: item.pathHit,
          title: item.titleFreq > 0,
          mine: item.isMine,
          learned: item.learned
        }
      });
    }
    return picked;
  }

  function recommendAsync(input) {
    var DB = global.LinkBoxDB;
    if (!DB || !DB.getAllStore) return Promise.resolve(recommendSync(input, { events: [] }));
    return DB.syncMetaGet('activeOwnerTag')
      .catch(function () {
        return 'local';
      })
      .then(function (owner) {
        owner = owner || 'local';
        return DB.getAllStore('tag_events').then(function (events) {
          var filtered = (events || []).filter(function (ev) {
            return (ev.ownerTag || 'local') === owner;
          });
          return recommendSync(input, { events: filtered });
        });
      })
      .catch(function () {
        return recommendSync(input, { events: [] });
      });
  }

  function recordEvent(ev) {
    var DB = global.LinkBoxDB;
    if (!DB || !DB.putStore || !ev) return Promise.resolve(null);
    var action = ev.action;
    if (['accepted', 'rejected', 'manual', 'dismissed'].indexOf(action) === -1) return Promise.resolve(null);
    var tag = normalizeTag(ev.tag);
    if (!tag) return Promise.resolve(null);
    var domain = normEventDomain(ev);
    return DB.syncMetaGet('activeOwnerTag')
      .catch(function () {
        return 'local';
      })
      .then(function (owner) {
        owner = owner || 'local';
        var rec = {
          id: ev.id || DB.uuid(),
          ownerTag: owner,
          linkId: ev.linkId || null,
          tag: tag,
          action: action,
          domain: domain,
          createdAt: ev.createdAt || DB.nowISO()
        };
        return DB.putStore('tag_events', rec).then(function () {
          try {
            if (global.LinkBoxSync && typeof global.LinkBoxSync.enqueueTagEvent === 'function') {
              global.LinkBoxSync.enqueueTagEvent(rec);
            }
          } catch (e) {
            /* 학습 큐 실패는 추천 자체를 막지 않는다 */
          }
          return rec;
        });
      })
      .catch(function () {
        return null;
      });
  }

  global.LinkBoxTags = {
    DOMAIN_RULES: DOMAIN_RULES,
    PATH_RULES: PATH_RULES,
    SYNONYMS: SYNONYMS,
    KEYWORD_TAGS: KEYWORD_TAGS,
    STOP: STOP,
    normalizeTag: normalizeTag,
    stripJosa: stripJosa,
    tokenizeKo: tokenizeKo,
    countPairs: countPairs,
    recommendSync: recommendSync,
    recommendAsync: recommendAsync,
    recommend: recommendAsync,
    recordEvent: recordEvent,
    hostOf: hostOf,
    _internals: { segmenterAvailable: !!SEG }
  };
})(typeof window !== 'undefined' ? window : globalThis);
