-- =====================================================================
-- Family Financial Record Book: Supabase setup (run once in the SQL editor)
-- Before running: Authentication > Providers > enable Google, add your
-- Google OAuth client ID/secret, and add your site URL to Redirect URLs.
-- Settings you may change are marked CONFIG.
-- DATA POLICY: these tables hold AUTH DETAILS ONLY (name, email, referral code, trial
-- dates, access codes). Never add columns or tables for book records or CSV data.
-- NOTE: written to match database.js (test) but not yet run against a live
-- project. Test it in a Supabase dev project first.
-- =====================================================================

create table if not exists public.profiles (
  id             uuid primary key references auth.users(id) on delete cascade,
  email          text not null,
  full_name      text,
  referral_code  text unique not null,
  referred_by    uuid references public.profiles(id) on delete set null,
  first_login_at timestamptz not null default now(),
  trial_ends_at  timestamptz not null,
  access_until   timestamptz
);

-- Key that locks this user's backup files (a secret, never any book data).
alter table public.profiles add column if not exists backup_key text not null default encode(extensions.gen_random_bytes(32), 'base64');

-- Allow access: owner lets an existing user restore the owner's backup files.
create table if not exists public.allowed_access (
  owner_id uuid not null references public.profiles(id) on delete cascade,
  user_id  uuid not null references public.profiles(id) on delete cascade,
  added_at timestamptz not null default now(),
  primary key (owner_id, user_id)
);
alter table public.allowed_access enable row level security;

create table if not exists public.access_codes (
  code             text primary key,
  owner_id         uuid references public.profiles(id) on delete cascade,   -- null = anyone can redeem
  state            text not null default 'Not Used' check (state in ('Not Used','Used')),
  source           text not null default 'referral' check (source in ('referral','admin','purchase')),
  hours            int  not null default 24,                                -- Premium time this code adds (24 = referral reward, 720 = 30 days, 8760 = 1 year)
  referred_user_id uuid references public.profiles(id) on delete set null,
  created_at       timestamptz not null default now(),
  used_at          timestamptz,
  used_by          uuid references public.profiles(id) on delete set null
);
create index if not exists access_codes_owner_idx on public.access_codes(owner_id);

-- Referral codes you hand out yourself (campaigns, launch offers). They start the
-- free month but do not create a reward code for anyone.
create table if not exists public.campaign_codes (code text primary key, label text);

-- Lock the tables: the app can only use the functions below.
alter table public.profiles       enable row level security;
alter table public.access_codes   enable row level security;
alter table public.campaign_codes enable row level security;

-- ---------------------------------------------------------------------
create or replace function public.get_account() returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare uid uuid := auth.uid(); p public.profiles%rowtype;
begin
  if uid is null then raise exception 'not_authenticated'; end if;
  select * into p from public.profiles where id = uid;
  return jsonb_build_object(
    'server_time', now(),
    'profile', case when p.id is null then null else to_jsonb(p) end,
    'codes', coalesce((select jsonb_agg(to_jsonb(c) order by c.created_at desc)
                       from public.access_codes c where c.owner_id = uid), '[]'::jsonb),
    'referrals', coalesce((select jsonb_agg(jsonb_build_object(
                       'name', r.full_name,
                       'email_masked', left(r.email, 2) || '***' || substr(r.email, position('@' in r.email)),
                       'joined_at', r.first_login_at) order by r.first_login_at desc)
                       from public.profiles r where r.referred_by = uid), '[]'::jsonb),
    'allowed', coalesce((select jsonb_agg(jsonb_build_object('email', u.email, 'name', u.full_name, 'added_at', l.added_at) order by l.added_at desc)
                       from public.allowed_access l join public.profiles u on u.id = l.user_id where l.owner_id = uid), '[]'::jsonb),
    'shared_with_me', coalesce((select jsonb_agg(jsonb_build_object('owner_id', o.id, 'email', o.email, 'name', o.full_name))
                       from public.allowed_access l join public.profiles o on o.id = l.owner_id where l.user_id = uid), '[]'::jsonb));
end $$;

-- ---------------------------------------------------------------------
create or replace function public.complete_first_login(ref text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  uid uuid := auth.uid();
  v_require_ref boolean := false;    -- CONFIG: false = referral code is optional at first login
  v_trial_days  int     := 30;       -- CONFIG: free days after first login
  v_code text := upper(trim(coalesce(ref, '')));
  v_direct boolean := (upper(trim(coalesce(ref, ''))) in ('NOREFERRAL', 'DIRECT'));   -- no-referral keywords
  v_owner uuid; v_campaign boolean := false; v_my text; v_ac text; v_email text; v_name text;
begin
  if uid is null then raise exception 'not_authenticated'; end if;
  if exists (select 1 from public.profiles where id = uid) then raise exception 'already_registered'; end if;

  if v_direct then v_code := ''; end if;

  if v_code <> '' then
    select id into v_owner from public.profiles where referral_code = v_code;
    select true into v_campaign from public.campaign_codes where upper(code) = v_code;
    if v_owner is null and not coalesce(v_campaign, false) then raise exception 'invalid_referral_code'; end if;
  elsif v_require_ref and not v_direct then
    raise exception 'referral_required';
  end if;

  select email, coalesce(raw_user_meta_data->>'full_name', raw_user_meta_data->>'name', split_part(email, '@', 1))
    into v_email, v_name from auth.users where id = uid;

  loop
    v_my := 'FFR-' || upper(encode(gen_random_bytes(3), 'hex'));
    exit when not exists (select 1 from public.profiles where referral_code = v_my);
  end loop;

  insert into public.profiles (id, email, full_name, referral_code, referred_by, trial_ends_at)
  values (uid, v_email, v_name, v_my, v_owner, now() + make_interval(days => v_trial_days));

  if v_owner is not null then       -- reward: one "Not Used" access code for the referrer
    loop
      v_ac := upper(encode(gen_random_bytes(6), 'hex'));
      v_ac := 'AC-' || substr(v_ac,1,4) || '-' || substr(v_ac,5,4) || '-' || substr(v_ac,9,4);
      exit when not exists (select 1 from public.access_codes where code = v_ac);
    end loop;
    insert into public.access_codes (code, owner_id, source, referred_user_id) values (v_ac, v_owner, 'referral', uid);
  end if;

  return public.get_account();
end $$;

-- ---------------------------------------------------------------------
create or replace function public.redeem_access_code(c text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  uid uuid := auth.uid();
  v_hours int := 24;                 -- CONFIG: hours of access per code
  p public.profiles%rowtype; ac public.access_codes%rowtype;
begin
  if uid is null then raise exception 'not_authenticated'; end if;
  select * into p from public.profiles where id = uid;
  if not found then raise exception 'no_profile'; end if;
  select * into ac from public.access_codes where code = upper(trim(coalesce(c, ''))) for update;
  if not found then raise exception 'invalid_code'; end if;
  if ac.state = 'Used' then raise exception 'code_already_used'; end if;
  if ac.owner_id is not null and ac.owner_id <> uid then raise exception 'code_not_yours'; end if;

  update public.access_codes set state = 'Used', used_at = now(), used_by = uid where code = ac.code;
  -- Premium time is ADDED after any Premium time the user already has (trial or earlier code)
  update public.profiles set access_until = greatest(now(), p.trial_ends_at, coalesce(p.access_until, '-infinity'::timestamptz))
                                         + make_interval(hours => coalesce(ac.hours, v_hours)) where id = uid;
  return public.get_account();
end $$;

-- ---------------------------------------------------------------------
create or replace function public.add_allowed(e text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare uid uuid := auth.uid(); p public.profiles%rowtype; u public.profiles%rowtype;
begin
  if uid is null then raise exception 'not_authenticated'; end if;
  select * into p from public.profiles where id = uid;
  if not found then raise exception 'no_profile'; end if;
  if not (p.trial_ends_at > now() or coalesce(p.access_until, '-infinity'::timestamptz) > now()) then raise exception 'premium_required'; end if;
  select * into u from public.profiles where lower(email) = lower(trim(coalesce(e, '')));
  if not found then raise exception 'user_not_found'; end if;
  if u.id = uid then raise exception 'cannot_add_self'; end if;
  if exists (select 1 from public.allowed_access where owner_id = uid and user_id = u.id) then raise exception 'already_allowed'; end if;
  if (select count(*) from public.allowed_access where owner_id = uid) >= 5 then raise exception 'allow_limit'; end if;
  insert into public.allowed_access (owner_id, user_id) values (uid, u.id);
  return public.get_account();
end $$;

create or replace function public.remove_allowed(e text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'not_authenticated'; end if;
  delete from public.allowed_access where owner_id = uid
    and user_id in (select id from public.profiles where lower(email) = lower(trim(coalesce(e, ''))));
  return public.get_account();
end $$;

-- Returns the backup key to the owner, or to someone the owner has allowed. Nobody else.
create or replace function public.get_backup_key(o uuid) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare uid uuid := auth.uid(); p public.profiles%rowtype;
begin
  if uid is null then raise exception 'not_authenticated'; end if;
  select * into p from public.profiles where id = o;
  if not found then raise exception 'owner_not_found'; end if;
  if o <> uid and not exists (select 1 from public.allowed_access where owner_id = o and user_id = uid) then raise exception 'access_denied'; end if;
  return jsonb_build_object('key', p.backup_key, 'owner_email', p.email);
end $$;

revoke all on function public.add_allowed(text)    from public, anon;
revoke all on function public.remove_allowed(text) from public, anon;
revoke all on function public.get_backup_key(uuid) from public, anon;
grant execute on function public.add_allowed(text), public.remove_allowed(text), public.get_backup_key(uuid) to authenticated;

-- PLANS: Premium = the free first month or any active access code; otherwise the user is on the Free plan.
-- The plan limits themselves are enforced in the app, not here.
-- Only signed-in users may call the functions.
revoke all on function public.get_account()              from public, anon;
revoke all on function public.complete_first_login(text) from public, anon;
revoke all on function public.redeem_access_code(text)    from public, anon;
grant execute on function public.get_account()              to authenticated;
grant execute on function public.complete_first_login(text) to authenticated;
grant execute on function public.redeem_access_code(text)   to authenticated;

-- Example: create a campaign referral code and an admin access code anyone can redeem
-- insert into public.campaign_codes (code, label) values ('LAUNCH2026', 'Launch offer');
-- insert into public.access_codes (code, owner_id, source, hours) values ('AC-PREM-30D0-0001', null, 'purchase', 720);   -- 30 days Premium
-- insert into public.access_codes (code, owner_id, source, hours) values ('AC-PREM-1YR0-0001', null, 'purchase', 8760);  -- 1 year Premium
