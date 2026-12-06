-- Run once in the Supabase SQL Editor as the database owner before deploying.
-- Existing leaderboard/visitors rows are preserved. Requires created_at timestamptz.
begin;

create schema if not exists practice_private;
revoke all on schema practice_private from public, anon, authenticated;

create table if not exists practice_private.departments (
  name text primary key
);

insert into practice_private.departments(name) values
  ('컴퓨터공학부'),
  ('정보통신공학과'),
  ('임베디드시스템공학과'),
  ('국어국문학과'),
  ('영어영문학과'),
  ('독어독문학과'),
  ('불어불문학과'),
  ('일본지역문화학과'),
  ('중어중국학과'),
  ('기계공학과'),
  ('전기공학과'),
  ('전자공학부'),
  ('산업경영공학과'),
  ('신소재공학과'),
  ('안전공학과'),
  ('에너지화학공학과'),
  ('바이오-로봇시스템공학과'),
  ('수학과'),
  ('물리학과'),
  ('화학과'),
  ('패션산업학과'),
  ('해양학과'),
  ('사회복지학과'),
  ('미디어커뮤니케이션학과'),
  ('문헌정보학과'),
  ('창의인재개발학과'),
  ('경영학부'),
  ('데이터과학과'),
  ('세무회계학과'),
  ('행정학과'),
  ('정치외교학과'),
  ('경제학과'),
  ('소비자학과'),
  ('Global Trade & Service학부'),
  ('국어교육과'),
  ('영어교육과'),
  ('일어교육과'),
  ('수학교육과'),
  ('체육교육과'),
  ('유아교육과'),
  ('역사교육과'),
  ('윤리교육과'),
  ('도시행정학과'),
  ('도시공학과'),
  ('도시건축학부'),
  ('도시환경공학부 건설환경공학전공'),
  ('도시환경공학부 환경공학전공'),
  ('생명과학부 생명과학전공'),
  ('생명과학부 분자의생명전공'),
  ('생명공학부 생명공학전공'),
  ('생명공학부 나노바이오공학전공'),
  ('조형예술학부 한국화전공'),
  ('조형예술학부 서양화전공'),
  ('디자인학부'),
  ('공연예술학과'),
  ('스포츠과학과'),
  ('운동건강학부'),
  ('자유전공학부'),
  ('동북아국제통상전공'),
  ('스마트물류공학전공'),
  ('법학부')
on conflict do nothing;

create table if not exists practice_private.visits (
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null,
  primary key (user_id, day)
);

create table if not exists practice_private.submissions (
  user_id uuid not null references auth.users(id) on delete cascade,
  submission_id uuid not null,
  department text not null,
  avg_speed double precision not null,
  device_type text not null,
  created_at timestamptz not null default now(),
  primary key (user_id, submission_id)
);
create index if not exists practice_submissions_user_time
  on practice_private.submissions(user_id, created_at);

alter table public.leaderboard enable row level security;
alter table public.visitors enable row level security;
alter table practice_private.departments enable row level security;
alter table practice_private.visits enable row level security;
alter table practice_private.submissions enable row level security;

-- Public clients can only call the functions below, including when old RLS
-- policies allowed writes. Never grant table write access back to these roles.
revoke all on public.leaderboard, public.visitors from public, anon, authenticated;
revoke all on all tables in schema practice_private from public, anon, authenticated;
-- Column-level grants survive table-level REVOKE, so remove those as well.
do $$
declare col record;
begin
  for col in
    select c.relname, a.attname
    from pg_catalog.pg_attribute a
    join pg_catalog.pg_class c on c.oid = a.attrelid
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname in ('leaderboard', 'visitors')
      and a.attnum > 0 and not a.attisdropped
  loop
    execute pg_catalog.format(
      'revoke all (%I) on table public.%I from public, anon, authenticated', col.attname, col.relname
    );
  end loop;
end;
$$;

-- NOT VALID preserves historical bad rows but checks all new/updated records.
alter table public.leaderboard drop constraint if exists practice_score_valid;
alter table public.leaderboard add constraint practice_score_valid check (
  avg_speed is not null and avg_speed > 0 and avg_speed <= 3600
  and device_type is not null and device_type in ('pc', 'mobile')
  and department is not null and created_at is not null
) not valid;
alter table public.leaderboard drop constraint if exists practice_department_valid;
alter table public.leaderboard add constraint practice_department_valid
  foreign key (department) references practice_private.departments(name) not valid;

create index if not exists practice_leaderboard_speed
  on public.leaderboard(avg_speed, created_at);
create index if not exists practice_leaderboard_department_speed
  on public.leaderboard(department, avg_speed, created_at);
create index if not exists practice_leaderboard_created_at
  on public.leaderboard(created_at);
create index if not exists practice_visitors_created_at on public.visitors(created_at);

create or replace function public.practice_record_visit()
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED' using errcode = '42501'; end if;
  insert into practice_private.visits(user_id, day)
  values (v_uid, (now() at time zone 'Asia/Seoul')::date)
  on conflict do nothing;
  if found then
    insert into public.visitors(created_at) values (now());
  end if;
end;
$$;

create or replace function public.practice_submit_score(
  p_department text, p_avg_speed double precision, p_device_type text,
  p_submission_id uuid
)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_previous practice_private.submissions%rowtype;
  v_minute_count bigint;
  v_day_count bigint;
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED' using errcode = '42501'; end if;
  if p_submission_id is null or p_avg_speed is null
    or not (p_avg_speed > 0 and p_avg_speed <= 3600)
    or p_device_type is null or p_device_type not in ('pc', 'mobile')
    or p_department is null or not exists (
      select 1 from practice_private.departments where name = p_department
    ) then
    raise exception 'INVALID_SCORE' using errcode = '22023';
  end if;

  -- Serialize concurrent submissions per verified auth user, not per client UUID.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_uid::text, 0));
  select * into v_previous from practice_private.submissions
  where user_id = v_uid and submission_id = p_submission_id;
  if found then
    if v_previous.department <> p_department or v_previous.avg_speed <> p_avg_speed
      or v_previous.device_type <> p_device_type then
      raise exception 'SUBMISSION_CONFLICT' using errcode = '22023';
    end if;
    return;
  end if;

  select count(*) filter (where created_at > now() - interval '1 minute'), count(*)
  into v_minute_count, v_day_count
  from practice_private.submissions
  where user_id = v_uid and created_at > now() - interval '1 day';
  if v_minute_count >= 5 or v_day_count >= 100 then
    raise exception 'RATE_LIMITED';
  end if;
  insert into practice_private.submissions(user_id, submission_id, department, avg_speed, device_type)
  values (v_uid, p_submission_id, p_department, p_avg_speed, p_device_type);
  insert into public.leaderboard(department, avg_speed, device_type, created_at)
  values (p_department, p_avg_speed, p_device_type, now());
end;
$$;

create or replace function public.practice_stats()
returns jsonb
language sql stable security definer set search_path = ''
as $$
  with bounds as (
    select ((now() at time zone 'Asia/Seoul')::date::timestamp at time zone 'Asia/Seoul') as start_at,
      (((now() at time zone 'Asia/Seoul')::date + 1)::timestamp at time zone 'Asia/Seoul') as end_at
  )
  select pg_catalog.jsonb_build_object(
    'total_visits', (select count(*) from public.visitors),
    'today_visits', (select count(*) from public.visitors, bounds
      where created_at >= start_at and created_at < end_at),
    'average_speed', (select coalesce(avg(l.avg_speed), 0)
      from public.leaderboard l join practice_private.departments d on d.name = l.department
      where l.avg_speed > 0 and l.avg_speed <= 3600
        and l.device_type in ('pc', 'mobile') and l.created_at is not null)
  );
$$;

create or replace function public.practice_rankings()
returns jsonb
language sql stable security definer set search_path = ''
as $$
  with bounds as (
    select ((now() at time zone 'Asia/Seoul')::date::timestamp at time zone 'Asia/Seoul') as start_at,
      (((now() at time zone 'Asia/Seoul')::date + 1)::timestamp at time zone 'Asia/Seoul') as end_at
  ), valid as materialized (
    select l.department, l.avg_speed, l.device_type, l.created_at
    from public.leaderboard l join practice_private.departments d on d.name = l.department
    where l.avg_speed > 0 and l.avg_speed <= 3600 and l.created_at is not null
      and l.device_type in ('pc', 'mobile')
  ), today_best as (
    select v.*, row_number() over (
      partition by department, device_type order by avg_speed, created_at
    ) as position
    from valid v, bounds where created_at >= start_at and created_at < end_at
  ), dept_best as (
    select v.*, row_number() over (partition by department order by avg_speed, created_at) as position
    from valid v
  )
  select pg_catalog.jsonb_build_object(
    'today_pc', (select coalesce(jsonb_agg(to_jsonb(r) order by avg_speed, created_at, department), '[]'::jsonb)
      from (select department, avg_speed, device_type, created_at from today_best
        where position = 1 and device_type = 'pc' order by avg_speed, created_at, department limit 3) r),
    'today_mobile', (select coalesce(jsonb_agg(to_jsonb(r) order by avg_speed, created_at, department), '[]'::jsonb)
      from (select department, avg_speed, device_type, created_at from today_best
        where position = 1 and device_type = 'mobile' order by avg_speed, created_at, department limit 3) r),
    'hall_of_fame', (select coalesce(jsonb_agg(to_jsonb(r) order by avg_speed, created_at, department), '[]'::jsonb)
      from (select * from valid order by avg_speed, created_at, department limit 10) r),
    'department_records', (select coalesce(jsonb_agg(to_jsonb(r) order by department, avg_speed, created_at), '[]'::jsonb)
      from (select department, avg_speed, device_type, created_at from dept_best where position <= 3) r)
  );
$$;

-- Functions default to PUBLIC EXECUTE in Postgres; restrict every entry point.
revoke all on function public.practice_record_visit() from public, anon, authenticated;
revoke all on function public.practice_submit_score(text, double precision, text, uuid) from public, anon, authenticated;
revoke all on function public.practice_stats() from public, anon, authenticated;
revoke all on function public.practice_rankings() from public, anon, authenticated;
grant execute on function public.practice_record_visit() to authenticated;
grant execute on function public.practice_submit_score(text, double precision, text, uuid) to authenticated;
grant execute on function public.practice_stats() to anon, authenticated;
grant execute on function public.practice_rankings() to anon, authenticated;

notify pgrst, 'reload schema';
commit;
