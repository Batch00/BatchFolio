-- DEMO-1: make the shared demo account read-only in the database.
-- Run by hand in the Supabase SQL editor.

-- ---------------------------------------------------------------------------
-- STEP 1: block direct writes by the demo user. Safe to run now and re-run.
-- Afterwards run: node --env-file=.env.local scripts/check-demo-readonly.mjs
--
-- The id below is DEMO_USER_ID in lib/constants.js.
-- ---------------------------------------------------------------------------
begin;

create or replace function batchfolio.demo_block_writes()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- auth.uid() is null for the service role, so reset-demo and nightly-snapshot still pass.
  if auth.uid() = '47c88099-a0b4-424e-a056-1ac108cefb48'::uuid then
    raise exception 'The BatchFolio demo account is read-only.'
      using errcode = '42501';
  end if;
  return coalesce(new, old);
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array[
    'accounts', 'holdings', 'liabilities', 'watchlist', 'transactions',
    'net_worth_snapshots', 'account_snapshots', 'holding_snapshots',
    'simplefin_connections'
  ] loop
    execute format('drop trigger if exists demo_read_only on batchfolio.%I', t);
    execute format(
      'create trigger demo_read_only
         before insert or update or delete on batchfolio.%I
         for each row execute function batchfolio.demo_block_writes()', t);
  end loop;
end;
$$;

commit;

-- ---------------------------------------------------------------------------
-- STEP 2: RUN ONLY AFTER THE NEW DEMO BUTTON WORKS IN PRODUCTION.
-- Replaces the old demo password with a random value nobody knows. The version
-- of the app before DEMO-1 signs in with that password, so running this early
-- breaks its demo button. It should return one row, demo@batchfolio.app.
--
-- Commented out so that running this whole file only applies step 1. To run
-- it, copy the statement into the SQL editor without the leading dashes.
-- ---------------------------------------------------------------------------
-- update auth.users set encrypted_password = extensions.crypt(encode(extensions.gen_random_bytes(32), 'hex'), extensions.gen_salt('bf')) where email = 'demo@batchfolio.app' returning email;
