# 📦 링크박스 (LinkBox) v1.0

**URL 하나만 알면 iPhone · Android · 태블릿 · PC 어디서나 바로 열리는 로컬 우선(Local-First) 링크 보관함(PWA).**

잠깐 볼 링크(`📥 임시 보관`)와 계속 쓸 링크(`⭐ 북마크`)를 나눠 담고, 오래된 미열람 링크를 정리하는 데 초점을 맞췄습니다.

- 라이브: <https://jongdary2.github.io/linkbox/>
- 저장소: <https://github.com/jongdary2/linkbox>

## 🔒 개인정보 · 데이터 안내

- **모든 링크는 각 사용자의 브라우저 안(IndexedDB, 불가 시 localStorage)에만 저장됩니다.** 서버로 보내지 않으며, 이 사이트는 어떤 링크를 저장했는지 알 수 없습니다.
- 이 저장소에는 **앱 코드와 실명·개인정보가 없는 더미 샘플 데이터**만 들어 있습니다.
- 브라우저 데이터를 지우면 저장된 링크도 함께 사라지므로 설정(⚙️)에서 가끔 **JSON 백업**을 받아 두세요.

## ✨ 기능 (v1.0)

| 영역 | 내용 |
| --- | --- |
| 2축 보관함 | `📥 임시 보관` / `⭐ 북마크` / `전체` 탭 + 건수 배지, 기본 저장 위치는 임시 보관 |
| 한 번에 정리 | `⭐ 북마크로 승격` / `📥 임시로 이동`, `✓ 읽음(정리)` / `↩ 안 봄으로`, `📌 상단 고정`, 편집, 삭제(실행 취소) |
| 오래된 미열람 | 임시 보관 탭에서 `전체` · `7일+` · `30일+` 필터 |
| 빠른 저장 | `＋ 링크 추가` 시트, `📋 클립보드 붙여넣기`, 제목 비워두면 도메인으로 자동 저장 |
| 공유 연동 | `?add=URL&title=...&note=...` URL 파라미터(iPhone 단축어), Android PWA `share_target` |
| 자동 출처 감지 | YouTube, Instagram, X, Threads, 네이버 블로그/카페/기타, 카카오, 쿠팡, 당근, GitHub, Notion, 채용(고용24·사람인 등), 뉴스, 일반 웹 |
| 정리·검색 | 폴더(컬렉션) 생성·필터, 태그 필터, 출처 필터, 즉시 검색(제목·메모·URL·태그·도메인) |
| 정렬·보기 | 최신순 / 오래된순 / 고정 우선, 카드형 / 컴팩트 목록형 |
| 백업·복원 | JSON 내보내기/불러오기(중복 URL 병합 선택), 브라우저 북마크 HTML(Netscape `<DT><A HREF=...>`) 가져오기, 샘플 다시 넣기, 전체 초기화 |
| 디자인 | 모바일 우선(375~430px), 태블릿·PC 2~3열 그리드, 틸(#0f766e) 포인트, 라이트/다크 모드(시스템 설정 기본) |

## 📱 iPhone 단축어로 공유 시트에서 한 번에 저장

1. 단축어 앱에서 **URL 열기** 동작을 추가하고 URL 칸에 `https://jongdary2.github.io/linkbox/?add=` 뒤에 **단축어 입력** 변수를 붙입니다.
2. 단축어 이름을 정한 뒤 정보(i)에서 **공유 시트에 표시**를 켭니다.
3. 아무 앱에서나 공유 → 단축어를 누르면 저장 창이 주소가 채워진 채로 열립니다.

앱 안의 ⚙️ 설정 → **홈 화면 추가 & 단축어 설정 안내**에서도 같은 내용을 그림처럼 따라 할 수 있게 안내합니다.

## 🗂 데이터 스키마 (IndexedDB `linkbox`)

모든 레코드는 이후 v2.0 로그인·동기화(Supabase 등)를 붙일 때 구조를 바꾸지 않아도 되도록 설계했습니다.

```
links    { id(UUID v4), url, title, note, kind('temp'|'bookmark'), read, pinned,
           folderId, tags[], source, createdAt, updatedAt, deletedAt, syncState }
folders  { id, name, createdAt, updatedAt, deletedAt, syncState }
meta     { key, value }   // 예: seeded
```

- `deletedAt`이 있으면 소프트 삭제(목록에서 숨김) — 동기화 시 삭제 전파용
- `syncState`는 현재 `'local'` — v2.0에서 `'pending'` / `'synced'`로 확장 예정

## 🧱 파일 구성

```
index.html               화면 뼈대
css/styles.css           스타일 (라이트/다크, 반응형)
js/db.js                 IndexedDB 래퍼 (+ localStorage 대체)
js/sources.js            도메인 기반 출처 감지 규칙
js/samples.js            첫 방문용 더미 샘플 12건
js/app.js                UI·상태·백업·공유 파라미터 처리
manifest.webmanifest     PWA 매니페스트 (share_target 포함)
sw.js                    서비스 워커 (오프라인 캐시)
icons/                   앱 아이콘 (192/512/maskable/apple-touch)
```

외부 CDN·폰트·라이브러리 의존이 없어 오프라인에서도 그대로 동작합니다.

## 🛠 로컬에서 열기

```bash
# 아무 정적 서버로 실행 (예: Python)
python3 -m http.server 8080
# 브라우저에서 http://localhost:8080/
```
