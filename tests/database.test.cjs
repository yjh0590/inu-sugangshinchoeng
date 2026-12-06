const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');

test('security migration, role grants, validation, rate limits, and complete ranking aggregation', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  // Reproduce ordinary Supabase roles/auth functions without contacting production.
  await db.exec(`
    create role anon; create role authenticated;
    create schema auth;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema public, auth to anon, authenticated;
    grant execute on function auth.uid() to anon, authenticated;
    create table public.leaderboard (
      id bigint generated always as identity primary key,
      department text, avg_speed double precision, device_type text,
      created_at timestamptz default now()
    );
    create table public.visitors (
      id bigint generated always as identity primary key,
      created_at timestamptz default now()
    );
    grant all on public.leaderboard, public.visitors to anon, authenticated;
    grant insert(department, avg_speed, device_type) on public.leaderboard to authenticated;
    create policy legacy_open on public.leaderboard for all using (true) with check (true);
    insert into public.leaderboard(department, avg_speed, device_type) values ('<img onerror=alert(1)>', 1, 'pc');
  `);
  const migration = fs.readFileSync('supabase/security.sql', 'utf8');
  await db.exec(migration);
  await db.exec(migration); // Re-running must preserve data and permissions.
  const [{ count: legacy }] = (await db.query('select count(*) from public.leaderboard')).rows;
  assert.equal(Number(legacy), 1);

  const departments = (await db.query('select name from practice_private.departments order by name')).rows;
  const html = fs.readFileSync('index.html', 'utf8');
  const pageDepartments = [...html.matchAll(/<option value="([^"]+)">/g)].map(match => match[1]).sort();
  assert.deepEqual(departments.map(row => row.name).sort(), pageDepartments, 'frontend and DB allowlists agree');
  const department = departments[0].name;
  const user = randomUUID();
  await db.query('insert into auth.users values ($1)', [user]);
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [user]);

  await t.test('public and signed-in clients cannot bypass the RPC with table/column grants', async () => {
    for (const role of ['anon', 'authenticated']) {
      await db.exec(`set role ${role}`);
      await assert.rejects(db.query('insert into public.leaderboard(department, avg_speed, device_type) values ($1,1,$2)', [department, 'pc']), /permission denied/);
      await assert.rejects(db.query('select * from public.visitors'), /permission denied/);
      await assert.rejects(db.query('delete from public.leaderboard'), /permission denied/);
      await assert.rejects(db.query('update public.leaderboard set avg_speed=1'), /permission denied/);
      await assert.rejects(db.query('select * from practice_private.submissions'), /permission denied/);
      await db.exec('reset role');
    }
  });

  await t.test('public reads work but anonymous unauthenticated writes are forbidden', async () => {
    await db.exec('set role anon');
    const stats = (await db.query('select public.practice_stats() as data')).rows[0].data;
    assert.equal(stats.average_speed, 0, 'historical invalid department excluded');
    await db.query('select public.practice_rankings()');
    await assert.rejects(db.query('select public.practice_record_visit()'), /permission denied/);
    await assert.rejects(db.query('select public.practice_submit_score($1,1,$2,$3)', [department, 'pc', randomUUID()]), /permission denied/);
    await db.exec('reset role');
  });

  await db.exec('set role authenticated');
  await t.test('visits are counted once per authenticated user per Korean day', async () => {
    await db.query('select public.practice_record_visit()');
    await db.query('select public.practice_record_visit()');
    const stats = (await db.query('select public.practice_stats() as data')).rows[0].data;
    assert.equal(stats.total_visits, 1);
    assert.equal(stats.today_visits, 1);
  });

  await t.test('validation rejects spoofed departments, devices, non-finite and out-of-range scores', async () => {
    const bad = [[department, 0, 'pc'], [department, -1, 'pc'], [department, 3601, 'pc'],
      [department, NaN, 'pc'], [department, Infinity, 'pc'], [department, null, 'pc'],
      ['<img src=x onerror=alert(1)>', 1, 'pc'], ['constructor', 1, 'pc'],
      [null, 1, 'pc'], [department, 1, 'tablet'], [department, 1, null]];
    for (const [dept, speed, device] of bad) {
      await assert.rejects(db.query('select public.practice_submit_score($1,$2,$3,$4)', [dept, speed, device, randomUUID()]), /INVALID_SCORE/);
    }
    await assert.rejects(db.query('select public.practice_submit_score($1,1,$2,null)', [department, 'pc']), /INVALID_SCORE/);
  });

  await t.test('idempotent retries insert one record and cannot change the payload', async () => {
    const id = randomUUID();
    const args = [department, 1, 'pc', id];
    await db.query('select public.practice_submit_score($1,$2,$3,$4)', args);
    await db.query('select public.practice_submit_score($1,$2,$3,$4)', args);
    const rankings = (await db.query('select public.practice_rankings() as data')).rows[0].data;
    assert.equal(rankings.hall_of_fame.length, 1);
    await assert.rejects(db.query('select public.practice_submit_score($1,2,$2,$3)', [department, 'pc', id]), /SUBMISSION_CONFLICT/);
  });

  await t.test('6th submission in one minute is rejected', async () => {
    for (let i = 0; i < 4; i++) await db.query('select public.practice_submit_score($1,2,$2,$3)', [department, 'mobile', randomUUID()]);
    await assert.rejects(db.query('select public.practice_submit_score($1,2,$2,$3)', [department, 'pc', randomUUID()]), /RATE_LIMITED/);
  });
  await db.exec('reset role');

  await t.test('100 submissions in the last day are limited even outside the minute window', async () => {
    await db.query(`insert into practice_private.submissions(user_id, submission_id, department, avg_speed, device_type, created_at)
      select $1, gen_random_uuid(), $2, 1, 'pc', now() - interval '2 hours' from generate_series(1,95)`, [user, department]);
    await db.exec('set role authenticated');
    await assert.rejects(db.query('select public.practice_submit_score($1,2,$2,$3)', [department, 'pc', randomUUID()]), /RATE_LIMITED/);
    await db.exec('reset role');
  });

  await t.test('aggregation includes records beyond 1000 rows and uses Korean midnight bounds', async () => {
    await db.query(`insert into public.leaderboard(department, avg_speed, device_type, created_at)
      select $1, 1000, 'pc', now() - interval '2 days' from generate_series(1,1200)`, [department]);
    await db.query(`insert into public.leaderboard(department, avg_speed, device_type, created_at)
      values ($1,0.5,'pc', ((now() at time zone 'Asia/Seoul')::date::timestamp at time zone 'Asia/Seoul')),
        ($2,0.4,'mobile', (((now() at time zone 'Asia/Seoul')::date + 1)::timestamp at time zone 'Asia/Seoul'))`,
      [departments[1].name, departments[2].name]);
    await db.exec('set role anon');
    const stats = (await db.query('select public.practice_stats() as data')).rows[0].data;
    assert.ok(stats.average_speed > 990, 'average covers all rows');
    const rankings = (await db.query('select public.practice_rankings() as data')).rows[0].data;
    assert.equal(rankings.hall_of_fame.length, 10);
    assert.equal(rankings.today_pc[0].avg_speed, 0.5, 'Korean midnight included');
    assert.equal(rankings.today_mobile.some(row => row.avg_speed === 0.4), false, 'next midnight excluded');
    assert.equal(new Set(rankings.today_pc.map(row => row.department)).size, rankings.today_pc.length);
    for (const dept of departments) assert.ok(rankings.department_records.filter(row => row.department === dept.name).length <= 3);
    await db.exec('reset role');
  });

  await t.test('a signed-in role with no actual user identity cannot write', async () => {
    await db.query("select set_config('request.jwt.claim.sub', '', false)");
    await db.exec('set role authenticated');
    await assert.rejects(db.query('select public.practice_record_visit()'), /AUTH_REQUIRED/);
    await assert.rejects(db.query('select public.practice_submit_score($1,1,$2,$3)', [department, 'pc', randomUUID()]), /AUTH_REQUIRED/);
    await db.exec('reset role');
  });
});
