-- Cooking is the house calendar week in the household timezone.
-- An older still-open ballot is not this week. Create the calendar row when it is missing.

create or replace function private.open_cooking_week(hid uuid)
returns public.weeks
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  h public.households%rowtype;
  today date;
  cooking_start date;
  week_row public.weeks%rowtype;
begin
  select * into h from public.households where id = hid;
  if not found then
    return week_row;
  end if;

  today := private.house_local_date(h.timezone);
  cooking_start := private.week_start(h.week_starts_on, today);

  select * into week_row
  from public.weeks
  where household_id = hid
    and starts_on = cooking_start;

  return week_row;
end;
$$;

revoke all on function private.open_cooking_week(uuid) from public;

create or replace function private.ensure_cooking_week(hid uuid)
returns public.weeks
language plpgsql
security definer
set search_path = public
as $$
declare
  h public.households%rowtype;
  today date;
  cooking_start date;
  week_row public.weeks%rowtype;
begin
  select * into week_row from private.open_cooking_week(hid);
  if week_row.id is not null then
    return week_row;
  end if;

  select * into h from public.households where id = hid;
  if not found then
    return week_row;
  end if;

  today := private.house_local_date(h.timezone);
  cooking_start := private.week_start(h.week_starts_on, today);

  insert into public.weeks (household_id, starts_on, status)
  values (hid, cooking_start, 'voting')
  on conflict (household_id, starts_on) do nothing;

  select * into week_row
  from public.weeks
  where household_id = hid
    and starts_on = cooking_start;

  return week_row;
end;
$$;

revoke all on function private.ensure_cooking_week(uuid) from public;

create or replace function public.ensure_cooking_week()
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  hid uuid;
  cooking public.weeks%rowtype;
begin
  if uid is null then
    raise exception 'Not authenticated';
  end if;

  select household_id into hid
  from public.memberships
  where user_id = uid
  order by created_at asc
  limit 1;

  if hid is null then
    raise exception 'Not in a household';
  end if;

  select * into cooking from private.ensure_cooking_week(hid);
  if cooking.id is null then
    raise exception 'This household has no cooking week yet.';
  end if;

  return cooking.id;
end;
$$;

revoke all on function public.ensure_cooking_week() from public, anon;
grant execute on function public.ensure_cooking_week() to authenticated;

create or replace function private.ensure_planning_week(hid uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  cooking public.weeks%rowtype;
  today date;
  tz text;
  next_start date;
  wid uuid;
begin
  select * into cooking from private.ensure_cooking_week(hid);
  if cooking.id is null then
    raise exception 'This household has no cooking week yet.';
  end if;

  select timezone into tz from public.households where id = hid;
  today := private.house_local_date(tz);
  next_start := cooking.starts_on + 7;

  if exists (
    select 1
    from public.weeks
    where household_id = hid
      and starts_on > next_start
      and not (status = 'locked' and private.week_saturday(starts_on) < today)
  ) then
    raise exception 'Only one next week can be open.';
  end if;

  select id into wid
  from public.weeks
  where household_id = hid
    and starts_on = next_start;

  if wid is null then
    insert into public.weeks (household_id, starts_on, status)
    values (hid, next_start, 'voting')
    returning id into wid;
  end if;

  return wid;
end;
$$;

revoke all on function private.ensure_planning_week(uuid) from public;

create or replace function public.request_week_ballot(target_starts date default null)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  hid uuid;
  wid uuid;
  starts date;
  cooking public.weeks%rowtype;
  h public.households%rowtype;
  stores text[];
  rid uuid;
  keys text[];
  pool text[];
  counts integer[];
  nights integer;
  notes text;
begin
  if uid is null then
    raise exception 'Not authenticated';
  end if;

  select household_id into hid
  from public.memberships
  where user_id = uid and role = 'owner'
  order by created_at asc
  limit 1;

  if hid is null then
    raise exception 'Only an Admin can create this week''s meals.';
  end if;

  select * into h from public.households where id = hid;
  if not found then
    raise exception 'Household not found';
  end if;

  select * into cooking from private.ensure_cooking_week(hid);
  if cooking.id is null then
    raise exception 'This household has no cooking week yet.';
  end if;

  if target_starts is null then
    wid := cooking.id;
    starts := cooking.starts_on;
  else
    if target_starts is distinct from cooking.starts_on
      and target_starts is distinct from cooking.starts_on + 7 then
      raise exception 'Only this week and next week can be open.';
    end if;

    select id, starts_on into wid, starts
    from public.weeks
    where household_id = hid
      and starts_on = target_starts;

    if wid is null then
      raise exception 'That week is not open yet.';
    end if;
  end if;

  select p.counts, p.nights, p.instructions into counts, nights, notes
  from private.ballot_plates(hid, wid) as p;

  select coalesce(array_agg(name order by sort_order, name), '{}')
  into stores
  from public.household_stores
  where household_id = hid;

  select coalesce(array_agg(sm.recipe_key order by sm.saved_at desc), '{}')
  into keys
  from public.saved_meals sm
  where sm.household_id = hid
    and sm.requested_for_week = starts;

  select coalesce(array_agg(sm.recipe_key order by sm.saved_at desc), '{}')
  into pool
  from public.saved_meals sm
  where sm.household_id = hid
    and sm.requested_for_week is null
    and (
      sm.last_locked_at is null
      or sm.last_locked_at <= now() - interval '21 days'
    );

  select id into rid
  from public.ballot_requests
  where household_id = hid
    and week_id = wid
    and status = 'pending'
  order by created_at desc
  limit 1;

  if rid is not null then
    update public.ballot_requests
    set
      household_size = h.household_size,
      nights_planned = nights,
      night_headcounts = counts,
      special_instructions = notes,
      store_names = stores,
      weekly_budget_cents = h.weekly_budget_cents,
      postal_code = h.postal_code,
      requested_by = uid,
      saved_recipe_keys = keys,
      saved_pool_keys = pool,
      updated_at = now()
    where id = rid;
  else
    insert into public.ballot_requests (
      household_id,
      week_id,
      status,
      household_size,
      nights_planned,
      night_headcounts,
      special_instructions,
      store_names,
      weekly_budget_cents,
      postal_code,
      requested_by,
      saved_recipe_keys,
      saved_pool_keys
    )
    values (
      hid,
      wid,
      'pending',
      h.household_size,
      nights,
      counts,
      notes,
      stores,
      h.weekly_budget_cents,
      h.postal_code,
      uid,
      keys,
      pool
    )
    returning id into rid;
  end if;

  update public.households
  set setup_step = 9
  where id = hid
    and setup_step < 9;

  return rid;
end;
$$;

revoke all on function public.request_week_ballot(date) from public, anon;
grant execute on function public.request_week_ballot(date) to authenticated;
