# 📦 링크박스 (LinkBox) v1.1

**URL 하나만 알면 iPhone · Android · 태블릿 · PC 어디서나 바로 열리는 로컬 우선(Local-First) 링크 보관함(PWA).**

잠깐 볼 링크(`📥 임시 보관`)와 계속 쓸 링크(`⭐ 북마크`)를 나눠 담고, 오래된 미열람 링크를 정리하는 데 초점을 맞췄습니다. v1.1에서는 **보안 강화 · 0원 한국어 태그 자동 추천 · 모바일 공유 엣지 케이스 · 선택적 Supabase 무료 동기화 준비**를 더했습니다. 설정을 비워 두면 지금처럼 **이 기기 브라우저(IndexedDB)에만 저장**됩니다.

- 라이브: <https://jongdary2.github.io/linkbox/>
- 저장소: <https://github.com/jongdary2/linkbox>

## 🔒 개인정보 · 데이터 안내

- **기본은 모든 링크가 각 사용자의 브라우저 안(IndexedDB, 불가 시 localStorage)에만 저장됩니다.** 서버로 보내지 않습니다.
- **Supabase 동기화는 선택 사항**입니다. 설정(⚙️)에 본인 프로젝트 URL과 Publishable(Anon) 공개 키를 넣고 이메일 인증으로 로그인해야만 켜집니다. 동기화를 켜면 링크는 본인 Supabase 프로젝트의 본인 계정 행에만 저장되며 RLS(Row Level Security)로 보호됩니다.
- 이 저장소에는 **앱 코드와 실명·개인정보가 없는 더미 샘플 데이터**만 들어 있습니다. 실제 API 키·비밀번호·이메일은 없습니다.
- 브라우저 데이터를 지우면 저장된 링크도 함께 사라지므로 설정(⚙️)에서 가끔 **JSON 백업**을 받아 두세요.

## ✨ 기능

| 영역 | 내용 |
| --- | --- |
| 2축 보관함 | `📥 임시 보관` / `⭐ 북마크` / `전체` 탭 + 건수 배지, 기본 저장 위치는 임시 보관 |
| 한 번에 정리 | `⭐ 북마크로 승격` / `📥 임시로 이동`, `✓ 읽음(정리)` / `↩ 안 봄으로`, `📌 상단 고정`, 편집, 삭제(실행 취소) |
| 오래된 미열람 | 임시 보관 탭에서 `전체` · `7일+` · `30일+` 필터 |
| 빠른 저장 | `＋ 링크 추가` 시트, `📋 클립보드 붙여넣기`, 제목 비워두면 도메인으로 자동 저장 |
| 공유 연동 | `?add=URL&title=...&note=...` URL 파라미터(iPhone 단축어), Android PWA `share_target`(GET) |
| 자동 출처 감지 | YouTube, Instagram, X, Threads, 네이버 블로그/카페/기타, 카카오, 쿠팡, 당근, GitHub, Notion, 채용(고용24·사람인 등), 뉴스, 일반 웹 |
| 정리·검색 | 폴더(컬렉션) 생성·필터, 태그 필터, 출처 필터, 즉시 검색(제목·메모·URL·태그·도메인) |
| 정렬·보기 | 최신순 / 오래된순 / 고정 우선, 카드형 / 컴팩트 목록형 |
| 백업·복원 | JSON 내보내기/불러오기(중복 URL 병합 선택), 브라우저 북마크 HTML 가져오기, 샘플 다시 넣기, 전체 초기화 |
| 디자인 | 모바일 우선(375~430px), 태블릿·PC 2~3열 그리드, 틸(#0f766e) 포인트, 라이트/다크 모드(시스템 설정 기본) |
| **보안(v1.1)** | 공용 URL 검증·정규화(`js/url.js`), `javascript:`/`data:`·제어문자·자격증명 URL 차단, 모든 동적 출력 `textContent` 렌더링, 외부 링크 `target="_blank" rel="noopener noreferrer"` + 클릭 직전 스킴 재검증, meta CSP |
| **태그 추천(v1.1)** | `Intl.Segmenter('ko',{granularity:'word'})` + 조사·불용어 제거 + 도메인/경로/제목 규칙 + 동의어 + 학습. 상위 3개 추천 칩(클릭할 때만 적용, 자동 적용 없음), "추천 안 함" |
| **모바일(v1.1)** | `visibilitychange`/`focus`/`pageshow`에서 `?add=` 재확인, `decodeURIComponent` try/catch, 처리 후 `history.replaceState`로 쿼리 제거, 정규화 URL 중복 시 "이미 저장된 링크예요", 공유 텍스트 내 첫 URL 추출 |
| **선택 동기화(v1.1)** | 외부 CDN 없는 Supabase Auth/REST HTTP 클라이언트, 이메일 OTP 6자리 코드(기본)+매직링크(보조), ownerTag 분리, 오프라인 outbox + 다중 탭 리더, `server_updated_at` LWW(톰스톤 포함), 낙관적 잠금 실패 시 pull→재병합→재시도, 충돌 기록 7일·상한 50건, 로그인 병합 미리보기 |

## 🆕 v1.1 변경사항

- `js/url.js` — 저장·`?add=`·`share_target`·중복 판정·병합이 모두 쓰는 단일 `normalizeUrl()` / `cleanUrl()` / `extractUrls()`.
  - 제어문자 제거 → `new URL()` → `http:`/`https:`만 허용 → 자격증명(`user:pass@`) URL 거부.
  - 정규화 키: 호스트 소문자, `www.` 제거, 끝 슬래시 제거, `utm_*`·`fbclid`·`gclid` 제거, 해시 제외.
- `js/db.js` — IndexedDB v2: `links`, `folders`, `meta`, `outbox`, `conflicts`, `tag_events`, `sync_meta`. v1.0 레코드에 `ownerTag`·`urlNorm` 등을 기존 값 훼손 없이 보완.
- `js/tag-recommender.js` — 한국 주요 도메인 규칙표(네이버 블로그/카페, 다음 카페, 유튜브, 인스타그램, 브런치, 티스토리, 클리앙, 당근, 중고나라, 쿠팡, 지마켓, 깃허브, 노션 등) + 경로 키워드 + 제목 사전 + 동의어(`유투브`→`유튜브` 등) + 사용자 학습(`accepted`/`rejected`/`manual`/`dismissed`). 거절 페널티는 **(도메인, 태그) 쌍별로만** 적용. 내가 이미 쓴 태그 우선, 새 태그는 상위 3개 중 최대 1개.
- `index.html` — `Content-Security-Policy` meta 적용(`script-src 'self'`, `connect-src 'self' https://*.supabase.co`; `frame-ancestors`는 meta에서 무시되고 콘솔 오류를 내 제외), 인라인 스크립트 제거(`js/theme-init.js`로 이동), 새 스크립트 로드.
- `js/sync.js` — Supabase 무료 동기화 준비(선택형). 외부 라이브러리·CDN을 쓰지 않고 `/auth/v1/*`, `/rest/v1/*`만 직접 호출(CSP `script-src 'self'`, `connect-src 'self' https://*.supabase.co`).
- `js/samples.js` — 샘플 12건에 `urlNorm`·`ownerTag`·동기화 메타 필드 추가(내용·개수 동일).
- `supabase/schema.sql` — v3 확정 SQL(테이블·서버 트리거·RLS·revoke/grant).
- `sw.js` — 캐시 버전 `linkbox-v1.1.1`, 새 JS 전부 캐시 목록에 반영.
- `css/styles.css` — 추천 칩·동기화·충돌 기록·병합 UI 스타일.

## 🗂 데이터 스키마 (IndexedDB `linkbox`, v2)

```
links      { id(UUID v4), url, urlNorm, title, note, kind('temp'|'bookmark'), read, pinned,
             folderId, tags[], source, createdAt, updatedAt, deletedAt, syncState,
             ownerTag('local'|'user:<uid>'), version, serverUpdatedAt, deviceId }
folders    { id, name, createdAt, updatedAt, deletedAt, syncState, ownerTag }
meta       { key, value }        // 예: seeded
outbox     { seq(자동증가), entity('link'|'tag_event'), entityId, id, ownerTag, patch, isInsert, createdAt, attempts }
conflicts  { id, ownerTag, linkId, before, after, createdAt }   // 7일 보관 + 최대 50건
tag_events { id, ownerTag, linkId, tag, action('accepted'|'rejected'|'manual'|'dismissed'), domain, createdAt }
sync_meta  { key, value }        // activeOwnerTag, cursor:<owner>, mergeState, lastSync 등
```

- `deletedAt`이 있으면 소프트 삭제(톰스톤). 하드 삭제하지 않고 `deleted_at` UPDATE로 동기화한다.
- 로컬 전용 필드(`read`, `pinned`, `folderId`)는 서버 스키마에 넣지 않고 기기 안에만 둔다.
- `ownerTag`: 비로그인 데이터는 `local`, 로그인 계정 데이터는 `user:<auth.uid()>`. 계정이 바뀌면 경고 후 이전 로컬 데이터를 삭제할지 묻는다.

## ☁️ Supabase 무료 동기화 켜기 (선택 · 실제 프로젝트는 사용자가 직접 생성)

> 이 저장소에는 실제 키가 없고, 코드만으로 프로젝트를 만들지 않는다. 아래는 사용자가 본인 Supabase 계정에서 하는 최소 단계다.

1. <https://supabase.com> 무료 플랜으로 프로젝트를 하나 만든다. (Free: DB 500MB, MAU 50,000, Egress 5GB+캐시 5GB, 1주 저활동 시 자동 일시중지)
2. 대시보드 **SQL Editor**에서 이 저장소의 [`supabase/schema.sql`](./supabase/schema.sql) 전체를 붙여넣고 실행한다.
3. **Authentication → URL Configuration → Redirect URLs**에 아래만 등록한다(와일드카드 금지).
   - `https://jongdary2.github.io/linkbox/`
   - 로컬 개발 시 `http://localhost:<PORT>/`
4. **Authentication → Email Templates → Magic Link** 본문에 6자리 코드를 쓰려면 `{{ .Token }}`을 포함한다. (기본 템플릿은 매직링크만 보낼 수 있음)
5. **Project Settings → API**에서 **Project URL**과 **Publishable (Anon) 공개 키**를 복사해 앱 설정(⚙️)의 `☁️ 선택적 클라우드 동기화`에 넣고 **연결 설정 저장**을 누른다.
6. 이메일을 넣고 **6자리 인증 코드 받기** → 메일의 코드를 입력하고 **로그인**을 누른다. 처음 로그인하면 로컬 링크 병합 미리보기(`N건 → 중복 병합 M · 새로 올림 K · id 재발급 J · 톰스톤 T`)가 뜨고 **[병합하기]**를 눌러야 올라간다. 로컬의 삭제 기록(톰스톤)과 같은 URL의 살아있는 서버 행이 있으면 서버 링크를 보호하기 위해 로컬 삭제 기록은 무시되며 미리보기에 `로컬 삭제 기록 N건은 서버 링크 보호를 위해 유지(무시)됩니다`로 표시된다.
7. 이후 앱 열기·포커스 복귀·온라인 복귀·수동 `🔄 지금 동기화` 때 outbox를 올리고 증분 pull을 한다. 앱 열기 시 `links`를 1행 `select`하는 가벼운 활동 ping을 보내지만 **무료 프로젝트 일시중지는 100% 막아 주지 않는다.** 경고 메일을 받으면 대시보드에서 프로젝트를 열거나 앱을 실행하고, 일시중지되면 **1년 안에** 대시보드의 **Resume project**로 복구한다.

### 🔑 키 보안 원칙 — Anon(Publishable) vs service_role

- **브라우저에 넣어도 되는 것**: Project URL, Publishable(Anon) 공개 키. 단, **`supabase/schema.sql`의 RLS가 켜져 있을 때만 안전**하다. 정적 사이트(GitHub Pages)는 응답 헤더를 못 쓰므로 `index.html`의 meta CSP로 `script-src 'self'`, `img-src 'self' data:`, `connect-src 'self' https://*.supabase.co`를 걸어 두었다.
- 매직링크 리다이렉트(`#access_token=...`)는 JWT `iss`가 설정한 Project URL(`https://<ref>.supabase.co/auth/v1`)과 다르면 받아들이지 않는다. 현재는 Supabase implicit 흐름을 읽으며, 토큰이 URL 해시·브라우저 기록에 남지 않도록 **향후 Supabase PKCE 흐름(`/auth/v1/token?grant_type=pkce` + `code_challenge`)으로 전환을 권장**한다.
- **절대 넣지 않는 것**: `service_role` 키(RLS 우회), `sb_secret_...` 키, DB 비밀번호, JWT secret. 이 앱은 `service_role` 입력 칸을 만들지 않으며, 설정 검증에서도 `sb_secret_`·`service_role` JWT·anon이 아닌 키를 거부한다. `service_role`은 서버 함수 환경변수에만 쓰는 것이 원칙이며 이 앱에는 서버 함수가 없다.
- `.env`·실제 키·이메일·비밀번호를 저장소에 커밋하지 않는다. 키가 노출되면 Supabase에서 즉시 재발급한다.
- 로그인은 비밀번호 저장 구조가 없고 이메일 OTP(6자리)를 기본으로 한다. iOS Safari와 홈 화면 앱은 저장소가 분리되어 매직링크가 Safari로 열릴 수 있으므로, **홈 화면 앱에서도 같은 이메일로 한 번 로그인**해야 한다.
- 로그아웃 시 ① 이 기기 데이터 유지(비로그인 모드) ② 이 기기 데이터 삭제 후 로그아웃 중 선택한다. 클라우드 데이터는 로그아웃으로 지워지지 않는다.

### 동기화·충돌 규칙 요약

- 모든 쓰기는 먼저 IndexedDB에 저장하고, 로그인 계정이면 `outbox`에 쌓는다. 온라인이 될 때 seq 순서대로 배치 ≤50건을 올리고, 응답을 받은 항목만 ack한다.
- 배치 실패 시 지수 백오프(2초 → 최대 5분). 일시 오류(네트워크·5xx·401/403/408/429)는 **실패한 outbox 항목의 `attempts`만** 올리고 다음 기회에 다시 시도한다. 영구 오류(4xx 중 401/403/408/429 제외, 22xxx·23502/23503/23514 등) 또는 단일 항목 `attempts >= 5`이면 그 항목만 `conflicts`에 `kind: 'sync_error'`로 격리하고 outbox에서 빼서 뒤 항목은 계속 동기화한다. 설정의 `충돌·보류 기록`에 표시된다.
- `tag_events`의 `created_at`은 클라이언트가 보내지 않는다. 서버 default `now()`와 `before insert` 트리거(`clock_timestamp()`)가 시각을 정한다. `tag_events` push가 23503(FK 위반)이면 `link_id: null`로 1회 재시도한다.
- 증분 pull은 `(server_updated_at, id)` / `(created_at, id)` 복합 커서(`or=(ts.gt.T,and(ts.eq.T,id.gt.I))`, `order=ts.asc,id.asc`)로 50건·100건 페이지 경계에서 같은 시각의 행이 빠지지 않는다. `links.server_updated_at`·`tag_events.created_at`은 `clock_timestamp()`로 행마다 실제 기록 시각을 찍는다.
- 병합에서 로컬 톰스톤은 서버에 같은 `url_norm`/`id` 행이 **없을 때만** 새 행으로 올라간다. 서버에 같은 링크 행(살아있음)이 있으면 로컬 삭제 기록을 무시하고 서버 행을 살려 둔다.
- 다중 탭은 Web Locks(`linkbox-sync`)로 한 탭만 동기화하고, 미지원 환경은 BroadcastChannel 하트비트의 가장 작은 tabId가 리더다. 완료 후 `{type:'synced'}`를 브로드캐스트해 다른 탭이 다시 읽는다.
- LWW는 **서버 `server_updated_at`**만 본다. 동률이면 `device_id` 사전순, 그래도 같으면 `id` 사전순. 톰스톤도 같은 비교 대상이다. `client_updated_at`은 표시·병합 보조에만 쓴다.
- 수정은 `PATCH ... ?id=eq.<id>&version=eq.<기대값>` 낙관적 잠금. 반환 행이 0이면 그 행을 pull → 로컬이 바꾼 필드만 재병합 → 새 version으로 재시도(최대 3회). 3회 실패는 `충돌 — 다시 시도` 상태로 남긴다.
- 새 id INSERT가 23505(중복 PK)면 서버 행을 확인해 같은 URL이면 version을 채택해 재병합, 다른 URL이면 로컬 링크에 새 id를 발급해 서버 행을 덮지 않는다.
- 충돌 기록은 `conflicts`에 before/after 스냅샷으로 **7일·최대 50건** 보관하고 설정에서 **이전 값으로 되돌리기**(새 UPDATE)를 제공한다.

## 📱 iPhone 단축어로 공유 시트에서 한 번에 저장

1. 단축어 앱에서 **URL 열기** 동작을 추가하고 URL 칸에 `https://jongdary2.github.io/linkbox/?add=` 뒤에 **단축어 입력** 변수를 붙입니다.
2. 단축어 이름을 정한 뒤 정보(i)에서 **공유 시트에 표시**를 켭니다.
3. 아무 앱에서나 공유 → 단축어를 누르면 저장 창이 주소가 채워진 채로 열립니다.

- 이미 열려 있는 PWA가 백그라운드에 있으면 같은 주소로 다시 불려도 이벤트가 안 올 수 있어 `visibilitychange`·`focus`·`pageshow`에서도 `?add=`를 다시 확인합니다.
- 처리 직후 `history.replaceState`로 쿼리를 지워 새로고침·뒤로가기 중복 저장을 막고, 정규화 URL이 이미 있으면 새로 저장하지 않고 **"이미 저장된 링크예요"**로 안내합니다.
- 단축어의 "URL 열기"는 Safari로 열려 홈 화면 앱과 저장소가 다를 수 있습니다. 로그인 동기화를 켜면 잠시 뒤 서로 합쳐집니다.

## 🤖 Android 공유 시트(`share_target`)

- manifest의 `share_target`은 정적 호스팅 제약상 **GET만** 사용한다(`action: "./"`).
- `url` 파라미터가 있으면 우선, 없으면 `text`에서 첫 `http(s)` URL을 추출한다. 링크가 여러 개면 첫 번째 1개만 불러오고 "N개 중 첫 번째" 안내를 띄운다.
- 공유 시트에는 **PWA를 설치한 경우에만** 나타난다(Android Chrome WebAPK 등).

## 🧪 테스트

저장소에 테스트 스크립트가 포함되어 있습니다. Node 20+에서 실행한다.

```bash
node tests/unit.test.mjs          # normalizeUrl · 태그 추천 · LWW/병합 순수 함수 단위 테스트
python3 tests/browser_smoke.py    # Playwright Chromium 로컬 정적 서버 스모크(390px/데스크톱·XSS·?add=·share_target·콘솔 오류 0건)
python3 tests/browser_sync_mock.py # Supabase REST/Auth 모의 응답으로 OTP 로그인·병합·outbox·LWW·충돌 재병합·톰스톤·복합 커서·오류 격리 검증(외부 네트워크 없음)
```

브라우저 테스트는 `python3 -m http.server`로 저장소를 띄우고 Playwright Chromium으로 확인합니다. 외부 네트워크·실제 Supabase 프로젝트는 쓰지 않습니다.

## 🧱 파일 구성

```
index.html               화면 뼈대 (CSP meta, 인라인 스크립트 없음)
css/styles.css           스타일 (라이트/다크, 반응형, v1.1 UI)
js/theme-init.js         첫 화면 테마 적용 (외부 스크립트)
js/url.js                공용 URL 검증·정규화·URL 추출
js/db.js                 IndexedDB v2 래퍼 (+ localStorage 대체)
js/sources.js            도메인 기반 출처 감지 규칙
js/samples.js            첫 방문용 더미 샘플 12건
js/tag-recommender.js    0원 한국어 태그 자동 추천·학습
js/sync.js               선택적 Supabase Auth/REST 동기화 클라이언트
js/app.js                UI·상태·백업·공유 파라미터 처리
manifest.webmanifest     PWA 매니페스트 (share_target GET 포함)
sw.js                    서비스 워커 (오프라인 캐시 v1.1.1)
supabase/schema.sql      Supabase SQL 스키마 · 트리거 · RLS (자리표시자만)
tests/                   단위·브라우저 스모크 테스트
icons/                   앱 아이콘 (192/512/maskable/apple-touch)
```

외부 CDN·폰트·라이브러리 의존이 없어 오프라인에서도 그대로 동작합니다.

## 🛠 로컬에서 열기

```bash
# 아무 정적 서버로 실행 (예: Python)
python3 -m http.server 8080
# 브라우저에서 http://localhost:8080/
```

## 📌 알려진 한계

- 실제 iPhone 단축어·Android 공유 시트 동작은 **실기기 확인이 필요**하다(브라우저 자동 테스트는 파라미터 동작까지만 검증).
- 실제 Supabase 프로젝트 생성·SQL 적용·RLS 시나리오 검증은 사용자 계정에서 해야 한다(이 저장소는 SQL 파일과 클라이언트 코드만 제공).
- Supabase 무료 프로젝트의 1주일 저활동 자동 일시중지는 앱의 활동 ping으로 가능성을 낮출 뿐 보장되지 않는다.
