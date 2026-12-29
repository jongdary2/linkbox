#!/usr/bin/env python3
"""LinkBox v1.1 Supabase 동기화 모의(Mock) 브라우저 테스트
- 실제 Supabase·외부 네트워크를 쓰지 않는다. Playwright route로 https://dummy-project.supabase.co 응답을 모의한다.
- 검증: OTP 로그인 → 로컬 병합 미리보기/병합 → outbox insert → 실패 후 재시도 → LWW pull → 낙관적 잠금 충돌 재병합 →
  충돌 기록/되돌리기 → 톰스톤 pull. 더미 값만 사용한다.
"""
import json
import os
import socket
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
LOCAL_LIBS = "/workspace/tmp/nssroot/usr/lib/x86_64-linux-gnu"
if os.path.isdir(LOCAL_LIBS):
    os.environ["LD_LIBRARY_PATH"] = LOCAL_LIBS + ":/usr/lib/x86_64-linux-gnu"
DEFAULT_EXE = "/workspace/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell"
EXE = os.environ.get("CHROMIUM_EXE") or (DEFAULT_EXE if os.path.exists(DEFAULT_EXE) else None)
PROJECT_HOST = "dummy-project.supabase.co"
UID = "11111111-1111-4111-8111-111111111111"
EMAIL = "tester@example.com"
PATCH_KEYS = ["url", "url_norm", "title", "memo", "tags", "bucket", "deleted_at"]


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


class MockSupabase:
    def __init__(self):
        self.links = {}
        self.tag_events = {}
        self.tick = 0
        self.fail_post = False

    def next_ts(self):
        self.tick += 1
        base = datetime(2026, 12, 29, 10, 0, 0, tzinfo=timezone.utc)
        return (base + timedelta(seconds=self.tick)).isoformat()

    def cors(self):
        return {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Headers": "*",
            "Access-Control-Allow-Methods": "GET,POST,PATCH,OPTIONS",
        }

    def fulfill_json(self, route, status, obj):
        headers = self.cors()
        headers["Content-Type"] = "application/json"
        route.fulfill(status=status, headers=headers, body="" if obj is None else json.dumps(obj))

    def parse_filters(self, q):
        filters = []
        for key, vals in q.items():
            if key in ("select", "order", "limit", "offset"):
                continue
            v = vals[0]
            op, _, val = v.partition(".")
            filters.append((key, op, val))
        return filters

    def apply_filters(self, rows, filters):
        out = []
        for r in rows:
            ok = True
            for key, op, val in filters:
                rv = r.get(key)
                if op == "eq":
                    if str(rv) != val:
                        ok = False
                        break
                elif op == "gt":
                    if not rv or rv <= val:
                        ok = False
                        break
            if ok:
                out.append(r)
        return out

    def sort_rows(self, rows, order):
        if not order:
            return rows
        parts = order.split(",")
        out = list(rows)
        for part in reversed(parts):
            field, _, direction = part.partition(".")
            out.sort(key=lambda r: (r.get(field) or ""), reverse=(direction == "desc"))
        return out

    def handle(self, route, request):
        url = urlparse(request.url)
        path = url.path
        q = parse_qs(url.query, keep_blank_values=True)
        method = request.method
        if method == "OPTIONS":
            route.fulfill(status=204, headers=self.cors(), body="")
            return
        body = None
        if request.post_data:
            try:
                body = json.loads(request.post_data)
            except Exception:
                body = None

        if path == "/auth/v1/otp":
            self.fulfill_json(route, 200, {})
            return
        if path == "/auth/v1/verify":
            if body and body.get("token") == "123456" and body.get("email", "").lower() == EMAIL:
                self.fulfill_json(route, 200, {
                    "access_token": "mock-access-token",
                    "refresh_token": "mock-refresh-token",
                    "expires_in": 3600,
                    "user": {"id": UID, "email": EMAIL},
                })
            else:
                self.fulfill_json(route, 400, {"code": "otp_expired", "message": "invalid otp"})
            return
        if path == "/auth/v1/token":
            self.fulfill_json(route, 200, {
                "access_token": "mock-access-token-2",
                "refresh_token": "mock-refresh-token-2",
                "expires_in": 3600,
                "user": {"id": UID, "email": EMAIL},
            })
            return
        if path == "/auth/v1/logout":
            route.fulfill(status=204, headers=self.cors(), body="")
            return

        if path == "/rest/v1/links":
            filters = self.parse_filters(q)
            if method == "GET":
                rows = self.apply_filters(list(self.links.values()), filters)
                rows = self.sort_rows(rows, (q.get("order") or [""])[0])
                offset = int((q.get("offset") or ["0"])[0])
                limit = int((q.get("limit") or ["1000"])[0])
                rows = rows[offset:offset + limit]
                self.fulfill_json(route, 200, rows)
                return
            if method == "POST":
                if self.fail_post:
                    self.fulfill_json(route, 500, {"code": "mock_fail", "message": "temporary failure"})
                    return
                if not body or not body.get("id"):
                    self.fulfill_json(route, 400, {"message": "missing id"})
                    return
                if body["id"] in self.links:
                    self.fulfill_json(route, 409, {"code": "23505", "message": "duplicate key value violates unique constraint"})
                    return
                row = {
                    "id": body["id"],
                    "owner_id": body.get("owner_id"),
                    "url": body.get("url"),
                    "url_norm": body.get("url_norm"),
                    "title": body.get("title"),
                    "memo": body.get("memo"),
                    "tags": body.get("tags") or [],
                    "bucket": body.get("bucket") or "temp",
                    "client_updated_at": body.get("client_updated_at") or self.next_ts(),
                    "server_updated_at": self.next_ts(),
                    "deleted_at": body.get("deleted_at"),
                    "device_id": body.get("device_id"),
                    "version": 1,
                }
                self.links[row["id"]] = row
                self.fulfill_json(route, 201, [row])
                return
            if method == "PATCH":
                if self.fail_post:
                    self.fulfill_json(route, 500, {"code": "mock_fail", "message": "temporary failure"})
                    return
                targets = self.apply_filters(list(self.links.values()), filters)
                # version=eq. 필터가 targets에 이미 적용되어 있다.
                out = []
                for row in targets:
                    for k in PATCH_KEYS:
                        if body and k in body:
                            row[k] = body[k]
                    if body and "client_updated_at" in body:
                        row["client_updated_at"] = body["client_updated_at"]
                    if body and "device_id" in body:
                        row["device_id"] = body["device_id"]
                    row["version"] = int(row.get("version") or 1) + 1
                    row["server_updated_at"] = self.next_ts()
                    out.append(row)
                self.fulfill_json(route, 200, out)
                return

        if path == "/rest/v1/tag_events":
            filters = self.parse_filters(q)
            if method == "GET":
                rows = self.apply_filters(list(self.tag_events.values()), filters)
                rows = self.sort_rows(rows, (q.get("order") or [""])[0])
                limit = int((q.get("limit") or ["100"])[0])
                self.fulfill_json(route, 200, rows[:limit])
                return
            if method == "POST":
                if not body or not body.get("id"):
                    self.fulfill_json(route, 400, {"message": "missing id"})
                    return
                if body["id"] in self.tag_events:
                    self.fulfill_json(route, 409, {"code": "23505", "message": "duplicate key"})
                    return
                row = {
                    "id": body["id"],
                    "owner_id": body.get("owner_id"),
                    "link_id": body.get("link_id"),
                    "tag": body.get("tag"),
                    "action": body.get("action"),
                    "created_at": body.get("created_at") or self.next_ts(),
                }
                self.tag_events[row["id"]] = row
                route.fulfill(status=201, headers=self.cors(), body="")
                return

        self.fulfill_json(route, 404, {"message": "mock route not found: " + path})


def main():
    port = free_port()
    srv = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(port), "--bind", "127.0.0.1"],
        cwd=str(ROOT), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    base = f"http://127.0.0.1:{port}/"
    mock = MockSupabase()
    try:
        if not wait_port(port):
            raise RuntimeError("static server did not start")
        with sync_playwright() as p:
            kwargs = {"headless": True, "args": ["--no-sandbox"]}
            if EXE:
                kwargs["executable_path"] = EXE
            browser = p.chromium.launch(**kwargs)
            ctx = browser.new_context(viewport={"width": 390, "height": 844})
            page = ctx.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append("pageerror:" + str(e)))
            page.on("console", lambda m: errors.append("console:" + m.text) if m.type == "error" else None)
            page.route(f"https://{PROJECT_HOST}/**", mock.handle)

            page.goto(base, wait_until="load")
            page.wait_for_selector(".card")
            page.wait_for_timeout(200)

            # 1) 설정에서 연결 + OTP 로그인
            page.click("#btn-settings")
            page.wait_for_selector("#sync-url")
            page.fill("#sync-url", f"https://{PROJECT_HOST}")
            page.fill("#sync-key", "sb_publishable_dummy_placeholder_key")
            page.click("#btn-sync-connect")
            page.wait_for_selector("#sync-email")
            page.fill("#sync-email", EMAIL)
            page.click("#btn-sync-send-otp")
            page.wait_for_timeout(150)
            check("인증 메일을 보냈어요" in page.locator("#sync-msg").inner_text(), "OTP 메일 요청(모의 /auth/v1/otp)")
            page.fill("#sync-otp", "123456")
            page.click("#btn-sync-verify")
            page.wait_for_selector("#btn-merge-start", timeout=5000)
            line = page.locator("#merge-line").inner_text()
            check("로컬 12건" in line and "새로 올림 12건" in line, f"로그인 후 병합 미리보기 표시 ({line})")
            page.screenshot(path=os.path.join(os.environ.get("LINKBOX_SHOTS_DIR", "/tmp/linkbox_screens"), "08_merge_preview_mobile.png"))

            # 2) 병합하기 → 서버에 12건 업로드 + pull
            page.click("#btn-merge-start")
            page.wait_for_selector("#sheet-backdrop", state="hidden", timeout=15000)
            page.wait_for_function("async () => (await LinkBoxDB.syncMetaGet('activeOwnerTag')) === 'user:" + UID + "'", timeout=8000)
            page.wait_for_timeout(400)
            check(len(mock.links) == 12, f"병합 후 서버 links 12건 (실제 {len(mock.links)})")
            check(all(r["owner_id"] == UID for r in mock.links.values()), "서버 모든 행 owner_id = 로그인 uid")
            owner = page.evaluate("LinkBoxDB.syncMetaGet('activeOwnerTag')")
            check(owner == "user:" + UID, "병합 후 로컬 ownerTag가 계정으로 전환")
            merged_owner = page.evaluate("""async () => (await LinkBoxDB.getAllLinks()).map(l => l.ownerTag).filter(x => x === 'user:""" + UID + """').length""")
            check(merged_owner == 12, "병합된 로컬 링크 12건이 계정 소유로 태깅")
            page.wait_for_timeout(200)

            # 3) 로그인 상태에서 새 링크 저장 → outbox → syncNow → 서버 insert
            page.click("#fab")
            page.wait_for_selector("#link-form")
            page.fill("#f-url", "https://example.net/mock-new")
            page.fill("#f-title", "모의 새 링크")
            page.click("#btn-save")
            page.wait_for_selector("#sheet-backdrop", state="hidden")
            page.wait_for_timeout(150)
            ob = page.evaluate("LinkBoxDB.getAllStore('outbox')")
            check(len(ob) >= 1, "로그인 상태 저장 시 outbox에 큐 적재")
            res = page.evaluate("LinkBoxSync.syncNow({manual:true}).then(r => r.ok).catch(e => 'ERR:' + e.message)")
            check(res is True, f"수동 동기화 성공 ({res})")
            check(len(mock.links) == 13, f"outbox flush 후 서버 13건 (실제 {len(mock.links)})")
            ob2 = page.evaluate("LinkBoxDB.getAllStore('outbox')")
            check(len(ob2) == 0, "성공한 outbox 항목 ack(삭제)")
            new_row = next(r for r in mock.links.values() if r["url_norm"] == "https://example.net/mock-new")
            new_id = new_row["id"]

            # 4) 실패 → outbox 유지 → 재시도 성공
            mock.fail_post = True
            page.click("#fab")
            page.wait_for_selector("#link-form")
            page.fill("#f-url", "https://example.net/offline-one")
            page.fill("#f-title", "오프라인 저장 링크")
            page.click("#btn-save")
            page.wait_for_selector("#sheet-backdrop", state="hidden")
            page.wait_for_timeout(150)
            res_fail = page.evaluate("LinkBoxSync.syncNow({manual:true}).then(r => 'OK').catch(e => 'ERR:' + e.message)")
            check(res_fail.startswith("ERR:"), "서버 실패 시 동기화 오류 반환")
            check(len(page.evaluate("LinkBoxDB.getAllStore('outbox')")) >= 1, "실패 시 outbox 항목 유지")
            check(len(mock.links) == 13, "실패 시 서버에 부분 반영 없음")
            mock.fail_post = False
            res_ok = page.evaluate("LinkBoxSync.syncNow({manual:true}).then(r => r.ok).catch(e => 'ERR:' + e.message)")
            check(res_ok is True, "재시도 성공")
            check(len(mock.links) == 14, f"재시도 후 서버 14건 (실제 {len(mock.links)})")
            check(len(page.evaluate("LinkBoxDB.getAllStore('outbox')")) == 0, "재시도 후 outbox 비움")

            # 5) LWW pull: 서버가 더 최신이면 로컬이 서버 값으로 갱신
            row = mock.links[new_id]
            row["title"] = "서버에서 바뀐 제목"
            row["version"] = int(row["version"]) + 1
            row["server_updated_at"] = mock.next_ts()
            res_lww = page.evaluate("LinkBoxSync.syncNow({manual:true}).then(r => r.ok).catch(e => 'ERR:' + e.message)")
            check(res_lww is True, "LWW pull 동기화 성공")
            local_row = page.evaluate("id => LinkBoxDB.getStore('links', id)", new_id)
            check(local_row["title"] == "서버에서 바뀐 제목", "server_updated_at이 더 최신인 서버 제목이 로컬에 반영(LWW)")
            # 앱 UI에도 반영되도록 새로고침(저장된 IndexedDB·세션에서 복원 + 앱 동기화 트리거)
            page.reload(wait_until="load")
            page.wait_for_selector(".card")
            page.wait_for_timeout(700)

            # 6) 낙관적 잠금 충돌: 로컬은 bucket만 바꾸고 서버는 title을 바꿈 → pull→재병합→재시도
            # 로컬에서 promote 클릭
            page.fill("#search", "서버에서 바뀐 제목")
            page.wait_for_timeout(120)
            page.locator('[data-act="promote"]').first.click()
            page.wait_for_timeout(200)
            page.click("#search-clear")
            page.wait_for_timeout(100)
            check(len(page.evaluate("LinkBoxDB.getAllStore('outbox')")) == 1, "승격 변경이 outbox에 큐 적재")
            # 서버에서 같은 행을 먼저 수정(version 증가)
            row2 = mock.links[new_id]
            row2["title"] = "충돌 중 서버 제목"
            row2["version"] = int(row2["version"]) + 1
            row2["server_updated_at"] = mock.next_ts()
            res_conf = page.evaluate("LinkBoxSync.syncNow({manual:true}).then(r => r.ok).catch(e => 'ERR:' + e.message)")
            check(res_conf is True, f"충돌 후 pull→재병합→재시도 성공 ({res_conf})")
            local_after = page.evaluate("id => LinkBoxDB.getStore('links', id)", new_id)
            server_after = mock.links[new_id]
            check(local_after["title"] == "충돌 중 서버 제목", "재병합 후 서버의 다른 필드 변경 보존")
            check(local_after["kind"] == "bookmark", "재병합 후 로컬이 바꾼 bucket 의도 보존")
            check(server_after["bucket"] == "bookmark" and server_after["title"] == "충돌 중 서버 제목", "서버에도 두 변경 모두 반영")
            conflicts = page.evaluate("LinkBoxSync.getActiveOwnerTag().then(o => LinkBoxSync.listConflicts(o))")
            check(len(conflicts) >= 1, "충돌 기록 저장")
            check(conflicts[0]["before"]["title"] == "충돌 중 서버 제목", "충돌 기록 before 스냅샷 존재")

            # 7) 충돌 기록 되돌리기 → 새 UPDATE로 서버 반영
            revert_ok = page.evaluate("c => LinkBoxSync.revertConflict(c.id).then(() => true).catch(e => 'ERR:' + e.message)", conflicts[0])
            check(revert_ok is True, f"충돌 기록 되돌리기 ({revert_ok})")
            res_rev = page.evaluate("LinkBoxSync.syncNow({manual:true}).then(r => r.ok).catch(e => 'ERR:' + e.message)")
            check(res_rev is True, "되돌리기 동기화 성공")
            server_rev = mock.links[new_id]
            check(server_rev["bucket"] == "temp", f"되돌리기 결과 서버 bucket=temp (실제 {server_rev['bucket']})")

            # 8) 톰스톤 pull: 서버 삭제가 더 최신이면 로컬도 삭제 처리
            row3 = mock.links[new_id]
            row3["deleted_at"] = mock.next_ts()
            row3["version"] = int(row3["version"]) + 1
            row3["server_updated_at"] = row3["deleted_at"]
            res_del = page.evaluate("LinkBoxSync.syncNow({manual:true}).then(r => r.ok).catch(e => 'ERR:' + e.message)")
            check(res_del is True, "톰스톤 pull 동기화 성공")
            local_del = page.evaluate("id => LinkBoxDB.getStore('links', id)", new_id)
            check(bool(local_del.get("deletedAt")), "서버 톰스톤이 로컬 deletedAt에 반영")

            # 9) 콘솔 오류 0
            unexpected = [e for e in errors if "status of 500" not in e]  # 실패 주입(500)은 브라우저가 네트워크 오류로 기록
            check(len(unexpected) == 0, f"모의 동기화 테스트 콘솔 오류 0건(주입 500 제외) (실제 {unexpected[:5]})")
            browser.close()
        print("SYNC_MOCK_OK")
    finally:
        srv.terminate()
        try:
            srv.wait(timeout=5)
        except Exception:
            srv.kill()


if __name__ == "__main__":
    main()
