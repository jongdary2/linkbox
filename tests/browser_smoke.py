#!/usr/bin/env python3
"""LinkBox v1.1 브라우저 스모크 테스트 (Playwright Chromium · 로컬 정적 서버만 사용 · 실제 외부 요청 없음)
실행 예:
  python3 tests/browser_smoke.py
환경변수:
  LINKBOX_SHOTS_DIR  스크린샷 저장 폴더 (기본 /tmp/linkbox_screens)
  CHROMIUM_EXE       Chromium 실행 파일 경로 (기본 Playwright 번들)
"""
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import quote

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SHOTS = Path(os.environ.get("LINKBOX_SHOTS_DIR", "/tmp/linkbox_screens"))
SHOTS.mkdir(parents=True, exist_ok=True)

# 컨테이너에 시스템 라이브러리가 없을 때를 위한 로컬 추출 라이브러리 경로(있으면 사용)
LOCAL_LIBS = "/workspace/tmp/nssroot/usr/lib/x86_64-linux-gnu"
if os.path.isdir(LOCAL_LIBS):
    os.environ["LD_LIBRARY_PATH"] = LOCAL_LIBS + ":/usr/lib/x86_64-linux-gnu"
DEFAULT_EXE = "/workspace/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell"
EXE = os.environ.get("CHROMIUM_EXE") or (DEFAULT_EXE if os.path.exists(DEFAULT_EXE) else None)


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def wait_port(port, timeout=10):
    end = time.time() + timeout
    while time.time() < end:
        s = socket.socket()
        s.settimeout(0.2)
        try:
            s.connect(("127.0.0.1", port))
            s.close()
            return True
        except Exception:
            time.sleep(0.1)
        finally:
            try:
                s.close()
            except Exception:
                pass
    return False


def check(cond, msg):
    if not cond:
        raise AssertionError(msg)
    print("ok -", msg)


def main():
    port = free_port()
    srv = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(port), "--bind", "127.0.0.1"],
        cwd=str(ROOT),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    base = f"http://127.0.0.1:{port}/"
    try:
        if not wait_port(port):
            raise RuntimeError("static server did not start")
        with sync_playwright() as p:
            launch_kwargs = {"headless": True, "args": ["--no-sandbox"]}
            if EXE:
                launch_kwargs["executable_path"] = EXE
            browser = p.chromium.launch(**launch_kwargs)
            ctx = browser.new_context(viewport={"width": 390, "height": 844}, accept_downloads=True)
            page = ctx.new_page()
            console_errors = []
            page_errors = []
            page.on("pageerror", lambda e: page_errors.append(str(e)))
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)

            # 1) 첫 로드 · 샘플 12건 · CSP meta
            page.goto(base, wait_until="load")
            page.wait_for_selector(".card")
            page.wait_for_timeout(300)
            counts = page.locator(".tab .tab-count").all_inner_texts()
            check(counts == ["6", "6", "12"], f"임시 6/북마크 6/전체 12 탭 건수 (실제 {counts})")
            check(page.locator(".card").count() == 6, "기본 임시 보관 탭에 샘플 6건 표시")
            page.click('.tab[data-tab="all"]')
            page.wait_for_timeout(100)
            check(page.locator(".card").count() == 12, "전체 탭에서 더미 샘플 12건 렌더링")
            page.click('.tab[data-tab="temp"]')
            csp = page.locator('meta[http-equiv="Content-Security-Policy"]').get_attribute("content")
            check("script-src 'self'" in csp and "connect-src 'self' https://*.supabase.co" in csp, "CSP meta 적용")
            check("img-src 'self' data:;" in csp and "img-src 'self' data: https:" not in csp, f"CSP img-src는 self·data만 허용 (실제 {csp})")
            note = page.locator("#privacy-note").inner_text()
            check("이 기기 브라우저 안에만" in note, "기본 로컬 저장 안내 문구")
            sw = page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
            check(sw, "390px 모바일 가로 넘침 없음")
            page.screenshot(path=str(SHOTS / "01_mobile_390_light.png"), full_page=True)

            # 2) 다크모드
            page.click("#btn-theme")
            page.wait_for_timeout(120)
            check(page.locator("html").get_attribute("data-theme") == "dark", "다크모드 전환")
            page.screenshot(path=str(SHOTS / "02_mobile_390_dark.png"), full_page=True)
            page.click("#btn-theme")

            # 3) ?add= 프리필 + 쿼리 제거 + XSS 제목 + 중복 정규화 안내
            xss_title = '<img src=x onerror="window.__xss=1"> 테스트'
            add_url = "https://www.example.com/article/?utm_source=newsletter#frag"
            page.goto(base + "?add=" + quote(add_url, safe="") + "&title=" + quote(xss_title, safe=""), wait_until="load")
            page.wait_for_selector("#link-form")
            check(page.evaluate("location.search") == "", "?add 처리 후 history.replaceState로 쿼리 제거")
            check(page.input_value("#f-url") == add_url, "?add URL 프리필(원본 보존)")
            check(page.input_value("#f-title") == xss_title, "?add 제목 프리필(문자 그대로)")
            check(page.evaluate("document.querySelectorAll('#link-form img').length") == 0, "제목의 img 페이로드가 DOM 요소가 되지 않음")
            check(page.evaluate("typeof window.__xss") == "undefined", "?add XSS 미실행")
            page.click("#btn-save")
            page.wait_for_selector("#sheet-backdrop", state="hidden")
            page.fill("#search", "example.com")
            page.wait_for_timeout(100)
            card_titles = page.locator(".card-title").all_inner_texts()
            check(any(xss_title in t for t in card_titles), "XSS 제목이 텍스트로만 저장·표시됨")
            check(page.locator(".card img").count() == 0, "카드에 주입된 img 요소 없음")
            check(page.evaluate("typeof window.__xss") == "undefined", "저장 후 XSS 미실행")
            page.fill("#search", "")

            dup_url = "https://example.com/article?utm_medium=email&fbclid=1"
            page.goto(base + "?add=" + quote(dup_url, safe=""), wait_until="load")
            page.wait_for_timeout(400)
            toast_txt = page.locator("#toast").inner_text()
            check("이미 저장된 링크예요" in toast_txt, "정규화 URL 중복 감지 → '이미 저장된 링크예요' 안내")
            check(page.locator("#sheet-backdrop").is_hidden(), "중복 ?add는 새 저장 시트를 열지 않음")
            check(page.evaluate("location.search") == "", "중복 ?add 후에도 쿼리 제거")
            page.screenshot(path=str(SHOTS / "03_duplicate_toast_mobile.png"), full_page=False)

            # 4) share_target 텍스트에서 첫 URL 추출 + 여러 개 안내
            share_text = "공유합니다 https://example.org/share-one 그리고 https://example.org/share-two"
            page.goto(base + "?text=" + quote(share_text, safe="") + "&title=" + quote("공유 제목", safe=""), wait_until="load")
            page.wait_for_selector("#link-form")
            check(page.input_value("#f-url") == "https://example.org/share-one", "share_target text에서 첫 http(s) URL 추출")
            check("2개 중 첫 번째" in page.locator(".share-note").inner_text(), "여러 URL 중 첫 번째만 불러왔다는 안내")
            check(page.evaluate("location.search") == "", "share_target 처리 후 쿼리 제거")
            page.click("#btn-save")
            page.wait_for_selector("#sheet-backdrop", state="hidden")
            page.wait_for_timeout(120)
            check(any("공유 제목" in t for t in page.locator(".card-title").all_inner_texts()), "공유 링크 저장 완료")

            # 4-1) 비인코딩 ?add= 주소: &와 +가 끊기지 않고 원본 주소 그대로 프리필
            raw_add_url = "https://example.com/?a=1&b=2&c=x+y"
            page.goto(base + "?add=" + raw_add_url, wait_until="load")
            page.wait_for_selector("#link-form")
            check(page.input_value("#f-url") == raw_add_url, f"비인코딩 ?add= URL의 &와 +가 보존됨 (실제 {page.input_value('#f-url')})")
            check(page.evaluate("location.search") == "", "비인코딩 ?add= 처리 후 쿼리 제거")
            page.click("#sheet-close")
            page.wait_for_selector("#sheet-backdrop", state="hidden")
            page.wait_for_timeout(120)

            # 5) 폼 URL 검증(javascript:/data:) + XSS + 태그 추천 칩 + 추천 안 함
            page.click("#fab")
            page.wait_for_selector("#link-form")
            for bad in ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "https://user:pass@example.com/x"]:
                page.fill("#f-url", bad)
                page.fill("#f-title", "나쁜 링크")
                page.click("#btn-save")
                page.wait_for_timeout(80)
                check("http(s) 주소만 저장할 수 있어요" in page.locator("#form-error").inner_text(), f"위험 URL 거부: {bad[:24]}")
            page.fill("#f-url", "https://m.youtube.com/watch?v=unique123")
            xss2 = '<b onmouseover="window.__xss=3">파이썬 강의 영상</b>'
            page.fill("#f-title", xss2)
            page.fill("#f-note", '<img src=x onerror="window.__xss=4">메모')
            page.fill("#f-tags", '<svg onload="window.__xss=5">, 강의')
            page.wait_for_selector("#tag-rec-box:not([hidden])", timeout=5000)
            rec_chips = page.locator("#tag-rec-chips .rec-chip")
            check(1 <= rec_chips.count() <= 3, f"추천 태그 칩 상위 3개 이내 표시 ({rec_chips.count()})")
            first_tag = rec_chips.first.get_attribute("data-rec-tag")
            rec_chips.first.click()
            page.wait_for_timeout(100)
            check(first_tag in page.input_value("#f-tags"), "추천 칩 클릭 시에만 태그에 추가")
            check(page.locator("#btn-tag-dismiss").is_visible(), "'추천 안 함' 버튼 존재")
            # tag_events 저장(accepted) 확인
            ev_count = page.evaluate(
                """async () => new Promise((res, rej) => {
                    const r = indexedDB.open('linkbox');
                    r.onerror = () => rej(r.error);
                    r.onsuccess = () => {
                        const tx = r.result.transaction('tag_events', 'readonly');
                        const q = tx.objectStore('tag_events').getAll();
                        q.onsuccess = () => res(q.result);
                        q.onerror = () => rej(q.error);
                    };
                })"""
            )
            check(any(e.get("action") == "accepted" and e.get("tag") == first_tag for e in ev_count), "추천 수락이 tag_events에 학습 기록됨")
            page.click("#btn-save")
            page.wait_for_selector("#sheet-backdrop", state="hidden")
            page.fill("#search", "파이썬")
            page.wait_for_timeout(100)
            check(page.locator(".card").count() >= 1, "새 링크 저장")
            title_txt = page.locator(".card-title").first.inner_text()
            check(xss2 in title_txt, "폼 XSS 제목이 문자 그대로 표시")
            check(page.locator(".card b").count() == 0 and page.locator(".card img").count() == 0 and page.locator(".card svg").count() == 0, "카드에 b/img/svg 페이로드 요소 없음")
            check(page.evaluate("typeof window.__xss") == "undefined", "폼 XSS 미실행")
            page.fill("#search", "")
            page.wait_for_timeout(80)

            # 추천 안 함(dismissed) 학습
            page.click("#fab")
            page.wait_for_selector("#link-form")
            page.fill("#f-url", "https://blog.naver.com/user/1")
            page.fill("#f-title", "제주 여행 후기")
            page.wait_for_selector("#tag-rec-box:not([hidden])", timeout=5000)
            page.click("#btn-tag-dismiss")
            page.wait_for_timeout(100)
            check(page.locator("#tag-rec-box").is_hidden(), "'추천 안 함' 클릭 시 추천 박스 숨김")
            ev2 = page.evaluate(
                """async () => new Promise((res, rej) => {
                    const r = indexedDB.open('linkbox');
                    r.onerror = () => rej(r.error);
                    r.onsuccess = () => {
                        const tx = r.result.transaction('tag_events', 'readonly');
                        const q = tx.objectStore('tag_events').getAll();
                        q.onsuccess = () => res(q.result);
                        q.onerror = () => rej(q.error);
                    };
                })"""
            )
            check(any(e.get("action") == "dismissed" for e in ev2), "'추천 안 함' dismissed 학습 기록됨")
            page.click("#sheet-close")
            page.wait_for_timeout(150)

            # 6) 기존 v1.0 기능: 2축 승격 · 읽음 · 검색 · JSON 내보내기 · HTML 가져오기
            page.click('.tab[data-tab="temp"]')
            page.wait_for_timeout(100)
            temp_before = int(page.locator('.tab[data-tab="temp"] .tab-count').inner_text())
            bm_before = int(page.locator('.tab[data-tab="bookmark"] .tab-count').inner_text())
            page.locator('[data-act="promote"]').first.click()
            page.wait_for_timeout(150)
            temp_after = int(page.locator('.tab[data-tab="temp"] .tab-count').inner_text())
            bm_after = int(page.locator('.tab[data-tab="bookmark"] .tab-count').inner_text())
            check(temp_after == temp_before - 1 and bm_after == bm_before + 1, "임시→북마크 승격 동작")
            if page.locator('[data-act="read"]').count() > 0:
                page.locator('[data-act="read"]').first.click()
                page.wait_for_timeout(120)
                check(page.locator('[data-act="read"]').first.get_attribute("aria-pressed") == "true", "읽음(정리) 토글 동작")
            page.fill("#search", "MDN")
            page.wait_for_timeout(100)
            check(page.locator(".card").count() >= 1 and "MDN" in page.locator(".card-title").first.inner_text(), "검색 동작")
            page.click("#search-clear")
            page.wait_for_timeout(80)

            page.click("#btn-settings")
            page.wait_for_selector("#btn-export")
            with page.expect_download() as dl_info:
                page.click("#btn-export")
            dl = dl_info.value
            dl_path = SHOTS / "linkbox-export.json"
            dl.save_as(str(dl_path))
            exported = json.loads(dl_path.read_text(encoding="utf-8"))
            check(exported.get("app") == "LinkBox" and exported.get("version") == "1.1" and len(exported.get("links", [])) >= 12, "JSON 백업 내보내기")

            html_file = Path(tempfile.gettempdir()) / "linkbox_test_bookmarks.html"
            html_file.write_text(
                '<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><p>'
                '<DT><A HREF="https://www.w3.org/" ADD_DATE="1700000000">W3C &amp; Standards</A>'
                '<DT><A HREF="javascript:alert(1)">bad</A>'
                '</p></DL>',
                encoding="utf-8",
            )
            page.set_input_files("#file-html", str(html_file))
            page.wait_for_timeout(500)
            toast_imp = page.locator("#toast").inner_text()
            check("불러옴" in toast_imp, f"브라우저 북마크 HTML 가져오기 ({toast_imp})")

            # 설정·가이드 안내 문구
            txt_settings = page.locator("#sheet-body").inner_text()
            check("service_role" in txt_settings and "1주일" in txt_settings and "1년 안에" in txt_settings, "설정에 Supabase 일시중지·키 금지 안내")
            check("Safari와 홈 화면 앱의 저장소" in txt_settings, "설정에 iOS 저장소 분리 안내")
            page.click("#btn-guide")
            page.wait_for_selector("#btn-guide-done")
            page.wait_for_timeout(120)
            txt_guide = page.locator("#sheet-body").inner_text()
            check("Safari와 홈 화면 앱의 저장소" in txt_guide and "1년 안에" in txt_guide and "Resume" in txt_guide, "도움말에 iOS 저장소 분리·Resume 안내")
            page.click("#btn-back-settings")
            page.wait_for_selector("#sync-url")

            # 7) Supabase 연결 설정 UI 검증(실제 네트워크 호출 없음)
            page.fill("#sync-url", "http://evil.example.com")
            page.fill("#sync-key", "sb_publishable_dummy_placeholder")
            page.click("#btn-sync-connect")
            page.wait_for_timeout(150)
            check("형식" in page.locator("#sync-msg").inner_text(), "허용되지 않은 Project URL 거부")
            page.fill("#sync-url", "https://dummy-project.supabase.co")
            page.fill("#sync-key", "sb_secret_should_never_be_used")
            page.click("#btn-sync-connect")
            page.wait_for_timeout(150)
            check("비밀 키는 사용할 수 없어요" in page.locator("#sync-msg").inner_text(), "secret 키 입력 거부")
            page.fill("#sync-key", "sb_publishable_dummy_placeholder_key")
            page.click("#btn-sync-connect")
            page.wait_for_selector("#sync-email")
            page.wait_for_timeout(150)
            stored_cfg = page.evaluate("JSON.parse(localStorage.getItem('linkbox.sync.config') || 'null')")
            check(stored_cfg and stored_cfg["url"] == "https://dummy-project.supabase.co", "연결 설정 저장(브라우저 로컬)")
            check("dummy-project.supabase.co" in page.locator("#sheet-body").inner_text(), "연결 후 프로젝트 표시")
            page.click("#btn-sync-clear")
            page.wait_for_selector("#confirm-ok")
            page.click("#confirm-ok")
            page.wait_for_selector("#sync-url")
            check(page.evaluate("localStorage.getItem('linkbox.sync.config')") is None, "연결 해제 시 설정 제거")
            page.click("#sheet-close")
            page.wait_for_timeout(200)

            # 8) HTML 가져오기 결과 검색 확인
            page.fill("#search", "W3C")
            page.wait_for_timeout(120)
            check(page.locator(".card").count() == 1 and "W3C & Standards" in page.locator(".card-title").first.inner_text(), "HTML 가져오기 결과 표시(엔티티 디코딩)")
            page.click("#search-clear")

            # 9) 데스크톱 렌더링
            page.set_viewport_size({"width": 1280, "height": 900})
            page.wait_for_timeout(200)
            page.screenshot(path=str(SHOTS / "04_desktop_1280.png"), full_page=True)

            # 10) 콘솔 오류 0건
            check(len(page_errors) == 0, f"pageerror 0건 (실제 {page_errors[:3]})")
            check(len(console_errors) == 0, f"콘솔 오류 0건 (실제 {console_errors[:5]})")

            browser.close()
        print("BROWSER_SMOKE_OK")
    finally:
        srv.terminate()
        try:
            srv.wait(timeout=5)
        except Exception:
            srv.kill()


if __name__ == "__main__":
    main()
