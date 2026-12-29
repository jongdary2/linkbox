// LinkBox v1.1 단위 테스트 (외부 의존성 없음 · Node 20+)
// 실행: node tests/unit.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadContext(files) {
  const ctx = {
    console,
    URL,
    URLSearchParams,
    Intl,
    TextDecoder,
    TextEncoder,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const f of files) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
  }
  return ctx;
}

const ctx = loadContext(['js/url.js', 'js/tag-recommender.js', 'js/sync.js']);
const U = ctx.LinkBoxUrl;
const T = ctx.LinkBoxTags;
const S = ctx.LinkBoxSync;

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('ok -', name);
  } catch (e) {
    console.error('FAIL -', name);
    console.error(e);
    process.exitCode = 1;
  }
}

/* ---------------------------- normalizeUrl ---------------------------- */
test('normalizeUrl: 호스트 소문자·www 제거·끝 슬래시 제거·추적 파라미터/해시 제거', () => {
  assert.equal(
    U.normalizeUrl('https://www.Example.COM/path/?utm_source=x&a=1&fbclid=2&GCLID=3#frag'),
    'https://example.com/path?a=1'
  );
  assert.equal(U.normalizeUrl('https://www.example.com/'), 'https://example.com/');
  assert.equal(U.normalizeUrl('http://example.com/a///'), 'http://example.com/a');
  assert.equal(U.normalizeUrl('https://example.com:8443/a/'), 'https://example.com:8443/a');
  assert.equal(U.normalizeUrl('example.com/a?utm_medium=email&gclid=1'), 'https://example.com/a');
});

test('normalizeUrl: 중복 판정 키가 같은 링크를 하나로 묶는다', () => {
  const a = U.normalizeUrl('https://www.example.com/article/?utm_source=a#top');
  const b = U.normalizeUrl('https://EXAMPLE.com/article?fbclid=xyz');
  assert.equal(a, b);
});

test('normalizeUrl: 쿼리 파라미터 순서를 정렬해 ?a=1&b=2 == ?b=2&a=1', () => {
  assert.equal(U.normalizeUrl('https://example.com/?a=1&b=2'), 'https://example.com/?a=1&b=2');
  assert.equal(U.normalizeUrl('https://example.com/?b=2&a=1'), 'https://example.com/?a=1&b=2');
  assert.equal(U.normalizeUrl('https://example.com/?b=2&a=1'), U.normalizeUrl('https://example.com/?a=1&b=2'));
  assert.equal(U.normalizeUrl('https://example.com/?z=9&utm_source=x&a=1'), 'https://example.com/?a=1&z=9');
});

test('parseAddParam: 비인코딩 ?add= 주소의 &와 +를 끊지 않는다', () => {
  assert.equal(U.parseAddParam('?add=https://ex.com/?a=1&b=2').value, 'https://ex.com/?a=1&b=2');
  assert.equal(U.parseAddParam('?add=https://ex.com/?q=a+b').value, 'https://ex.com/?q=a+b');
  assert.equal(U.parseAddParam('?add=https://example.com/?a=1&b=2&c=x+y').value, 'https://example.com/?a=1&b=2&c=x+y');
  assert.equal(
    U.parseAddParam('?add=https://example.com/?a=1&b=2&c=x+y&title=' + encodeURIComponent('제목')).value,
    'https://example.com/?a=1&b=2&c=x+y',
    '뒤에 오는 앱 파라미터(title=)부터는 주소로 보지 않는다'
  );
  assert.equal(U.parseAddParam('?add=https://ex.com/a&note=m&kind=bookmark').value, 'https://ex.com/a');
});

test('parseAddParam: 인코딩된 ?add= 값은 decodeURIComponent로 풀고 +를 공백으로 바꾸지 않는다', () => {
  const enc = encodeURIComponent('https://ex.com/?a=1&b=2&q=x+y');
  assert.equal(U.parseAddParam('?add=' + enc).value, 'https://ex.com/?a=1&b=2&q=x+y');
  assert.equal(U.parseAddParam('?add=' + enc + '&title=t').value, 'https://ex.com/?a=1&b=2&q=x+y');
  // 잘못된 % 시퀀스는 원문 그대로 둔다.
  assert.equal(U.parseAddParam('?add=100%ZZ&x=1').value, '100%ZZ');
});

test('parseAddParam: add=가 없으면 found=false (share_target의 ?url=&title=&text=와 구분)', () => {
  assert.equal(U.parseAddParam('?url=https%3A%2F%2Fex.com&title=t&text=x').found, false);
  assert.equal(U.parseAddParam('?text=hello%20add%3Dx').found, false);
  assert.equal(U.parseAddParam('').found, false);
  assert.equal(U.parseAddParam('?xadd=https://ex.com').found, false);
});

test('normalizeUrl: javascript:/data:/제어문자/대소문자·개행 우회 차단', () => {
  assert.equal(U.normalizeUrl('javascript:alert(1)'), null);
  assert.equal(U.normalizeUrl('JaVaScRiPt:alert(1)'), null);
  assert.equal(U.normalizeUrl('java\nscript:alert(1)'), null);
  assert.equal(U.normalizeUrl('java\tscript:alert(1)'), null);
  assert.equal(U.normalizeUrl('  javascript:alert(1)  '), null);
  assert.equal(U.normalizeUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(U.normalizeUrl('file:///etc/passwd'), null);
  assert.equal(U.normalizeUrl(''), null);
  assert.equal(U.normalizeUrl(null), null);
  assert.equal(U.normalizeUrl('https://' + 'a'.repeat(2100) + '.com/'), null);
});

test('normalizeUrl/cleanUrl: 자격 증명 포함 URL 거부', () => {
  assert.equal(U.normalizeUrl('https://user:pass@example.com/a'), null);
  assert.equal(U.normalizeUrl('https://user@example.com/a'), null);
  assert.equal(U.cleanUrl('https://user:pass@example.com/a'), null);
});

test('cleanUrl: 원본 주소 보존, 스킴 없으면 https 보완', () => {
  assert.equal(
    U.cleanUrl('  https://www.Example.com/path/?utm_source=x#frag  '),
    'https://www.Example.com/path/?utm_source=x#frag'
  );
  assert.equal(U.cleanUrl('example.com/a'), 'https://example.com/a');
  assert.equal(U.cleanUrl('javascript:alert(1)'), null);
});

test('extractUrls: 공유 텍스트에서 첫 유효 http(s) URL과 개수 추출', () => {
  const txt = '이거 봐 https://example.com/a?x=1, 그리고 https://example.org/b하나';
  const urls = U.extractUrls(txt);
  assert.equal(urls.length, 2);
  assert.equal(urls[0], 'https://example.com/a?x=1');
  assert.equal(U.extractFirstUrl(txt), 'https://example.com/a?x=1');
  assert.equal(U.extractFirstUrl('javascript:alert(1) https://ok.example/x'), 'https://ok.example/x');
});

test('isSafeHttpUrl: 클릭 직전 스킴 재검증', () => {
  assert.equal(U.isSafeHttpUrl('https://example.com/a'), true);
  assert.equal(U.isSafeHttpUrl('http://example.com/'), true);
  assert.equal(U.isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(U.isSafeHttpUrl('data:text/html,x'), false);
  assert.equal(U.isSafeHttpUrl('#'), false);
});

/* ---------------------------- 태그 추천 ---------------------------- */
test('normalizeTag: 동의어 사전·# 제거·공백 정리', () => {
  assert.equal(T.normalizeTag('유투브'), '유튜브');
  assert.equal(T.normalizeTag('인스타'), '인스타그램');
  assert.equal(T.normalizeTag(' #강의 '), '강의');
  assert.equal(T.normalizeTag('깃헙'), '깃허브');
});

test('tokenizeKo: Intl.Segmenter + 말미 조사 제거 + 불용어 제거', () => {
  assert.equal(T._internals.segmenterAvailable, true);
  const toks = T.tokenizeKo('오늘의 파이썬 강의를 정리하는 방법');
  assert.ok(toks.includes('파이썬'));
  assert.ok(toks.includes('강의'));
  assert.ok(!toks.includes('오늘'));
  assert.ok(!toks.includes('방법'));
});

test('태그 추천: 도메인 규칙 + 내 태그 우선 + 새 태그 최대 1개', () => {
  const r1 = T.recommendSync(
    {
      url: 'https://blog.naver.com/user/123',
      title: '제주 여행 후기',
      allTags: ['블로그', '네이버', '여행'],
      currentTags: []
    },
    { events: [] }
  );
  assert.equal(r1.length, 3);
  const tags1 = r1.map((x) => x.tag);
  assert.ok(tags1.includes('블로그'));
  assert.ok(tags1.includes('네이버'));
  assert.ok(tags1.includes('여행'));
  assert.ok(r1.every((x) => x.isNew === false));

  const r2 = T.recommendSync(
    {
      url: 'https://www.youtube.com/watch?v=abc',
      title: '파이썬 강의 영상',
      allTags: [],
      currentTags: []
    },
    { events: [] }
  );
  assert.equal(r2.length, 1, '새 태그는 상위 3개 중 최대 1개');
  assert.equal(r2[0].isNew, true);
});

test('태그 추천: 경로 키워드(/docs/ → 문서)와 제목 사전', () => {
  const r = T.recommendSync(
    { url: 'https://example.com/docs/intro', title: '초보자 가이드 문서', allTags: ['문서'], currentTags: [] },
    { events: [] }
  );
  const hit = r.find((x) => x.tag === '문서');
  assert.ok(hit);
  assert.equal(hit.reason.path, true);
  assert.equal(hit.reason.title, true);
});

test('태그 추천: 동의어 정규화와 현재 입력 태그 제외', () => {
  const r = T.recommendSync(
    { url: 'https://www.youtube.com/watch?v=1', title: '유투브 영상 모음', allTags: ['유튜브', '영상'], currentTags: ['유튜브'] },
    { events: [] }
  );
  const tags = r.map((x) => x.tag);
  assert.ok(!tags.includes('유튜브'), '현재 입력에 있는 태그는 제외');
  assert.ok(tags.includes('영상'));
});

test('태그 추천: 거절 페널티는 (도메인, 태그) 쌍별로만 적용된다', () => {
  const rejected = [];
  for (let i = 0; i < 5; i++) {
    rejected.push({ domain: 'youtube.com', tag: '영상', action: 'rejected' });
  }
  const yt = T.recommendSync(
    { url: 'https://www.youtube.com/', title: '영상', allTags: ['영상'], currentTags: [] },
    { events: rejected }
  );
  assert.ok(!yt.some((x) => x.tag === '영상'), 'youtube.com에서 거절된 영상 태그는 추천에서 빠진다');

  const blog = T.recommendSync(
    { url: 'https://blog.naver.com/a/1', title: '영상', allTags: ['영상'], currentTags: [] },
    { events: rejected }
  );
  assert.ok(blog.some((x) => x.tag === '영상'), '다른 도메인(blog.naver.com)의 영상 추천은 영향받지 않는다');
});

test('태그 추천: 수락·직접입력 학습은 같은 도메인에만 가점', () => {
  const events = [
    { domain: 'youtube.com', tag: '강의', action: 'accepted' },
    { domain: 'youtube.com', tag: '강의', action: 'accepted' },
    { domain: 'youtube.com', tag: '코딩', action: 'manual' }
  ];
  const yt = T.recommendSync(
    { url: 'https://www.youtube.com/watch?v=1', title: '새 영상', allTags: ['강의', '코딩'], currentTags: [] },
    { events }
  );
  const tags = yt.map((x) => x.tag);
  assert.ok(tags.includes('강의'));
  assert.ok(tags.includes('코딩'));
  const pairs = T.countPairs(events);
  assert.equal(pairs['youtube.com|강의'].accepted, 2);
  assert.equal(pairs['youtube.com|코딩'].manual, 1);
});

test('태그 추천: dismissed는 거절의 절반 가중', () => {
  const ev = [
    { domain: 'example.com', tag: '문서', action: 'rejected' },
    { domain: 'example.com', tag: '문서', action: 'dismissed' }
  ];
  const counts = T.countPairs(ev);
  assert.equal(counts['example.com|문서'].rejected, 1);
  assert.equal(counts['example.com|문서'].dismissed, 1);
});

/* ---------------------------- sync 순수 함수 ---------------------------- */
test('LWW: server_updated_at 기준, 동률은 device_id·id 사전순', () => {
  const local = { serverUpdatedAt: '2026-12-29T01:00:00.000Z', deviceId: 'aaa', id: 'id1' };
  assert.equal(S.pure.lwwRemoteWins(local, { server_updated_at: '2026-12-29T01:00:01.000Z', device_id: 'zzz', id: 'id1' }), true);
  assert.equal(S.pure.lwwRemoteWins(local, { server_updated_at: '2026-12-29T00:59:59.000Z', device_id: 'zzz', id: 'id1' }), false);
  assert.equal(S.pure.lwwRemoteWins(local, { server_updated_at: '2026-12-29T01:00:00.000Z', device_id: 'bbb', id: 'id1' }), true);
  assert.equal(S.pure.lwwRemoteWins(local, { server_updated_at: '2026-12-29T01:00:00.000Z', device_id: 'aaa', id: 'id1' }), false);
  assert.equal(S.pure.lwwRemoteWins({ serverUpdatedAt: null }, { server_updated_at: '2026-12-29T01:00:00.000Z' }), true);
});

test('병합 필드 규칙: memo 긴 것·tags 합집합·bookmark 우선·title 긴 것', () => {
  const base = {
    url: 'https://example.com/a',
    url_norm: 'https://example.com/a',
    title: '짧은 제목',
    memo: '짧은 메모',
    tags: ['유투브'],
    bucket: 'temp',
    deleted_at: null,
    client_updated_at: '2026-12-29T01:00:00.000Z'
  };
  const local = {
    title: '더 긴 제목입니다',
    memo: '더 긴 메모 내용입니다',
    tags: ['유튜브', '강의'],
    bucket: 'bookmark',
    deleted_at: null,
    client_updated_at: '2026-12-29T02:00:00.000Z'
  };
  const m = S.pure.mergeCloudFields(base, local);
  assert.equal(m.memo, '더 긴 메모 내용입니다');
  assert.deepEqual(Array.from(m.tags), ['유튜브', '강의']);
  assert.equal(m.bucket, 'bookmark');
  assert.equal(m.title, '더 긴 제목입니다');
  assert.equal(m.deleted_at, null);
  assert.equal(m.client_updated_at, '2026-12-29T02:00:00.000Z');
});

test('병합: 로컬 톰스톤은 살아있는 서버 행을 삭제하지 않고, 서버 톰스톤은 유지된다', () => {
  const base = {
    url: 'https://example.com/a',
    url_norm: 'https://example.com/a',
    title: '서버 제목이 더 깁니다',
    memo: '서버 메모',
    tags: ['서버태그'],
    bucket: 'temp',
    deleted_at: null,
    client_updated_at: '2026-12-29T01:00:00.000Z'
  };
  const localTombstone = {
    title: '로컬',
    memo: '',
    tags: [],
    bucket: 'temp',
    deleted_at: '2026-12-29T02:00:00.000Z',
    client_updated_at: '2026-12-29T02:00:00.000Z'
  };
  const m = S.pure.mergeCloudFields(base, localTombstone);
  assert.equal(m.deleted_at, null, '살아있는 서버 행에 로컬 톰스톤을 씌우지 않는다');
  assert.equal(m.title, '서버 제목이 더 깁니다');

  const m2 = S.pure.mergeCloudFields(
    { ...base, deleted_at: '2026-12-29T03:00:00.000Z', memo: '서버 메모가 더 길어요' },
    { ...localTombstone, deleted_at: null, memo: '로컬' }
  );
  assert.equal(m2.deleted_at, '2026-12-29T03:00:00.000Z', '서버 톰스톤은 유지');
  assert.equal(m2.memo, '서버 메모가 더 길어요');
});

test('병합 미리보기: 중복 병합·새로 올림·id 재발급·톰스톤 통계', () => {
  const origin = '2026-12-29T00:00:00.000Z';
  const mk = (id, norm, extra = {}) => ({
    id,
    url: norm,
    urlNorm: norm,
    title: '제목',
    note: '',
    kind: 'temp',
    tags: [],
    ownerTag: 'local',
    updatedAt: origin,
    deletedAt: null,
    ...extra
  });
  const locals = [
    mk('a', 'https://example.com/one'),
    mk('b', 'https://example.com/new'),
    mk('c', 'https://example.com/diff', { deletedAt: '2026-12-29T01:00:00.000Z' })
  ];
  const serverRows = [
    {
      id: 'server-1',
      url: 'https://example.com/one',
      url_norm: 'https://example.com/one',
      title: '서버 제목',
      memo: '',
      tags: [],
      bucket: 'temp',
      deleted_at: null,
      client_updated_at: origin,
      server_updated_at: origin,
      version: 1,
      device_id: 'd1'
    },
    {
      id: 'c',
      url: 'https://example.com/other',
      url_norm: 'https://example.com/other',
      title: '다른 링크',
      memo: '',
      tags: [],
      bucket: 'temp',
      deleted_at: null,
      client_updated_at: origin,
      server_updated_at: origin,
      version: 1,
      device_id: 'd1'
    }
  ];
  const sim = S.pure.simulateMerge(locals, serverRows);
  assert.equal(sim.stats.total, 3);
  assert.equal(sim.stats.merged, 1); // a → server-1 같은 URL 병합
  assert.equal(sim.stats.upload, 2); // b 새로 올림 + c id 재발급 후 새로 올림
  assert.equal(sim.stats.reissued, 1); // c: 같은 id인데 URL 다름
  assert.equal(sim.stats.tombstones, 1);
  assert.equal(sim.stats.tombstonesIgnored, 0);
});

test('병합 미리보기: 로컬 톰스톤이 같은 URL의 살아있는 서버 행을 만나면 무시(보존)된다', () => {
  const origin = '2026-12-29T00:00:00.000Z';
  const locals = [
    {
      id: 'local-1',
      url: 'https://example.com/live',
      urlNorm: 'https://example.com/live',
      title: '로컬에서 지운 링크',
      note: '로컬 메모',
      kind: 'temp',
      tags: [],
      ownerTag: 'local',
      updatedAt: '2026-12-29T01:00:00.000Z',
      deletedAt: '2026-12-29T01:00:00.000Z'
    }
  ];
  const serverRows = [
    {
      id: 'server-live',
      url: 'https://example.com/live',
      url_norm: 'https://example.com/live',
      title: '서버의 살아있는 링크',
      memo: '',
      tags: [],
      bucket: 'temp',
      deleted_at: null,
      client_updated_at: origin,
      server_updated_at: origin,
      version: 1,
      device_id: 'd1'
    }
  ];
  const sim = S.pure.simulateMerge(locals, serverRows);
  assert.equal(sim.stats.tombstones, 1);
  assert.equal(sim.stats.tombstonesIgnored, 1, '로컬 삭제 기록은 서버 링크 보호를 위해 무시');
  assert.equal(sim.stats.merged, 0);
  assert.equal(sim.stats.upload, 0);
  assert.equal(sim.steps[0].action, 'tombstone-ignored');
  assert.equal(sim.steps[0].targetId, 'server-live');
});

/* ---------------------------- 동기화 커서·오류 분류·JWT iss ---------------------------- */
test('복합 커서: (시각, id) 직렬화·파싱과 이전 단일 문자열 커서 하위호환', () => {
  const cur = { ts: '2026-12-29T10:00:00.5+00:00', id: 'aaaaaaaa-1111-4111-8111-111111111111' };
  const s = S.pure.serializeCursor(cur);
  const j = (o) => JSON.stringify(o);
  assert.equal(j(S.pure.parseCursor(s)), j(cur));
  assert.equal(j(S.pure.parseCursor({ ts: cur.ts, id: cur.id })), j(cur));
  assert.equal(j(S.pure.parseCursor('2026-12-29T10:00:00+00:00')), j({ ts: '2026-12-29T10:00:00+00:00', id: null }));
  assert.equal(S.pure.parseCursor(''), null);
  assert.equal(S.pure.parseCursor(undefined), null);
});

test('복합 커서 필터: gt ts 또는 (eq ts and id gt) / 단일 시각 커서는 기존 gt 필터', () => {
  const cur = { ts: '2026-12-29T10:00:00.5+00:00', id: 'id-50' };
  const f = S.pure.compositeCursorFilter('server_updated_at', cur);
  assert.ok(f.startsWith('&or='));
  const decoded = decodeURIComponent(f.slice(4));
  assert.equal(
    decoded,
    '(server_updated_at.gt.2026-12-29T10:00:00.5+00:00,and(server_updated_at.eq.2026-12-29T10:00:00.5+00:00,id.gt.id-50))'
  );
  const legacy = S.pure.compositeCursorFilter('created_at', { ts: '2026-12-29T10:00:00+00:00', id: null });
  assert.equal(legacy, '&created_at=gt.' + encodeURIComponent('2026-12-29T10:00:00+00:00'));
  assert.equal(S.pure.compositeCursorFilter('created_at', null), '');
});

test('영구 오류 분류: 4xx(401/403/408/429 제외)·22xxx·제약 위반은 격리, 5xx·네트워크·인증은 재시도', () => {
  const P = S.pure.isPermanentSyncError;
  const e = (o) => Object.assign(new Error('x'), o);
  assert.equal(P(e({ status: 400, pgCode: '23514' })), true);
  assert.equal(P(e({ status: 409, pgCode: '23503' })), true);
  assert.equal(P(e({ pgCode: '22001' })), true);
  assert.equal(P(e({ pgCode: '23502' })), true);
  assert.equal(P(e({ status: 422 })), true);
  assert.equal(P(e({ status: 401 })), false);
  assert.equal(P(e({ status: 403, pgCode: '42501' })), false);
  assert.equal(P(e({ status: 408 })), false);
  assert.equal(P(e({ status: 429 })), false);
  assert.equal(P(e({ status: 500 })), false);
  assert.equal(P(e({ status: 503 })), false);
  assert.equal(P(e({ code: 'NETWORK' })), false);
  assert.equal(P(e({ code: 'AUTH_REQUIRED' })), false);
});

test('JWT iss 검증: 설정한 프로젝트 URL의 /auth/v1 발급처와 일치해야 한다', () => {
  const M = S.pure.jwtIssuerMatches;
  assert.equal(M('https://abc.supabase.co/auth/v1', 'https://abc.supabase.co'), true);
  assert.equal(M('https://abc.supabase.co/auth/v1/', 'https://abc.supabase.co/'), true);
  assert.equal(M('https://evil.supabase.co/auth/v1', 'https://abc.supabase.co'), false);
  assert.equal(M('', 'https://abc.supabase.co'), false);
  assert.equal(M('https://abc.supabase.co/auth/v1', ''), false);
});

console.log(`\n${passed} passed`);
