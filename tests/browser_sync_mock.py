#!/usr/bin/env python3
"""LinkBox v1.1 Supabase 동기화 모의(Mock) 브라우저 테스트
- 실제 Supabase·외부 네트워크를 쓰지 않는다. Playwright route로 https://dummy-project.supabase.co 응답을 모의한다.
- 검증: OTP 로그인 → 로컬 병합 미리보기/병합 → outbox insert → 실패 후 재시도 → LWW pull → 낙관적 잠금 충돌 재병합 →
  충돌 기록/되돌리기 → 톰스톤 pull. 더미 값만 사용한다.
"""
import json
import os
import re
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
        self.tag_event_posts = []
        self.otp_requests = []
        self.fk_failures = 0
        self.check_failures = 0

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

    @staticmethod
    def split_top(expr):
        parts, depth, cur = [], 0, ""
        for ch in expr:
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
            if ch == "," and depth == 0:
                parts.append(cur)
                cur = ""
            else:
                cur += ch
        if cur != "":
            parts.append(cur)
        return parts

    def eval_expr(self, row, expr):
        """PostgREST or/and 필터 표현식 평가: (col.gt.v,and(col.eq.v,id.gt.v))"""
        expr = expr.strip()
        if expr.startswith("and(") and expr.endswith(")"):
            return all(self.eval_expr(row, p) for p in self.split_top(expr[4:-1]))
        if expr.startswith("or(") and expr.endswith(")"):
            return any(self.eval_expr(row, p) for p in self.split_top(expr[3:-1]))
        if expr.startswith("(") and expr.endswith(")"):
            # PostgREST or=(cond1,cond2) 의 값은 바깥 괄호를 포함한다.
            return any(self.eval_expr(row, p) for p in self.split_top(expr[1:-1]))
        m = re.match(r"^([A-Za-z0-9_]+)\.([a-z]+)\.(.*)$", expr)
        if not m:
            return False
        field, op, val = m.groups()
        rv = row.get(field)
        if op == "eq":
            return str(rv) == val
        if op == "gt":
            return rv is not None and str(rv) > val
        if op == "gte":
            return rv is not None and str(rv) >= val
        if op == "lt":
            return rv is not None and str(rv) < val
        if op == "lte":
            return rv is not None and str(rv) <= val
        if op == "is":
            return rv is None if val == "null" else str(rv) == val
        return False

    def apply_filters(self, rows, q):
        out = []
        for r in rows:
            ok = True
            for key, vals in q.items():
                if key in ("select", "order", "limit", "offset"):
                    continue
                v = vals[0]
                if key == "or":
                    if not self.eval_expr(r, v):
                        ok = False
                        break
                elif key == "and":
                    if not self.eval_expr(r, "and" + v):
                        ok = False
                        break
                else:
                    op, _, val = v.partition(".")
                    rv = r.get(key)
                    if op == "eq":
                        if str(rv) != val:
                            ok = False
                            break
                    elif op == "gt":
                        if not rv or str(rv) <= val:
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
            self.otp_requests.append({"query": {k: v[0] if len(v) == 1 else v for k, v in q.items()}, "body": body})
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
            if method == "GET":
                rows = self.apply_filters(list(self.links.values()), q)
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
                targets = self.apply_filters(list(self.links.values()), q)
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
            if method == "GET":
                rows = self.apply_filters(list(self.tag_events.values()), q)
                rows = self.sort_rows(rows, (q.get("order") or [""])[0])
                limit = int((q.get("limit") or ["100"])[0])
                self.fulfill_json(route, 200, rows[:limit])
                return
            if method == "POST":
                self.tag_event_posts.append(body if isinstance(body, dict) else {})
                if self.fail_post:
                    self.fulfill_json(route, 500, {"code": "mock_fail", "message": "temporary failure"})
                    return
                if not body or not body.get("id"):
                    self.fulfill_json(route, 400, {"message": "missing id"})
                    return
                if body["id"] in self.tag_events:
                    self.fulfill_json(route, 409, {"code": "23505", "message": "duplicate key"})
                    return
                if len(body.get("tag") or "") > 30:
                    self.check_failures += 1
                    self.fulfill_json(route, 400, {"code": "23514", "message": 'new row for relation "tag_events" violates check constraint "tag_events_tag_check"'})
                    return
                link_id = body.get("link_id")
                if link_id and link_id not in self.links:
                    self.fk_failures += 1
                    self.fulfill_json(route, 409, {"code": "23503", "message": 'insert or update on table "tag_events" violates foreign key constraint "tag_events_link_id_fkey"'})
                    return
                row = {
                    "id": body["id"],
                    "owner_id": body.get("owner_id"),
                    "link_id": link_id,
                    "tag": body.get("tag"),
                    "action": body.get("action"),
                    # 실제 schema.sql의 before insert 트리거처럼 서버 시각으로만 채운다(클라이언트 created_at 무시).
                    "created_at": self.next_ts(),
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
            check(
                len(mock.otp_requests) == 1
                and mock.otp_requests[-1]["query"].get("redirect_to") == base,
                f"6자리 코드 OTP 요청에 redirect_to=앱 주소가 붙어 나감 (기대 {base}, 실제 {mock.otp_requests[-1]['query'] if mock.otp_requests else 'NONE'})",
            )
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

            # 10) tag_events: created_at 미전송 · 23503 FK 재시도 · 영구 오류 항목 격리 후 다음 항목 계속
            enq = page.evaluate(
                """async (linkId) => {
                    await LinkBoxSync.enqueueTagEvent({ id: 'aaaaaaaa-1111-4111-8111-111111111111', linkId: linkId, tag: '강의', action: 'accepted', createdAt: '2020-01-01T00:00:00.000Z' });
                    await LinkBoxSync.enqueueTagEvent({ id: 'aaaaaaaa-1111-4111-8111-222222222222', linkId: linkId, tag: '코딩', action: 'manual', createdAt: '2020-01-01T00:00:00.000Z' });
                    return (await LinkBoxDB.getAllStore('outbox')).length;
                }""",
                new_id,
            )
            check(enq == 2, f"tag_event 2건 outbox 적재 (실제 {enq})")
            res_te = page.evaluate("LinkBoxSync.syncNow({manual:true}).then(r => r).catch(e => 'ERR:' + e.message)")
            check(isinstance(res_te, dict) and res_te.get("ok") is True, f"tag_event 동기화 성공 ({res_te})")
            check(mock.tag_events["aaaaaaaa-1111-4111-8111-111111111111"]["link_id"] == new_id, "tag_event link_id 서버 저장")
            check(mock.tag_events["aaaaaaaa-1111-4111-8111-222222222222"]["tag"] == "코딩", "두 번째 tag_event 서버 저장")
            check(len(mock.tag_event_posts) >= 2 and all("created_at" not in b for b in mock.tag_event_posts), "pushTagEvent 페이로드에 created_at 미포함")
            check(
                mock.tag_events["aaaaaaaa-1111-4111-8111-111111111111"]["created_at"] != "2020-01-01T00:00:00.000Z",
                "tag_events.created_at은 클라이언트 시각이 아니라 서버 시각",
            )

            # 10-1) 23503 FK 위반 → link_id: null로 1회 재시도 성공
            posts_before_fk = len(mock.tag_event_posts)
            page.evaluate(
                "async () => LinkBoxSync.enqueueTagEvent({ id: 'bbbbbbbb-1111-4111-8111-111111111111', linkId: '99999999-9999-4999-8999-999999999999', tag: '여행', action: 'accepted' })"
            )
            res_fk = page.evaluate("LinkBoxSync.syncNow({manual:true}).then(r => r).catch(e => 'ERR:' + e.message)")
            check(isinstance(res_fk, dict) and res_fk.get("ok") is True, f"23503 FK 재시도 후 동기화 성공 ({res_fk})")
            check(mock.fk_failures >= 1, f"모의 서버가 23503 FK 위반을 반환함 (실제 {mock.fk_failures})")
            fk_posts = mock.tag_event_posts[posts_before_fk:]
            check(len(fk_posts) == 2, f"FK 위반 1회 + link_id null 재시도 1회 = 요청 2번 (실제 {len(fk_posts)})")
            check(fk_posts[0].get("link_id") == "99999999-9999-4999-8999-999999999999" and fk_posts[1].get("link_id") is None, "재시도는 link_id: null")
            check(mock.tag_events["bbbbbbbb-1111-4111-8111-111111111111"]["link_id"] is None, "FK 재시도로 tag_event 저장")
            check(len(page.evaluate("LinkBoxDB.getAllStore('outbox')")) == 0, "FK 재시도 성공 후 outbox 비움")

            # 10-2) 영구 오류(CHECK 위반 23514) 항목만 격리하고 뒤 항목은 정상 동기화
            page.evaluate(
                """async () => {
                    await LinkBoxSync.enqueueTagEvent({ id: 'cccccccc-1111-4111-8111-111111111111', linkId: null, tag: 'x'.repeat(31), action: 'manual' });
                    await LinkBoxSync.enqueueTagEvent({ id: 'dddddddd-1111-4111-8111-111111111111', linkId: null, tag: '문서', action: 'manual' });
                }"""
            )
            res_quar = page.evaluate("LinkBoxSync.syncNow({manual:true}).then(r => r).catch(e => 'ERR:' + e.message)")
            check(isinstance(res_quar, dict) and res_quar.get("ok") is True and res_quar.get("quarantined") == 1, f"영구 오류 1건 격리 후 동기화 성공 ({res_quar})")
            check("cccccccc-1111-4111-8111-111111111111" not in mock.tag_events, "영구 오류 tag_event는 서버에 올라가지 않음")
            check("dddddddd-1111-4111-8111-111111111111" in mock.tag_events, "격리 뒤의 다음 outbox 항목은 정상 동기화")
            check(len(page.evaluate("LinkBoxDB.getAllStore('outbox')")) == 0, "격리·성공 후 outbox 비움")
            all_conf = page.evaluate("LinkBoxSync.getActiveOwnerTag().then(o => LinkBoxSync.listConflicts(o))")
            sync_errs = [c for c in all_conf if c.get("kind") == "sync_error"]
            check(len(sync_errs) == 1, f"격리된 오류가 conflicts에 kind=sync_error로 보관됨 (실제 {len(sync_errs)})")
            check(sync_errs[0]["error"]["entity"] == "tag_event" and str(sync_errs[0]["error"]["code"]) == "23514", f"오류 보관 기록에 원인 포함 ({sync_errs[0]['error']})")

            # 10-3) 일시 오류(500) 시 실패한 항목의 attempts만 증가(대기 중 다른 항목은 0 유지)
            mock.fail_post = True
            page.evaluate(
                """async () => {
                    await LinkBoxSync.enqueueTagEvent({ id: 'eeeeeeee-1111-4111-8111-111111111111', linkId: null, tag: '시도1', action: 'manual' });
                    await LinkBoxSync.enqueueTagEvent({ id: 'ffffffff-1111-4111-8111-111111111111', linkId: null, tag: '시도2', action: 'manual' });
                }"""
            )
            res_fail3 = page.evaluate("LinkBoxSync.syncNow({manual:true}).then(r => 'OK').catch(e => 'ERR:' + e.message)")
            check(res_fail3.startswith("ERR:"), "500 오류 시 동기화 실패 반환")
            ob_att = sorted(page.evaluate("LinkBoxDB.getAllStore('outbox')"), key=lambda o: o.get("seq") or 0)
            check(len(ob_att) == 2, f"일시 오류 시 두 항목 모두 outbox 유지 (실제 {len(ob_att)})")
            check(ob_att[0].get("attempts") == 1 and (ob_att[1].get("attempts") or 0) == 0, f"실패한 항목만 attempts 증가 (실제 {[o.get('attempts') for o in ob_att]})")
            mock.fail_post = False
            res_ok3 = page.evaluate("LinkBoxSync.syncNow({manual:true}).then(r => r.ok).catch(e => 'ERR:' + e.message)")
            check(res_ok3 is True, "수동 재시도 성공")
            check(len(page.evaluate("LinkBoxDB.getAllStore('outbox')")) == 0, "재시도 후 outbox 비움")

            # 10-4) 설정 화면에 보류된 동기화 오류가 되돌리기 버튼 없는 행으로 표시
            page.click("#btn-settings")
            page.wait_for_selector("#sync-status")
            list_txt = page.locator(".conflict-list").inner_text() if page.locator(".conflict-list").count() else ""
            check("동기화에서 제외됨" in list_txt, f"설정에 보류된 동기화 오류 표시 ({list_txt[:80]})")
            page.click("#sheet-close")
            page.wait_for_selector("#sheet-backdrop", state="hidden")
            page.wait_for_timeout(150)

            # 11) 동일 server_updated_at 55건이 50건 페이지 경계에 걸려도 (시각, id) 복합 커서로 유실 없음
            same_ts = mock.next_ts()
            injected_ids = []
            for i in range(1, 56):
                rid = f"00000000-0000-4000-8000-{i:012d}"
                injected_ids.append(rid)
                mock.links[rid] = {
                    "id": rid,
                    "owner_id": UID,
                    "url": f"https://example.org/composite-{i}",
                    "url_norm": f"https://example.org/composite-{i}",
                    "title": f"경계 링크 {i}",
                    "memo": "",
                    "tags": [],
                    "bucket": "temp",
                    "client_updated_at": same_ts,
                    "server_updated_at": same_ts,
                    "deleted_at": None,
                    "device_id": "d-boundary",
                    "version": 1,
                }
            res_cur = page.evaluate("LinkBoxSync.syncNow({manual:true}).then(r => r).catch(e => 'ERR:' + e.message)")
            check(isinstance(res_cur, dict) and res_cur.get("ok") is True, f"복합 커서 pull 동기화 성공 ({res_cur})")
            check(res_cur.get("pulled") == 55, f"같은 server_updated_at 55건 한 번에 pull (실제 {res_cur.get('pulled')})")
            local_cnt = page.evaluate("async () => (await LinkBoxDB.getAllLinks()).filter(l => (l.urlNorm || '').startsWith('https://example.org/composite-')).length")
            check(local_cnt == 55, f"50건 경계의 55건 모두 로컬에 반영(유실 없음) (실제 {local_cnt})")
            cur_stored = page.evaluate("o => LinkBoxDB.syncMetaGet('cursor:' + o)", "user:" + UID)
            cur_obj = json.loads(cur_stored)
            check(cur_obj.get("ts") == same_ts and cur_obj.get("id") == injected_ids[-1], f"저장된 커서가 (ts,id) 복합 형식 ({cur_obj})")

            # 11-1) tag_events도 같은 created_at 105건이 100건 경계에 걸려도 (created_at, id) 복합 커서로 유실 없음
            tag_ts = mock.next_ts()
            for i in range(1, 106):
                tid = f"10000000-0000-4000-8000-{i:012d}"
                mock.tag_events[tid] = {
                    "id": tid,
                    "owner_id": UID,
                    "link_id": None,
                    "tag": f"t{i}",
                    "action": "manual",
                    "created_at": tag_ts,
                }
            res_tag_cur = page.evaluate("LinkBoxSync.syncNow({manual:true}).then(r => r).catch(e => 'ERR:' + e.message)")
            check(isinstance(res_tag_cur, dict) and res_tag_cur.get("ok") is True, f"tag_events 복합 커서 pull 성공 ({res_tag_cur})")
            tag_cnt = page.evaluate("async () => (await LinkBoxDB.getAllStore('tag_events')).filter(e => String(e.id).startsWith('10000000-')).length")
            check(tag_cnt == 105, f"같은 created_at 105건 모두 pull(100건 경계 유실 없음) (실제 {tag_cnt})")

            # 9) 콘솔 오류 0
            expected_noise = ("status of 500", "status of 409", "status of 400")  # 테스트가 주입한 500·FK 23503·CHECK 23514 응답
            unexpected = [e for e in errors if not any(x in e for x in expected_noise)]
            check(len(unexpected) == 0, f"모의 동기화 테스트 콘솔 오류 0건(주입 오류 제외) (실제 {unexpected[:5]})")
            page.screenshot(path=os.path.join(os.environ.get("LINKBOX_SHOTS_DIR", "/tmp/linkbox_screens"), "09_sync_mock_end.png"))
            page1_errors = list(errors)
            ctx.close()

            # 12) 새 컨텍스트(로컬 12건)에서 로컬 톰스톤 ↔ 살아있는 서버 행 병합 보존
            check_tombstone_merge_case(browser, base)
            browser.close()
        print("SYNC_MOCK_OK")
    finally:
        srv.terminate()
        try:
            srv.wait(timeout=5)
        except Exception:
            srv.kill()


def check_tombstone_merge_case(browser, base):
    mock2 = MockSupabase()
    ctx = browser.new_context(viewport={"width": 390, "height": 844})
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append("pageerror:" + str(e)))
    page.on("console", lambda m: errors.append("console:" + m.text) if m.type == "error" else None)
    page.route(f"https://{PROJECT_HOST}/**", mock2.handle)

    page.goto(base, wait_until="load")
    page.wait_for_selector(".card")
    page.wait_for_timeout(200)
    # 로컬 샘플 하나를 골라 로그인 전(비로그인) 삭제 표시(톰스톤)로 만든다.
    picked = page.evaluate(
        """async () => {
            const all = (await LinkBoxDB.getAllLinks()).filter(l => (l.ownerTag || 'local') === 'local' && !l.deletedAt);
            const target = all[0];
            const ts = new Date().toISOString();
            target.deletedAt = ts;
            target.updatedAt = ts;
            await LinkBoxDB.putLink(target);
            return { id: target.id, url: target.url, urlNorm: target.urlNorm, title: target.title };
        }"""
    )
    # 다른 기기에서 이미 올라가 있는 같은 URL의 살아있는 서버 행
    live_id = "22222222-2222-4222-8222-222222222222"
    ts0 = datetime(2026, 12, 29, 9, 0, 0, tzinfo=timezone.utc).isoformat()
    mock2.links[live_id] = {
        "id": live_id,
        "owner_id": UID,
        "url": picked["url"],
        "url_norm": picked["urlNorm"],
        "title": "서버의 살아있는 링크",
        "memo": "",
        "tags": [],
        "bucket": "temp",
        "client_updated_at": ts0,
        "server_updated_at": ts0,
        "deleted_at": None,
        "device_id": "other-device",
        "version": 1,
    }

    page.click("#btn-settings")
    page.wait_for_selector("#sync-url")
    page.fill("#sync-url", f"https://{PROJECT_HOST}")
    page.fill("#sync-key", "sb_publishable_dummy_placeholder_key")
    page.click("#btn-sync-connect")
    page.wait_for_selector("#sync-email")
    page.fill("#sync-email", EMAIL)
    page.click("#btn-sync-send-otp")
    page.wait_for_timeout(150)
    page.fill("#sync-otp", "123456")
    page.click("#btn-sync-verify")
    page.wait_for_selector("#btn-merge-start", timeout=8000)
    line = page.locator("#merge-line").inner_text()
    check("로컬 12건" in line and "새로 올림 11건" in line, f"톰스톤 1건은 서버 링크와 병합 대상, 나머지 11건 새로 올림 ({line})")
    note = page.locator("#merge-tombstone-note").inner_text() if page.locator("#merge-tombstone-note").count() else ""
    check("로컬 삭제 기록 1건은 서버 링크 보호를 위해 유지(무시)됩니다" in note, f"병합 미리보기에 톰스톤 유지(무시) 문구 표시 ({note})")

    page.click("#btn-merge-start")
    page.wait_for_selector("#sheet-backdrop", state="hidden", timeout=15000)
    page.wait_for_function("async () => (await LinkBoxDB.syncMetaGet('activeOwnerTag')) === 'user:" + UID + "'", timeout=8000)
    page.wait_for_timeout(400)
    srv_live = mock2.links.get(live_id)
    check(bool(srv_live) and srv_live.get("deleted_at") is None, f"살아있는 서버 행이 로컬 톰스톤으로 삭제되지 않음 (deleted_at={srv_live.get('deleted_at') if srv_live else 'MISSING'})")
    check(bool(srv_live) and srv_live.get("title") == "서버의 살아있는 링크", "서버 행 제목·내용이 로컬 톰스톤에 덮이지 않음")
    check(len(mock2.links) == 12, f"병합 후 서버 링크 12건(기존 1 + 새로 올림 11) (실제 {len(mock2.links)})")
    check(all(r.get("deleted_at") is None for r in mock2.links.values()), "서버에 톰스톤 행이 생기지 않음")
    local_live = page.evaluate("id => LinkBoxDB.getStore('links', id)", live_id)
    check(bool(local_live) and not local_live.get("deletedAt"), "로컬도 서버 행을 채택해 삭제 표시가 사라짐")
    old_local = page.evaluate("id => LinkBoxDB.getStore('links', id)", picked["id"])
    check(old_local is None, "병합 후 로컬 톰스톤 레코드는 서버 행 id로 합쳐짐")
    unexpected = [e for e in errors if not any(x in e for x in ("status of 500", "status of 409", "status of 400"))]
    check(len(unexpected) == 0, f"톰스톤 병합 테스트 콘솔 오류 0건 (실제 {unexpected[:5]})")
    page.screenshot(path=os.path.join(os.environ.get("LINKBOX_SHOTS_DIR", "/tmp/linkbox_screens"), "10_tombstone_merge_done.png"))
    ctx.close()


if __name__ == "__main__":
    main()
