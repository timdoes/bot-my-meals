// SQL tests: cooking is the house calendar week, not an older ballot.
// In-memory Postgres (PGlite). `npm run test:sql`
import { PGlite } from "@electric-sql/pglite";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const migDir = path.join(here, "../../supabase/migrations");

const STUBS = `
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
  if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role; end if;
end $$;
create schema if not exists auth;
create table if not exists auth.users (id uuid primary key default gen_random_uuid(), email text, raw_user_meta_data jsonb default '{}'::jsonb, created_at timestamptz default now());
create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create or replace function auth.role() returns text language sql stable as $$ select current_setting('request.jwt.claim.role', true) $$;
create or replace function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
create schema if not exists extensions;
create publication supabase_realtime;
grant usage on schema public, auth to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`;

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const rows = (db, sql, params) => db.query(sql, params).then((r) => r.rows);

async function freshDb(today) {
  const db = new PGlite();
  await db.exec(STUBS);
  for (const f of fs.readdirSync(migDir).sort()) {
    await db.exec(fs.readFileSync(path.join(migDir, f), "utf8").replace(/create extension[^;]*;/gi, ""));
  }
  await db.exec(`
    create or replace function private.house_local_date(tz text)
    returns date
    language sql
    stable
    as $$ select date '${today}' $$;
  `);
  return db;
}

async function asUser(db, uid, fn) {
  await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub','${uid}',false);`);
  try {
    return await fn();
  } finally {
    await db.exec(`reset role; select set_config('request.jwt.claim.sub','',false);`);
  }
}

async function house(db) {
  const H = id(1);
  const U = id(11);
  await db.exec(`
    insert into auth.users(id,email) values ('${U}','o@example.test');
    insert into public.households(id,name,timezone) values ('${H}','House A','America/Los_Angeles');
    insert into public.memberships(household_id,user_id,role,display_name) values
      ('${H}','${U}','owner','Alex');
    insert into public.household_stores(id,household_id,name,slug) values
      ('${id(31)}','${H}','Market','market');
  `);
  return { H, U };
}

describe("calendar cooking week", () => {
  it("does not return an older still-open ballot as cooking on 8 Dec 2026 PT", async () => {
    const db = await freshDb("2026-12-08");
    const { H } = await house(db);
    await db.query(
      `insert into public.weeks(household_id,starts_on,status) values ($1,'2026-11-16','voting')`,
      [H],
    );

    const open = await rows(
      db,
      `select id, to_char(starts_on,'YYYY-MM-DD') as starts_on from private.open_cooking_week($1) as w`,
      [H],
    );
    assert.equal(open[0]?.id ?? null, null);

    const created = await rows(
      db,
      `select id, to_char(starts_on,'YYYY-MM-DD') as starts_on from private.ensure_cooking_week($1) as w`,
      [H],
    );
    assert.equal(created[0].starts_on, "2026-12-06");

    const again = await rows(
      db,
      `select id, to_char(starts_on,'YYYY-MM-DD') as starts_on from private.open_cooking_week($1) as w`,
      [H],
    );
    assert.equal(again[0].id, created[0].id);
    assert.equal(again[0].starts_on, "2026-12-06");

    const old = await rows(
      db,
      `select to_char(starts_on,'YYYY-MM-DD') as starts_on from public.weeks where household_id=$1 order by starts_on`,
      [H],
    );
    assert.deepEqual(
      old.map((row) => row.starts_on),
      ["2026-11-16", "2026-12-06"],
    );
    await db.close();
  });

  it("creates the calendar week at a month boundary, not the previous ballot", async () => {
    const db = await freshDb("2026-12-01");
    const { H } = await house(db);
    await db.query(
      `insert into public.weeks(household_id,starts_on,status) values ($1,'2026-11-22','voting')`,
      [H],
    );
    const created = await rows(
      db,
      `select to_char(starts_on,'YYYY-MM-DD') as starts_on from private.ensure_cooking_week($1) as w`,
      [H],
    );
    assert.equal(created[0].starts_on, "2026-11-29");
    await db.close();
  });

  it("creates the calendar week at a year boundary", async () => {
    const db = await freshDb("2027-01-01");
    const { H } = await house(db);
    await db.query(
      `insert into public.weeks(household_id,starts_on,status) values ($1,'2026-12-20','voting')`,
      [H],
    );
    const created = await rows(
      db,
      `select to_char(starts_on,'YYYY-MM-DD') as starts_on from private.ensure_cooking_week($1) as w`,
      [H],
    );
    assert.equal(created[0].starts_on, "2026-12-27");
    await db.close();
  });

  it("queues Create this week's meals on the calendar week, not the older ballot", async () => {
    const db = await freshDb("2026-12-08");
    const { H, U } = await house(db);
    const [old] = await rows(
      db,
      `insert into public.weeks(household_id,starts_on,status) values ($1,'2026-11-16','voting') returning id`,
      [H],
    );
    const rid = await asUser(db, U, async () => {
      const [row] = await rows(db, `select public.request_week_ballot() as id`);
      return row.id;
    });
    const [ballot] = await rows(
      db,
      `select br.week_id, to_char(w.starts_on,'YYYY-MM-DD') as starts_on
       from public.ballot_requests br
       join public.weeks w on w.id = br.week_id
       where br.id = $1`,
      [rid],
    );
    assert.equal(ballot.starts_on, "2026-12-06");
    assert.notEqual(ballot.week_id, old.id);
    await db.close();
  });

  it("drops the older-ballot fallback from open_cooking_week", async () => {
    const db = await freshDb("2026-12-08");
    const [{ src }] = await rows(
      db,
      `select pg_get_functiondef('private.open_cooking_week(uuid)'::regprocedure) as src`,
    );
    assert.match(src, /starts_on = cooking_start/);
    assert.doesNotMatch(src, /order by starts_on desc/);
    const [{ plan }] = await rows(
      db,
      `select pg_get_functiondef('private.ensure_planning_week(uuid)'::regprocedure) as plan`,
    );
    assert.match(plan, /private\.ensure_cooking_week/);
    const [{ ballot }] = await rows(
      db,
      `select pg_get_functiondef('public.request_week_ballot(date)'::regprocedure) as ballot`,
    );
    assert.match(ballot, /private\.ensure_cooking_week/);
    await db.close();
  });
});
