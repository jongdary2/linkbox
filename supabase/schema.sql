-- ============================================================================
-- 링크박스(LinkBox) v1.1 Supabase 동기화 스키마 (v3 최종 확정안 · 2026-12-29)
-- 적용: Supabase 대시보드 → SQL Editor → 아래 전체를 붙여넣고 실행
--
-- 주의
--  * 이 파일에는 실제 프로젝트 URL·API 키·이메일·비밀번호가 없다. 자리표시자만 있다.
--  * 클라이언트에는 Publishable(Anon) 공개 키만 넣는다. service_role/secret 키는 절대 넣지 않는다.
--  * 모든 링크 행은 RLS(auth.uid() = owner_id)로 본인만 접근한다.
-- ============================================================================

-- 1) 테이블 -------------------------------------------------------------------
create table public.links (
  id                uuid primary key,                         -- 클라이언트 생성 UUID (v1.0 스키마 유지)
  owner_id          uuid not null references auth.users(id) on delete cascade,
  url               text not null check (url ~* '^https?://'), -- 표시·열기용 원본(제어문자 제거 후)
  url_norm          text not null check (url_norm <> ''),     -- 공용 normalizeUrl() 결과(중복·병합 키)
  title             text check (char_length(title) <= 200),
  memo              text check (char_length(memo) <= 2000),
  tags              text[] not null default '{}',
  bucket            text not null default 'temp' check (bucket in ('temp','bookmark')),
  client_updated_at timestamptz not null default now(),       -- 기기 작성 시각(참고·병합 보조, LWW에 쓰지 않음)
  server_updated_at timestamptz not null default now(),       -- 서버 now() 기준 LWW 키
  deleted_at        timestamptz,                              -- 톰스톤(소프트 삭제)
  device_id         text,
  version           integer not null default 1                -- 서버 트리거에서만 증가
);
create index links_owner_server_updated_idx on public.links (owner_id, server_updated_at);
create index links_owner_url_norm_idx       on public.links (owner_id, url_norm);

create table public.tag_events (                              -- 태그 추천 학습(본인 데이터만)
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null references auth.users(id) on delete cascade,
  link_id    uuid references public.links(id) on delete cascade,  -- FK + cascade
  tag        text not null check (char_length(tag) between 1 and 30),
  action     text not null check (action in ('accepted','rejected','manual','dismissed')),
  created_at timestamptz not null default now()
);
create index tag_events_owner_created_idx on public.tag_events (owner_id, created_at desc);

-- 2) 서버 트리거: server_updated_at · version · tag_events.created_at은 서버에서만 채운다 ----------------
-- now()는 트랜잭션 시작 시각이라 같은 트랜잭션의 여러 행이 같은 시각을 갖고, 긴 트랜잭션이 끝날 때
-- 커서가 역전될 수 있다. clock_timestamp()로 행마다 실제 기록 시각을 찍는다.
create or replace function public.links_before_write()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    new.version           := 1;          -- 클라이언트가 보낸 version 무시
    new.server_updated_at := clock_timestamp(); -- 클라이언트가 보낸 값 무시
    new.client_updated_at := coalesce(new.client_updated_at, clock_timestamp());
  elsif tg_op = 'UPDATE' then
    if new.owner_id is distinct from old.owner_id then
      raise exception 'owner_id is immutable';
    end if;
    new.id                := old.id;
    new.version           := old.version + 1;
    new.server_updated_at := clock_timestamp();
  end if;
  new.title := left(new.title, 200);
  new.memo  := left(new.memo, 2000);
  return new;
end;
$$;

create trigger links_before_write_trg
before insert or update on public.links
for each row execute function public.links_before_write();

-- tag_events.created_at: 클라이언트가 임의 시각을 보내도 서버 시각으로 덮어쓴다.
create or replace function public.tag_events_before_insert()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.created_at := clock_timestamp();
  return new;
end;
$$;

create trigger tag_events_before_insert_trg
before insert on public.tag_events
for each row execute function public.tag_events_before_insert();

-- 3) RLS 정책 + 기본 권한(revoke) ---------------------------------------------
alter table public.links      enable row level security;
alter table public.tag_events enable row level security;

-- public 스키마 기본 권한으로 붙는 권한을 회수하고 최소만 부여
revoke all on table public.links      from anon, authenticated;
revoke all on table public.tag_events from anon, authenticated;
grant select, insert, update on table public.links      to authenticated;  -- delete는 쓰지 않음(톰스톤 UPDATE)
grant select, insert         on table public.tag_events to authenticated;  -- append-only

-- links: 본인 행만 조회·삽입·수정 (update with check 포함 — owner_id 바꿔치기 차단)
create policy "links_owner_select" on public.links
  for select to authenticated
  using ((select auth.uid()) = owner_id);

create policy "links_owner_insert" on public.links
  for insert to authenticated
  with check ((select auth.uid()) = owner_id);

create policy "links_owner_update" on public.links
  for update to authenticated
  using ((select auth.uid()) = owner_id)
  with check ((select auth.uid()) = owner_id);

-- tag_events: 본인 소유 링크에만 이벤트를 붙일 수 있다 (남의 link_id 참조 차단)
create policy "tag_events_owner_select" on public.tag_events
  for select to authenticated
  using ((select auth.uid()) = owner_id);

create policy "tag_events_owner_insert" on public.tag_events
  for insert to authenticated
  with check (
    (select auth.uid()) = owner_id
    and (
      link_id is null
      or exists (
        select 1 from public.links l
        where l.id = tag_events.link_id
          and l.owner_id = (select auth.uid())
      )
    )
  );

-- 선택: 앞으로 public에 새 테이블을 만들어도 anon·authenticated에 기본 권한이 붙지 않게 한다.
alter default privileges in schema public revoke all on tables from anon, authenticated;

-- ============================================================================
-- 적용 후 확인 시나리오 (다른 계정 토큰/anon 키로 직접 확인)
--  1) 계정 A로 insert → 계정 B 토큰으로 select 시 0건
--  2) B가 A의 link_id로 tag_events insert → RLS 오류
--  3) B가 A 행의 owner_id를 B로 update → with check 오류
--  4) anon 키로 select → 권한 거부
--  5) A가 deleted_at을 채운 톰스톤 링크가 목록에서 빠짐
--  6) UPDATE 시 version이 1 증가하고 server_updated_at이 서버 now()로 갱신됨
-- ============================================================================
