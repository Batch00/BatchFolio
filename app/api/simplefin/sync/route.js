import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { createClient as createServiceClient } from '@supabase/supabase-js'
import { DEMO_USER_ID } from '@/lib/constants'
import { sessionSafeFetch } from '@/lib/session-fetch'
import { finnhubFetch } from '@/lib/finnhub'
import { lookupSecurityMetadata, metadataFromLookup, saveRows, syncSimplefin } from '@/supabase/functions/_shared/simplefin-sync'

// Required SQL migrations (run in Supabase SQL editor):
// ALTER TABLE batchfolio.accounts DROP CONSTRAINT IF EXISTS accounts_type_check;
// ALTER TABLE batchfolio.accounts ADD CONSTRAINT accounts_type_check
//   CHECK (type IN ('brokerage', 'retirement', 'bank'));
// ALTER TABLE batchfolio.accounts ADD COLUMN IF NOT EXISTS provider_url text;
// ALTER TABLE batchfolio.transactions ADD COLUMN IF NOT EXISTS tx_type text;
// ALTER TABLE batchfolio.transactions ADD COLUMN IF NOT EXISTS liability_id uuid REFERENCES batchfolio.liabilities(id);
// ALTER TABLE batchfolio.holdings ADD COLUMN IF NOT EXISTS security_type text;
// ALTER TABLE batchfolio.holdings ADD COLUMN IF NOT EXISTS provider_description text;
// ALTER TABLE batchfolio.holdings ADD COLUMN IF NOT EXISTS metadata_refreshed_at timestamptz;
// -- Ensure unique constraint exists for shadow account upsert:
// -- accounts already has unique on (user_id, simplefin_id) — verify with:
// -- SELECT indexname FROM pg_indexes WHERE tablename = 'accounts' AND indexname LIKE '%simplefin%';

// A user is waiting on Sync Now, so look a holding's name and type up during the sync
async function lookUpMetadata({ ticker, keptDescription, providerDesc }) {
  return metadataFromLookup(await lookupSecurityMetadata(ticker, finnhubFetch), keptDescription, providerDesc)
}

export async function POST() {
  try {
    // Get current user from session
    const cookieStore = await cookies()
    const supabaseAuth = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      {
        db: { schema: 'batchfolio' },
        global: { fetch: sessionSafeFetch },
        cookies: {
          getAll() { return cookieStore.getAll() },
          setAll(cookiesToSet) {
            try { cookiesToSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options)) } catch {}
          },
        },
      },
    )

    const { data: { user }, error: authErr } = await supabaseAuth.auth.getUser()
    if (authErr || !user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (user.id === DEMO_USER_ID) {
      return Response.json({ error: 'The demo account is read-only.' }, { status: 403 })
    }

    // Service role client for all DB operations
    const supabase = createServiceClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL,
      process.env.SERVICE_ROLE_KEY,
      {
        auth: { autoRefreshToken: false, persistSession: false },
        db: { schema: 'batchfolio' },
      },
    )

    const { status, message, counts } = await syncSimplefin({ supabase, userId: user.id, onMetadataDue: lookUpMetadata })
    if (status === 'none') {
      return Response.json({ error: 'No SimpleFIN connection' }, { status: 400 })
    }
    if (status === 'invalid') {
      return Response.json({ error: 'Invalid SimpleFIN connection' }, { status: 400 })
    }
    if (status === 'fresh') {
      return Response.json({
        alreadySynced: true,
        message: 'Already synced recently. SimpleFIN updates once per day.'
      })
    }
    if (status !== 'ok') {
      return Response.json({ error: message ?? 'Sync failed' }, { status: 500 })
    }

    // Write today's account balance snapshots
    // account_snapshots backfills automatically on each sync and nightly run
    const todayDate = new Date().toISOString().split('T')[0]
    const { data: snapshotAccounts, error: snapshotReadErr } = await supabase
      .from('accounts')
      .select('id, balance')
      .eq('user_id', user.id)
      .eq('is_synced', true)
      .eq('is_excluded', false)
      .eq('is_hidden', false)

    const snapshotRows = (snapshotAccounts ?? [])
      .filter((acc) => (acc.balance ?? 0) > 0)
      .map((acc) => ({ user_id: user.id, account_id: acc.id, balance: acc.balance, date: todayDate }))
    const snapshots = await saveRows(supabase, 'account_snapshots', snapshotRows, 'account_id,date')
    if (snapshotReadErr || snapshots.failed > 0) {
      counts.failedSteps++
      console.error('[simplefin] failed: account snapshots', snapshotReadErr?.code ?? snapshots.code)
    }

    return Response.json({ success: true, ...counts })
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}
