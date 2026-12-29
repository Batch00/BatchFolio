// Deploy with:
// supabase functions deploy nightly-snapshot
// Runs nightly at 22:20 UTC from a pg_cron job (cron: 20 22 * * *), and again at 22:50 UTC
// from the nightly-snapshot-retry job (cron: 50 22 * * *, see
// supabase/manual/2026-11-23_nightly_snapshot_retry.sql and
// supabase/manual/2026-12-01_nightly_snapshot_schedule.sql). The retry skips the sync when the
// first run already synced within SYNC_FRESH_MS (in _shared/simplefin-sync.js), and redoes it
// when the first run timed out.
// Both jobs must send an x-cron-secret header matching CRON_SECRET.
// Required secrets: FINNHUB_API_KEY, APP_SUPABASE_URL,
// SERVICE_ROLE_KEY, CRON_SECRET, DEMO_USER_ID (optional - the demo user is found by email without it)
//
// Required SQL migrations (run in Supabase SQL editor before deploying):
// alter table batchfolio.accounts add column if not exists is_excluded boolean default false;
// alter table batchfolio.liabilities add column if not exists simplefin_id text unique;
// alter table batchfolio.liabilities add column if not exists is_synced boolean default false;
// alter table batchfolio.holdings add column if not exists security_type text;
// alter table batchfolio.holdings add column if not exists provider_description text;
// alter table batchfolio.holdings add column if not exists metadata_refreshed_at timestamptz;
// supabase/manual/2026-11-19_snapshot_runs.sql (creates batchfolio.snapshot_runs)
//
// Order of a run: for each user, sync SimpleFIN within SYNC_BUDGET_MS, then always write
// that user's snapshots from whatever is stored. The demo user goes after every real user, is
// never synced, and is skipped when less than DEMO_MIN_MS is left. Finnhub metadata refreshes
// run last, only while the run is inside RUN_BUDGET_MS.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { lookupSecurityMetadata, metadataFromLookup, saveRows, syncSimplefin } from '../_shared/simplefin-sync.js'

const TICKER_REGEX = /^[A-Z0-9.\-]{1,10}$/
const FINNHUB_SPACING_MS = 1000
const FINNHUB_TIMEOUT_MS = 5000
const METADATA_REFRESH_BUDGET = 20
// Time a single user's SimpleFIN sync may take before it stops and the snapshot is written.
// SimpleFIN can take over 60s to answer, so most of the run is given to it.
const SYNC_BUDGET_MS = 100_000
// Time from the start of the run after which no sync continues and no metadata refresh starts.
// Snapshots are still written after it. Kept well under the 150s Edge Function limit.
const RUN_BUDGET_MS = 135_000
// Time that must be left before the run deadline to start the demo user, whose quotes take about
// a second per ticker. With less, the demo is skipped and the 22:50 UTC retry picks it up.
const DEMO_MIN_MS = 20_000
let finnhubQueue: Promise<void> = Promise.resolve()
let lastFinnhubStart = 0

// A holding whose metadata is due for a Finnhub refresh. The refresh runs after every
// user's snapshot is written (see refreshMetadata).
type MetadataTask = {
  accountId: string
  simplefinId: string
  ticker: string
  providerDesc: string | null
  keptDescription: string | null
}

// State for one invocation. The quote cache makes each ticker's quote happen at most once
// per run, shared across users and accounts. Metadata lookups are queued during the sync
// and done once per ticker at the end.
type Run = {
  quotes: Map<string, Promise<number | null>>
  metadataQueue: MetadataTask[]
  metadataRefreshesLeft: number
  metadataRefreshed: number
  metadataDeferred: Set<string>
  finnhubCalls: number
  finnhub429s: number
  quoteFallbacks: number
  accountsNeedingAttention: number
  failedAccounts: number
  failedHoldings: number
  failedTransactions: number
  failedSteps: number
}

function newRun(): Run {
  return {
    quotes: new Map(),
    metadataQueue: [],
    metadataRefreshesLeft: METADATA_REFRESH_BUDGET,
    metadataRefreshed: 0,
    metadataDeferred: new Set(),
    finnhubCalls: 0,
    finnhub429s: 0,
    quoteFallbacks: 0,
    accountsNeedingAttention: 0,
    failedAccounts: 0,
    failedHoldings: 0,
    failedTransactions: 0,
    failedSteps: 0,
  }
}

// Every Finnhub call in this function goes through here. Calls wait their turn in a queue
// and start at least FINNHUB_SPACING_MS after the previous call started, parallel callers too.
// Throws on a non-2xx response with the HTTP status on err.status. Each call is aborted after
// FINNHUB_TIMEOUT_MS and then throws with no status, like a network error, so a hung call
// cannot push the run past the time limit.
async function finnhubFetch(run: Run, path: string, finnhubKey: string): Promise<any> {
  const turn = finnhubQueue.then(async () => {
    const wait = lastFinnhubStart + FINNHUB_SPACING_MS - Date.now()
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    lastFinnhubStart = Date.now()
  })
  finnhubQueue = turn
  await turn
  run.finnhubCalls++
  const res = await fetch(`https://finnhub.io/api/v1${path}&token=${finnhubKey}`, {
    signal: AbortSignal.timeout(FINNHUB_TIMEOUT_MS),
  })
  if (res.status === 429) run.finnhub429s++
  if (!res.ok) throw Object.assign(new Error(`Finnhub error ${res.status}`), { status: res.status })
  return res.json()
}

// One quote per ticker per run. Resolves to null when the quote failed or came back empty
// (Finnhub returns c = 0 for symbols it does not know).
function getQuote(run: Run, ticker: string, finnhubKey: string): Promise<number | null> {
  let quote = run.quotes.get(ticker)
  if (!quote) {
    quote = TICKER_REGEX.test(ticker)
      ? finnhubFetch(run, `/quote?symbol=${ticker}`, finnhubKey)
        .then((data) => (typeof data.c === 'number' && data.c > 0 ? data.c : null))
        .catch(() => null)
      : Promise.resolve(null)
    run.quotes.set(ticker, quote)
  }
  return quote
}

// Runs after every user's snapshot is written. Looks up each queued ticker once while the
// run is before the deadline and METADATA_REFRESH_BUDGET lasts. Tickers left over keep
// their stored metadata unmarked so a later night picks them up.
async function refreshMetadata(run: Run, supabase: any, finnhubKey: string, deadline: number): Promise<void> {
  const byTicker = new Map<string, MetadataTask[]>()
  for (const task of run.metadataQueue) {
    const tasks = byTicker.get(task.ticker) ?? []
    tasks.push(task)
    byTicker.set(task.ticker, tasks)
  }

  for (const [ticker, tasks] of byTicker) {
    if (Date.now() >= deadline || run.metadataRefreshesLeft <= 0) {
      run.metadataDeferred.add(ticker)
      continue
    }
    run.metadataRefreshesLeft--
    const lookup = await lookupSecurityMetadata(ticker, (path: string) => finnhubFetch(run, path, finnhubKey))
    for (const task of tasks) {
      const fields = metadataFromLookup(lookup, task.keptDescription, task.providerDesc)
      if (!fields) continue
      const { error } = await supabase.schema('batchfolio').from('holdings')
        .update(fields)
        .eq('account_id', task.accountId)
        .eq('simplefin_id', task.simplefinId)
      if (error) {
        run.failedSteps++
        console.error('[nightly] Security metadata update failed:', error.code)
      }
    }
    run.metadataRefreshed++
  }
}

// Names the failed step with the error code only: a database message can carry data
function stepError(step: string, error: { code?: string }): Error {
  return new Error(`${step}: ${error.code || 'no code'}`)
}

const USER_PAGE_SIZE = 1000

// Distinct user_ids with a row in batchfolio.accounts or batchfolio.simplefin_connections.
// Reads in pages so the project's max rows setting cannot truncate the list.
async function listBatchFolioUserIds(supabase: any): Promise<string[]> {
  const ids = new Set<string>()
  // Each table is ordered by a unique column so pages do not overlap or skip rows
  for (const [table, orderBy] of [['accounts', 'id'], ['simplefin_connections', 'user_id']]) {
    for (let from = 0; ; from += USER_PAGE_SIZE) {
      const { data, error } = await supabase.schema('batchfolio').from(table)
        .select('user_id')
        .order(orderBy)
        .range(from, from + USER_PAGE_SIZE - 1)
      if (error) throw new Error(error.message)
      for (const row of data ?? []) ids.add(row.user_id)
      if (!data || data.length < USER_PAGE_SIZE) break
    }
  }
  return [...ids]
}

// Constant-time check of the x-cron-secret header against CRON_SECRET.
// Both values are hashed first so the comparison does not leak their lengths.
async function hasValidCronSecret(req: Request): Promise<boolean> {
  const secret = Deno.env.get('CRON_SECRET')
  const provided = req.headers.get('x-cron-secret')
  if (!secret || !provided) return false
  const enc = new TextEncoder()
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(secret)),
    crypto.subtle.digest('SHA-256', enc.encode(provided)),
  ])
  const x = new Uint8Array(a)
  const y = new Uint8Array(b)
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}

Deno.serve(async (req) => {
  if (!(await hasValidCronSecret(req))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const supabase = createClient(
    Deno.env.get('APP_SUPABASE_URL')!,
    Deno.env.get('SERVICE_ROLE_KEY')!,
  ) as any

  const finnhubKey = Deno.env.get('FINNHUB_API_KEY')!
  const today = new Date().toISOString().split('T')[0]
  const startedAt = Date.now()
  const runDeadline = startedAt + RUN_BUDGET_MS
  const run = newRun()

  // Record the run in batchfolio.snapshot_runs (counts only, no user data). A failure to
  // record it is logged and never stops the run.
  const { data: runRow, error: runRowErr } = await supabase.schema('batchfolio').from('snapshot_runs')
    .insert({ started_at: new Date(startedAt).toISOString(), run_date: today })
    .select('id')
    .single()
  if (runRowErr) console.error('[nightly] Could not record run start:', runRowErr.message)
  const finishRunRow = async (fields: Record<string, unknown>) => {
    if (!runRow?.id) return
    const { error } = await supabase.schema('batchfolio').from('snapshot_runs')
      .update({
        finished_at: new Date().toISOString(),
        duration_ms: Date.now() - startedAt,
        finnhub_calls: run.finnhubCalls,
        ...fields,
      })
      .eq('id', runRow.id)
    if (error) console.error('[nightly] Could not record run end:', error.message)
  }

  // BatchFolio users only. The auth pool is shared with other apps, so list users from this schema.
  let userIds: string[]
  try {
    userIds = await listBatchFolioUserIds(supabase)
  } catch (err) {
    console.error('[nightly] Failed to list users:', (err as Error).message)
    await finishRunRow({ notes: 'Failed to list users' })
    return new Response(JSON.stringify({ error: 'Failed to list users' }), { status: 500 })
  }

  // Find demo user ID - check by email as fallback if DEMO_USER_ID env var is not set
  let DEMO_USER_ID = Deno.env.get('DEMO_USER_ID') || ''
  if (!DEMO_USER_ID) {
    for (const uid of userIds) {
      const { data, error } = await supabase.auth.admin.getUserById(uid)
      if (error) {
        await finishRunRow({ notes: 'Failed to look up users' })
        return new Response(JSON.stringify({ error: 'Failed to look up users' }), { status: 500 })
      }
      if (data.user?.email === 'demo@batchfolio.app') {
        DEMO_USER_ID = uid
        break
      }
    }
  }

  // The demo user goes last so it never delays a real user's snapshot
  if (userIds.includes(DEMO_USER_ID)) {
    userIds = [...userIds.filter((uid) => uid !== DEMO_USER_ID), DEMO_USER_ID]
  }

  const results: { uid: string; ok: boolean; skipped?: boolean; error?: string }[] = []
  let budgetExceeded = 0
  let syncFailed = 0
  let syncFresh = 0

  for (const uid of userIds) {
    const isDemo = uid === DEMO_USER_ID
    if (isDemo && runDeadline - Date.now() < DEMO_MIN_MS) {
      results.push({ uid, ok: true, skipped: true })
      continue
    }

    // Sync SimpleFIN data first (if user has a connection), within this user's budget and
    // the run's. A sync failure or timeout never stops the snapshot below, which then uses
    // the balances and holdings already stored. The demo user is never synced.
    if (!isDemo) {
      try {
        const outcome = await syncSimplefin({
          supabase,
          userId: uid,
          deadline: Math.min(Date.now() + SYNC_BUDGET_MS, runDeadline),
          // Finnhub is never called during the sync: refreshMetadata looks these up at the end
          onMetadataDue: (task: MetadataTask) => {
            run.metadataQueue.push(task)
            return null
          },
        })
        if (outcome.status === 'budget') budgetExceeded++
        if (outcome.status === 'failed' || outcome.status === 'invalid') syncFailed++
        if (outcome.status === 'fresh') syncFresh++
        run.accountsNeedingAttention += outcome.counts.skippedAccounts
        run.failedAccounts += outcome.counts.failedAccounts
        run.failedHoldings += outcome.counts.failedHoldings
        run.failedTransactions += outcome.counts.failedTransactions
        run.failedSteps += outcome.counts.failedSteps
      } catch (err) {
        syncFailed++
        console.error('[nightly] SimpleFIN sync failed:', (err as Error)?.name)
      }
    }

    try {
      // Fetch accounts for this user (include balance for synced accounts, exclude excluded accounts)
      const { data: accounts, error: accountsErr } = await supabase.schema('batchfolio').from('accounts')
        .select('id, is_synced, balance, is_excluded, is_hidden')
        .eq('user_id', uid)
      // A failed read here or below would write a wrong net worth, so write nothing for this user
      if (accountsErr) throw stepError('read accounts', accountsErr)

      const accountList = (accounts ?? []) as { id: string; is_synced: boolean; balance: number; is_excluded: boolean; is_hidden: boolean }[]

      // Filter out excluded and hidden accounts from all calculations
      const activeAccounts = accountList.filter((a: { is_excluded: boolean; is_hidden: boolean }) => !a.is_excluded && !a.is_hidden)

      // Calculate synced assets total directly from account balances
      const syncedAssetsTotal = activeAccounts
        .filter((a: { is_synced: boolean; balance: number }) => a.is_synced && (a.balance as number) > 0)
        .reduce((sum: number, a: { balance: number }) => sum + (a.balance as number), 0)

      // Fetch holdings for non-synced accounts (manual)
      const manualAccountIds = activeAccounts.filter((a: { is_synced: boolean }) => !a.is_synced).map((a: { id: string }) => a.id)
      let manualHoldings: { ticker: string; shares: number; avg_cost_basis: number; account_id: string; last_synced_price: number | null }[] = []

      if (manualAccountIds.length > 0) {
        const { data: holdingRows, error: holdingRowsErr } = await supabase.schema('batchfolio').from('holdings')
          .select('ticker, shares, avg_cost_basis, account_id, last_synced_price')
          .in('account_id', manualAccountIds)
        if (holdingRowsErr) throw stepError('read manual holdings', holdingRowsErr)
        manualHoldings = holdingRows ?? []
      }

      // Get unique tickers for manual holdings (skip CASH) and fetch live prices
      const tickers = [...new Set(manualHoldings.map((h) => h.ticker))].filter((t) => t !== 'CASH')
      const priceMap: Record<string, number> = {}

      await Promise.all(
        tickers.map(async (ticker) => {
          const quote = await getQuote(run, ticker, finnhubKey)
          if (quote !== null) {
            priceMap[ticker] = quote
            return
          }
          // A failed quote must not value the position at 0. Fall back to a price stored on
          // one of the user's holdings, then to the latest holding snapshot before today.
          let fallback = Number(manualHoldings.find((h) => h.ticker === ticker && Number(h.last_synced_price) > 0)?.last_synced_price) || 0
          if (!fallback) {
            const { data: lastSnap, error: lastSnapErr } = await supabase.schema('batchfolio').from('holding_snapshots')
              .select('price')
              .eq('user_id', uid)
              .eq('ticker', ticker)
              .lt('date', today)
              .gt('price', 0)
              .order('date', { ascending: false })
              .limit(1)
              .maybeSingle()
            if (lastSnapErr) throw stepError('read last price', lastSnapErr)
            fallback = Number(lastSnap?.price) || 0
          }
          if (fallback > 0) {
            run.quoteFallbacks++
          } else {
            console.error('[nightly] Quote failed and no earlier price is known, valuing at 0:', ticker)
          }
          priceMap[ticker] = fallback
        }),
      )

      // Calculate manual assets total
      const manualAssetsTotal = manualHoldings.reduce((sum, h) => {
        if (h.ticker === 'CASH') return sum + (h.avg_cost_basis ?? 0)
        return sum + h.shares * (priceMap[h.ticker] ?? 0)
      }, 0)

      const totalAssets = syncedAssetsTotal + manualAssetsTotal

      // Fetch total liabilities balance
      const { data: liabRows, error: liabErr } = await supabase.schema('batchfolio').from('liabilities')
        .select('balance')
        .eq('user_id', uid)
      if (liabErr) throw stepError('read liabilities', liabErr)

      const totalLiabilities = (liabRows ?? []).reduce(
        (sum: number, l: { balance: number }) => sum + l.balance,
        0,
      )

      const netWorth = totalAssets - totalLiabilities

      // Upsert snapshot for today
      const { error: upsertErr } = await supabase.schema('batchfolio').from('net_worth_snapshots').upsert(
        {
          user_id: uid,
          date: today,
          total_assets: totalAssets,
          total_liabilities: totalLiabilities,
          net_worth: netWorth,
        },
        { onConflict: 'user_id,date' },
      )

      if (upsertErr) throw stepError('save net worth snapshot', upsertErr)

      // Account balance snapshots, written in one batch
      const accountSnapshotRows: Record<string, unknown>[] = []
      for (const account of activeAccounts) {
        let balance = 0

        if (account.is_synced && (account.balance as number) > 0) {
          balance = account.balance as number
        } else if (!account.is_synced) {
          const acctHoldings = manualHoldings.filter(
            (h: { account_id?: string }) => (h as any).account_id === account.id
          )
          balance = acctHoldings.reduce((sum: number, h: { ticker: string; shares: number; avg_cost_basis: number }) => {
            if (h.ticker === 'CASH') return sum + (h.avg_cost_basis ?? 0)
            return sum + h.shares * (priceMap[h.ticker] ?? 0)
          }, 0)
        }

        if (balance <= 0) continue

        accountSnapshotRows.push({
          user_id: uid,
          account_id: account.id,
          balance,
          date: today,
        })
      }

      // Per-holding snapshots for time-based return calculations, written in one batch
      const { data: allHoldings, error: allHoldingsErr } = await (supabase as any)
        .schema('batchfolio')
        .from('holdings')
        .select('id, ticker, shares, last_synced_price, avg_cost_basis, account_id')
        .in('account_id', activeAccounts.map((a: { id: string }) => a.id))

      const holdingSnapshotRows: Record<string, unknown>[] = []
      for (const holding of (allHoldings ?? []) as {
        id: string; ticker: string; shares: number;
        last_synced_price: number | null; avg_cost_basis: number; account_id: string
      }[]) {
        if (holding.ticker === 'CASH') continue

        let price = holding.last_synced_price || 0
        if (!price && priceMap[holding.ticker]) {
          price = priceMap[holding.ticker]
        }
        if (price <= 0) continue

        holdingSnapshotRows.push({
          user_id: uid,
          holding_id: holding.id,
          ticker: holding.ticker,
          price,
          market_value: holding.shares * price,
          date: today,
        })
      }

      const snapshotErrors: string[] = []
      if (allHoldingsErr) snapshotErrors.push(`read holdings: ${allHoldingsErr.code}`)
      const accountSnaps = await saveRows(supabase, 'account_snapshots', accountSnapshotRows, 'account_id,date')
      if (accountSnaps.failed > 0) snapshotErrors.push(`account_snapshots: ${accountSnaps.code}`)
      const holdingSnaps = await saveRows(supabase, 'holding_snapshots', holdingSnapshotRows, 'holding_id,date')
      if (holdingSnaps.failed > 0) snapshotErrors.push(`holding_snapshots: ${holdingSnaps.code}`)
      if (snapshotErrors.length > 0) throw new Error(snapshotErrors.join('; '))

      results.push({ uid, ok: true })
    } catch (err) {
      console.error('[nightly] Snapshot failed:', String(err))
      results.push({ uid, ok: false, error: String(err) })
    }
  }

  // Metadata refreshes run only now that every snapshot is written, and only inside the run budget
  try {
    await refreshMetadata(run, supabase, finnhubKey, runDeadline)
  } catch (err) {
    console.error('[nightly] Security metadata refresh failed:', (err as Error)?.name)
  }

  const processed = results.filter((r) => r.ok && !r.skipped).length
  const skipped = results.filter((r) => r.skipped).length
  const failed = results.filter((r) => !r.ok).length

  // Run totals only, no user data
  console.log('[nightly] Run summary', JSON.stringify({
    durationMs: Date.now() - startedAt,
    finnhubCalls: run.finnhubCalls,
    finnhub429s: run.finnhub429s,
    quoteFallbacks: run.quoteFallbacks,
    budgetExceeded,
    syncFailed,
    syncFresh,
    accountsNeedingAttention: run.accountsNeedingAttention,
    failedAccounts: run.failedAccounts,
    failedHoldings: run.failedHoldings,
    failedTransactions: run.failedTransactions,
    failedSteps: run.failedSteps,
    metadataRefreshed: run.metadataRefreshed,
    metadataDeferred: run.metadataDeferred.size,
  }))

  await finishRunRow({
    processed,
    skipped,
    failed,
    budget_exceeded: budgetExceeded,
    notes: JSON.stringify({
      finnhub429s: run.finnhub429s,
      quoteFallbacks: run.quoteFallbacks,
      syncFailed,
      syncFresh,
      accountsNeedingAttention: run.accountsNeedingAttention,
      failedAccounts: run.failedAccounts,
      failedHoldings: run.failedHoldings,
      failedTransactions: run.failedTransactions,
      failedSteps: run.failedSteps,
      metadataRefreshed: run.metadataRefreshed,
      metadataDeferred: run.metadataDeferred.size,
    }),
  })

  return new Response(
    JSON.stringify({ date: today, processed, skipped, failed, budgetExceeded, results }),
    { headers: { 'Content-Type': 'application/json' } },
  )
})
