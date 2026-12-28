-- FOLIO-4: clear the old holdings of ONE account you really sold out of.
-- Run by hand in the Supabase SQL editor, only when you need it.
--
-- Why: when SimpleFIN returns an account with a balance but no holdings, the sync cannot tell
-- "sold everything" from "the list is missing", so it always keeps the stored holdings and
-- cash. After a real sell-out, delete the old holdings here. The next sync then finds no
-- holdings, and records the whole balance as cash. Net worth uses the account balance, so it
-- is right before, during and after.
--
-- What happens to the account's history:
--   - The account's own history (account_snapshots, net_worth_snapshots) and its transactions
--     are not touched. Its balance chart stays complete.
--   - The daily price history of the deleted holdings is in holding_snapshots, one row per
--     holding per day. What happens to it depends on the foreign key from holding_snapshots to
--     holdings, which is not recorded in this repo. The preview shows it in on_delete_rule:
--       CASCADE         that history is deleted for good with the holdings
--       SET NULL        the history rows stay, no longer linked to a holding
--       NO ACTION       the delete is refused while history exists, and nothing changes
--       RESTRICT        same as NO ACTION
--       no foreign key  the history rows stay as they are
--   - If you buy the same stock again later, it starts as a new holding with new history.

-- ---------------------------------------------------------------------------
-- STEP 1: PREVIEW. Read-only. Fill in the account id and run this file.
-- To find the id: select id, name, provider, balance from batchfolio.accounts;
-- Check that it is the right account and that every holding listed was really sold.
-- ---------------------------------------------------------------------------
with target as (
  select '00000000-0000-0000-0000-000000000000'::uuid as account_id  -- <-- account id
)
select
  a.name              as account,
  a.balance           as account_balance,
  a.last_balance_date,
  h.ticker,
  h.description,
  h.shares,
  h.updated_at        as last_listed_by_simplefin,
  (select count(*) from batchfolio.holding_snapshots s where s.holding_id = h.id) as history_rows,
  coalesce(
    (select case c.confdeltype
              when 'c' then 'CASCADE'
              when 'n' then 'SET NULL'
              when 'd' then 'SET DEFAULT'
              when 'r' then 'RESTRICT'
              else 'NO ACTION'
            end
     from pg_constraint c
     where c.contype = 'f'
       and c.conrelid = 'batchfolio.holding_snapshots'::regclass
       and c.confrelid = 'batchfolio.holdings'::regclass
     limit 1),
    'no foreign key') as on_delete_rule
from target t
join batchfolio.accounts a on a.id = t.account_id
join batchfolio.holdings h on h.account_id = a.id
where h.simplefin_id is not null
  and h.simplefin_id not like '%-cash'
order by h.ticker;

-- ---------------------------------------------------------------------------
-- STEP 2: DELETE. Cannot be undone. Commented out so that running this file only previews.
-- Fill in the same account id, then run the statement without the leading dashes. It returns
-- the rows it deleted, which should match the preview. The cash row is kept, and the next
-- sync sets it to the full balance. Holdings you added by hand are not touched.
-- ---------------------------------------------------------------------------
-- delete from batchfolio.holdings
-- where account_id = '00000000-0000-0000-0000-000000000000'::uuid  -- <-- account id
--   and simplefin_id is not null
--   and simplefin_id not like '%-cash'
-- returning ticker, shares, simplefin_id;
