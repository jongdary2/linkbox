/*
 * LinkBox 첫 방문 체험용 더미 샘플 데이터
 * - 실명·개인정보·실제 개인 링크 없음. 누구나 아는 공개 사이트 12건.
 * - 임시 보관(6) / 북마크(6) 가 어떻게 나뉘는지 한눈에 보이도록 구성.
 */
(function (global) {
  'use strict';

  var DAY = 86400000;
  var HOUR = 3600000;

  var FOLDERS = [
    { key: 'dev', name: '개발' },
    { key: 'work', name: '업무' },
    { key: 'shop', name: '쇼핑' },
    { key: 'life', name: '생활' },
    { key: 'study', name: '강의' }
  ];

  var ITEMS = [
    /* ---------- ⭐ 영구 북마크 (6건) ---------- */
    {
      url: 'https://developer.mozilla.org/ko/',
      title: 'MDN Web Docs — 웹 표준 문서',
      note: 'HTML·CSS·JavaScript 레퍼런스. 모르는 속성이나 API는 여기서 먼저 찾기.',
      kind: 'bookmark', folder: 'dev', tags: ['문서', '웹'], pinned: true, read: true, ageDays: 20
    },
    {
      url: 'https://github.com/trending',
      title: 'GitHub Trending — 오늘의 인기 저장소',
      note: '어떤 오픈소스가 뜨는지 가끔 구경하는 곳.',
      kind: 'bookmark', folder: 'dev', tags: ['트렌드', '오픈소스'], pinned: true, read: true, ageDays: 5
    },
    {
      url: 'https://www.notion.so/ko/product',
      title: 'Notion — 노션 제품 소개',
      note: '문서·위키·할 일을 한곳에서 정리하는 도구.',
      kind: 'bookmark', folder: 'work', tags: ['노트', '협업'], pinned: false, read: true, ageDays: 15
    },
    {
      url: 'https://www.coupang.com/',
      title: '쿠팡 — 로켓배송 쇼핑',
      note: '생활용품 살 때 보는 기본 쇼핑몰.',
      kind: 'bookmark', folder: 'shop', tags: ['생활용품'], pinned: false, read: true, ageDays: 30
    },
    {
      url: 'https://www.daangn.com/kr/',
      title: '당근 — 동네 중고거래·생활 정보',
      note: '동네 직거래와 무료 나눔 볼 때.',
      kind: 'bookmark', folder: 'life', tags: ['중고', '동네'], pinned: false, read: true, ageDays: 4
    },
    {
      url: 'https://blog.naver.com/',
      title: '네이버 블로그 — 레시피·여행 기록 모음',
      note: '주말에 해먹을 요리 레시피를 찾아보는 곳.',
      kind: 'bookmark', folder: 'life', tags: ['레시피', '여행'], pinned: false, read: true, ageDays: 8
    },

    /* ---------- 📥 임시 보관 (6건) ---------- */
    {
      url: 'https://www.youtube.com/',
      title: 'YouTube — 주말에 볼 코딩 강의 모음',
      note: '시간 될 때 몰아보기. 무료로 볼 수 있는 입문 강의 채널 위주.',
      kind: 'temp', folder: 'study', tags: ['강의', '코딩'], pinned: false, read: false, ageDays: 1
    },
    {
      url: 'https://www.instagram.com/',
      title: 'Instagram — 저장해 둔 사진·짧은 영상',
      note: '',
      kind: 'temp', folder: null, tags: ['사진'], pinned: false, read: false, ageHours: 2
    },
    {
      url: 'https://x.com/',
      title: 'X — 오늘의 타임라인',
      note: '읽음 정리한 항목 예시. 궁금한 소식만 잠깐 확인.',
      kind: 'temp', folder: null, tags: ['뉴스'], pinned: false, read: true, ageDays: 3
    },
    {
      url: 'https://www.threads.net/',
      title: 'Threads — 관심 있는 이야기 모음',
      note: '9일 지난 안 본 링크 예시. 오래된 미열람 필터로 찾아볼 수 있어요.',
      kind: 'temp', folder: null, tags: ['커뮤니티'], pinned: false, read: false, ageDays: 9
    },
    {
      url: 'https://www.work24.go.kr/',
      title: '고용24 — 채용공고·취업 지원',
      note: '관심 직무 공고를 확인할 때 들어가는 곳.',
      kind: 'temp', folder: 'work', tags: ['채용', '구직'], pinned: false, read: false, ageDays: 12
    },
    {
      url: 'https://cafe.naver.com/',
      title: '네이버 카페 — 가입한 카페 새 글',
      note: '30일 넘은 안 본 링크 예시. 30일+ 필터로 골라 정리해 보세요.',
      kind: 'temp', folder: null, tags: ['동호회'], pinned: false, read: false, ageDays: 35
    }
  ];

  function build(now, ownerTag) {
    var DB = global.LinkBoxDB;
    var SRC = global.LinkBoxSources;
    var URLX = global.LinkBoxUrl;
    var owner = ownerTag || 'local';
    var nowMs = now ? now.getTime() : Date.now();
    var baseISO = new Date(nowMs - 40 * DAY).toISOString();

    var folders = FOLDERS.map(function (f) {
      return {
        id: DB.uuid(),
        name: f.name,
        createdAt: baseISO,
        updatedAt: baseISO,
        deletedAt: null,
        syncState: 'local',
        ownerTag: owner
      };
    });

    var folderIdByKey = {};
    FOLDERS.forEach(function (f, i) {
      folderIdByKey[f.key] = folders[i].id;
    });

    var links = ITEMS.map(function (it) {
      var createdMs = nowMs - (it.ageDays || 0) * DAY - (it.ageHours || 0) * HOUR;
      var iso = new Date(createdMs).toISOString();
      var urlNorm = URLX && URLX.normalizeUrl ? URLX.normalizeUrl(it.url) : it.url;
      return {
        id: DB.uuid(),
        url: it.url,
        urlNorm: urlNorm || it.url,
        title: it.title,
        note: it.note || '',
        kind: it.kind,
        read: !!it.read,
        pinned: !!it.pinned,
        folderId: it.folder ? folderIdByKey[it.folder] : null,
        tags: (it.tags || []).slice(),
        source: SRC.detectSource(it.url).key,
        createdAt: iso,
        updatedAt: iso,
        deletedAt: null,
        syncState: 'local',
        ownerTag: owner,
        version: null,
        serverUpdatedAt: null,
        deviceId: null
      };
    });

    return { folders: folders, links: links };
  }

  global.LinkBoxSamples = {
    FOLDERS: FOLDERS,
    ITEMS: ITEMS,
    build: build
  };
})(window);
