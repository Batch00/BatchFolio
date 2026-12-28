// The SimpleFIN sync, used by both app/api/simplefin/sync/route.js (Sync Now) and
// supabase/functions/nightly-snapshot/index.ts. Next.js and Deno both import this file, so
// keep it plain JavaScript: no package imports and nothing specific to Node or Deno.
//
// Logs carry a step name, a database error code and our own row ids only. Never log account
// names, tickers, SimpleFIN ids, error messages or the SimpleFIN URL.

const DAY_MS = 24 * 60 * 60 * 1000
const LOOKBACK_DAYS = 90
const CASH_MINIMUM_BALANCE = 0.01
const UPSERT_CHUNK_SIZE = 500
// A user synced within this long (by Sync Now or the nightly job) is not synced again. It is
// the Sync Now rate limit, and makes the 22:50 UTC retry skip the sync when the 22:20 run did it.
const SYNC_FRESH_MS = 60 * 60 * 1000

export const SIMPLEFIN_HOSTS = ['bridge.simplefin.org', 'beta-bridge.simplefin.org']

// True only for an https URL on a SimpleFIN Bridge host. Used for the claim URL,
// the access URL returned by the claim, and the stored access URL before each sync.
export function isSimplefinUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && SIMPLEFIN_HOSTS.includes(url.host)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Security metadata (names and types from Finnhub)
// ---------------------------------------------------------------------------

const TICKER_REGEX = /^[A-Z0-9.\-]{1,10}$/
const METADATA_TTL_MIN_MS = 5 * DAY_MS
const METADATA_TTL_SPREAD_MS = 4 * DAY_MS

// Effective metadata TTL between 5 and 9 days, fixed per ticker by an FNV-1a hash, so
// holdings refreshed on the same night do not all expire on the same night again.
function metadataTtlMs(ticker) {
  let hash = 0x811c9dc5
  for (let i = 0; i < ticker.length; i++) {
    hash ^= ticker.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return METADATA_TTL_MIN_MS + ((hash >>> 0) % (METADATA_TTL_SPREAD_MS + 1))
}

// One metadata lookup: search, plus profile2 when the search matched. finnhubFetch takes a
// path with its query and must throw with the HTTP status on err.status.
export async function lookupSecurityMetadata(ticker, finnhubFetch) {
  try {
    const search = await finnhubFetch(`/search?q=${ticker}`)
    const match = (search.result || []).find((r) => r.symbol === ticker)
    if (!match) return { kind: 'ok', meta: null }
    // profile2 is empty for ETFs and 403s for some symbols; fall back to other names.
    // A 429 is rethrown so the whole lookup is retried next sync.
    const profile = await finnhubFetch(`/stock/profile2?symbol=${ticker}`).catch((err) => {
      if (err.status === 429) throw err
      return {}
    })
    return { kind: 'ok', meta: { name: profile.name || null, searchName: match.description || null, type: match.type || null } }
  } catch (err) {
    if (err.status === 429) {
      console.error('[simplefin] Security metadata rate limited, retrying next sync')
      return { kind: 'rateLimited' }
    }
    // Never log the error message: a network error's message can include the URL with the token
    const reason = err.status ? `HTTP ${err.status}` : err.name === 'TimeoutError' ? 'timeout' : 'network error'
    console.error('[simplefin] Security metadata error, not retrying until the TTL passes:', reason)
    return { kind: 'failed' }
  }
}

// Fields to store after a metadata lookup. Null when the lookup was rate limited: the stored
// provider_description and metadata_refreshed_at stay unchanged so the next sync retries.
export function metadataFromLookup(lookup, keptDescription, providerDesc) {
  if (lookup.kind === 'rateLimited') return null
  if (lookup.kind === 'failed') {
    return { description: keptDescription, provider_description: providerDesc, metadata_refreshed_at: new Date().toISOString() }
  }
  const meta = lookup.meta
  return {
    // Search names are all caps and truncated, so prefer SimpleFIN's name over them
    description: meta?.name || providerDesc || meta?.searchName || null,
    security_type: meta?.type || null,
    provider_description: providerDesc,
    metadata_refreshed_at: new Date().toISOString(),
  }
}

// Metadata fields for a holding, and whether a Finnhub lookup is due. A lookup is due when the
// holding is new, its ticker or SimpleFIN name changed, or the cache is older than
// metadataTtlMs(ticker). Otherwise keeps the cached values so a stale broker description
// (e.g. a reassigned ticker) cannot overwrite them.
function planHoldingMetadata(existing, ticker, providerDescription) {
  const providerDesc = providerDescription || null
  const sameTicker = existing?.ticker === ticker
  const stale =
    !existing ||
    !sameTicker ||
    existing.provider_description !== providerDesc ||
    !existing.metadata_refreshed_at ||
    Date.now() - new Date(existing.metadata_refreshed_at).getTime() > metadataTtlMs(ticker)

  if (!stale) {
    return { fields: { description: existing.description, provider_description: providerDesc }, lookup: false }
  }

  const keptDescription = sameTicker && existing.description ? existing.description : providerDesc
  if (ticker && ticker !== 'CASH' && TICKER_REGEX.test(ticker)) {
    return { fields: { description: keptDescription }, lookup: true }
  }
  // Not a Finnhub symbol (e.g. a mutual fund), so there is nothing to look up
  return { fields: metadataFromLookup({ kind: 'ok', meta: null }, keptDescription, providerDesc), lookup: false }
}

// ---------------------------------------------------------------------------
// Database writes
// ---------------------------------------------------------------------------

function logFailure(step, error, rowId) {
  console.error('[simplefin] failed:', step, error?.code || 'no code', ...(rowId ? [rowId] : []))
}

// Upserts rows into a batchfolio table in chunks and returns { failed, code }: how many rows
// were not saved, and the first error code. When the database rejects a chunk because of its
// data (SQLSTATE class 22 or 23), the chunk is retried row by row so one bad row cannot hold
// back the rest. Every row in one call must have the same keys: supabase-js sends the union
// of keys and writes null for any key a row leaves out.
export async function saveRows(supabase, table, rows, onConflict, checkDeadline = () => {}) {
  let failed = 0
  let code = null
  const upsert = async (part) => {
    const { error } = await supabase.schema('batchfolio').from(table).upsert(part, { onConflict })
    if (error) code ??= error.code || 'no code'
    return error
  }
  for (let i = 0; i < rows.length; i += UPSERT_CHUNK_SIZE) {
    const chunk = rows.slice(i, i + UPSERT_CHUNK_SIZE)
    const error = await upsert(chunk)
    if (!error) continue
    if (chunk.length === 1 || !/^2[23]/.test(error.code ?? '')) {
      failed += chunk.length
      continue
    }
    for (const row of chunk) {
      checkDeadline()
      if (await upsert([row])) failed++
    }
  }
  return { failed, code }
}

// ---------------------------------------------------------------------------
// Reading the feed
// ---------------------------------------------------------------------------

function detectAccountType(name, orgName) {
  const lower = (name || '').toLowerCase()
  const org = (orgName || '').toLowerCase()

  if (/401k|401\(k\)|ira|roth|retirement|pension|403b|457|hsa|health savings|sep|simple ira|annuity|profit sharing/.test(lower)) return 'retirement'

  if (/checking|savings|chequing|money market|mmda|share draft|deposit/.test(lower)) return 'bank'

  if (/horicon|community bank|credit union|chase bank|bank of america|wells fargo|citibank|us bank|pnc|td bank|capital one/.test(org)) {
    if (!/brokerage|investment|trading|ira|401/.test(lower)) return 'bank'
  }

  return 'brokerage'
}

// Whether to sync a feed account as a credit card. A card's name always decides. Otherwise an
// account that already became a card stays one, and a negative balance means a card, unless the
// account is stored as bank or retirement or has stored holdings: those are only overdrawn.
function isCreditCard(sfAcc, nameIsCard, stored, storedPositions, liability) {
  if (nameIsCard) return true
  if (!stored && liability) return true
  if (stored && (stored.type === 'bank' || stored.type === 'retirement' || storedPositions.length > 0)) return false
  return parseFloat(sfAcc.balance) < 0
}

// Returns why an account SimpleFIN returned should keep its stored data this sync, or null to
// sync it. A connection that needs re-auth (RBC does every so often) can come back with an
// error, an empty balance or an old balance date. Writing that would zero the balance, delete
// its holdings as sold or rewrite its cash, so the stored data is kept until it works again.
// stored is the account's current row, or null when it is new or a credit card.
function accountSkipReason(sfAcc, errors, stored) {
  const hasError = errors.some((e) =>
    (e.account_id && e.account_id === sfAcc.id) ||
    (e.conn_id && sfAcc.conn_id && e.conn_id === sfAcc.conn_id))
  if (hasError) return 'connection error'
  if (!stored) return null
  const balance = parseFloat(sfAcc.balance ?? '')
  const storedBalance = Number(stored.balance)
  if (storedBalance !== 0 && !Number.isFinite(balance)) return 'empty balance'
  if (storedBalance > 0 && balance === 0) return 'empty balance'
  const newDate = sfAcc['balance-date'] ? sfAcc['balance-date'] * 1000 : null
  if (newDate && stored.last_balance_date && newDate < new Date(stored.last_balance_date).getTime()) {
    return 'older balance date'
  }
  return null
}

// Transaction rows for one account, skipping rows with no id or a zero or unparseable amount.
// Keyed by simplefin_id so a repeated id cannot fail the batch; the last copy wins.
function transactionRows(sfTransactions, base) {
  const rows = new Map()
  for (const tx of sfTransactions) {
    if (!tx.id) continue
    const amount = parseFloat(tx.amount)
    if (amount === 0 || isNaN(amount)) continue

    rows.set(tx.id, {
      ...base,
      simplefin_id: tx.id,
      posted_at: tx.posted ? new Date(tx.posted * 1000).toISOString() : null,
      transacted_at: tx.transacted_at ? new Date(tx.transacted_at * 1000).toISOString() : null,
      amount,
      description: tx.description || null,
      payee: tx.payee || null,
      memo: tx.memo || null,
      pending: tx.pending || false,
      tx_type: amount > 0 ? 'credit' : 'debit',
    })
  }
  return [...rows.values()]
}

// ---------------------------------------------------------------------------
// The sync
// ---------------------------------------------------------------------------

class SyncBudgetExceeded extends Error {}

// Fetches 90 days of accounts and transactions. Errors thrown here are safe to show or log:
// a fetch or parse error is never passed on, because its message can include the URL or data.
async function fetchFeed(accessUrl, deadline) {
  const url = new URL(accessUrl)
  const credentials = btoa(`${url.username}:${url.password}`)
  const startDate = Math.floor((Date.now() - LOOKBACK_DAYS * DAY_MS) / 1000)
  let status
  try {
    const res = await fetch(`${url.protocol}//${url.host}${url.pathname}/accounts?version=2&start-date=${startDate}`, {
      headers: { Authorization: `Basic ${credentials}` },
      ...(Number.isFinite(deadline) ? { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) } : {}),
    })
    if (res.ok) return await res.json()
    status = res.status
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new SyncBudgetExceeded()
    throw new Error('SimpleFIN request failed')
  }
  throw new Error(`SimpleFIN returned ${status}`)
}

// Syncs one user's SimpleFIN data and returns { status, message, accountsDone, accountsTotal,
// counts }. Never throws. Status is one of:
//   none     the user has no SimpleFIN connection
//   fresh    synced within SYNC_FRESH_MS, so nothing was done
//   invalid  the stored URL is not a SimpleFIN host, so nothing was sent
//   failed   the connection could not be read or SimpleFIN did not answer (see message)
//   budget   Date.now() passed deadline: checked before the request, on the request itself,
//            between accounts and between single-row retries
//   ok       every account was tried; counts says what failed or was kept
//
// supabase must be a service role client. onMetadataDue is called for a holding whose name and
// type are due for a Finnhub refresh, with { accountId, simplefinId, ticker, providerDesc,
// keptDescription }. It returns the fields to store, or null to keep the stored ones.
export async function syncSimplefin({ supabase, userId, deadline = Infinity, onMetadataDue }) {
  const db = supabase.schema('batchfolio')
  const counts = {
    accountsSynced: 0,
    holdingsSynced: 0,
    transactionsSynced: 0,
    failedHoldings: 0,
    failedTransactions: 0,
    failedAccounts: 0,
    // Accounts that kept stored data because their connection or holdings list needs attention
    skippedAccounts: 0,
    // Failures that fit none of the counts above
    failedSteps: 0,
  }
  const progress = { accountsDone: 0, accountsTotal: 0 }
  const result = (status, message = null) => ({ status, message, ...progress, counts })
  const checkDeadline = () => {
    if (Date.now() >= deadline) throw new SyncBudgetExceeded()
  }

  async function syncTransactions(sfAcc, base) {
    const rows = transactionRows(sfAcc.transactions ?? [], base)
    const { failed, code } = await saveRows(supabase, 'transactions', rows, 'simplefin_id', checkDeadline)
    counts.transactionsSynced += rows.length - failed
    counts.failedTransactions += failed
    if (failed > 0) logFailure('save transactions', { code }, base.account_id)
    return failed === 0
  }

  // Saves a card as a liability, with its transactions on a hidden shadow account
  async function syncCreditCard(sfAcc, nameIsCard, stored, liability) {
    const fail = (step, error) => {
      counts.failedAccounts++
      logFailure(step, error, liability?.id)
    }

    const balance = parseFloat(sfAcc.balance)
    // An unreadable balance must not clear a stored debt
    if (liability && !Number.isFinite(balance)) {
      counts.skippedAccounts++
      console.log('[simplefin] kept card needing attention:', liability.id, 'empty balance')
      return
    }
    // Banks disagree on the sign of what is owed on a card, so a named card uses the size of
    // the balance. An account that is a card only because it was negative owes nothing when positive.
    const owed = nameIsCard ? Math.abs(balance || 0) : Math.max(0, -balance || 0)

    let liabilityId = liability?.id
    if (liability) {
      const { error } = await db.from('liabilities')
        .update({ balance: owed, is_synced: true })
        .eq('id', liability.id)
      if (error) return fail('update liability', error)
    } else {
      const { data, error } = await db.from('liabilities')
        .insert({
          user_id: userId,
          name: sfAcc.name,
          type: 'credit card',
          balance: owed,
          interest_rate: null,
          simplefin_id: sfAcc.id,
          is_synced: true,
        })
        .select('id')
        .single()
      if (error) return fail('insert liability', error)
      liabilityId = data.id
    }

    const { data: shadow, error: shadowErr } = await db.from('accounts')
      .upsert(
        {
          user_id: userId,
          name: sfAcc.name + ' (Transactions)',
          provider: sfAcc.org?.name || 'SimpleFIN',
          provider_url: sfAcc.org?.url || null,
          type: 'bank',
          simplefin_id: sfAcc.id + '-txn',
          is_synced: true,
          is_hidden: true,
          balance: 0,
        },
        { onConflict: 'user_id,simplefin_id' },
      )
      .select('id')
      .single()
    if (shadowErr) return fail('save card transactions account', shadowErr)

    const saved = await syncTransactions(sfAcc, { account_id: shadow.id, liability_id: liabilityId, user_id: userId })

    // The card replaces an account stored under the same SimpleFIN id. Delete that account only
    // now that its replacement is saved. Its holdings go with it (cascade).
    if (stored && saved) {
      const { error } = await db.from('accounts').delete().eq('id', stored.id)
      if (error) fail('delete account replaced by card', error)
    }
  }

  // Saves an account's holdings and cash row, and removes sold holdings.
  // storedHoldings is every holding row of the account, storedPositions the SimpleFIN ones
  // that are not cash.
  async function syncHoldings(sfAcc, accountId, storedHoldings, storedPositions) {
    const cashId = `${sfAcc.id}-cash`
    const updatedAt = new Date().toISOString()
    const sfHoldings = sfAcc.holdings ?? []

    const saveCash = async (fields) => {
      const { error } = await db.from('holdings').upsert(
        {
          account_id: accountId,
          ticker: 'CASH',
          shares: 1,
          simplefin_id: cashId,
          is_synced: true,
          updated_at: updatedAt,
          ...fields,
        },
        { onConflict: 'account_id,simplefin_id' },
      )
      if (error) {
        counts.failedHoldings++
        logFailure('save cash', error, accountId)
        return false
      }
      counts.holdingsSynced++
      return true
    }

    if (sfHoldings.length === 0) {
      // A missing list looks the same as a sold-out account. Never guess: keep the holdings and
      // cash, since adding the whole balance as cash would count them twice. A real sell-out is
      // cleared by hand with supabase/manual/2026-12-27_clear_sold_out_account.sql.
      if (storedPositions.length > 0) {
        counts.skippedAccounts++
        console.log('[simplefin] kept holdings of account needing attention:', accountId, 'no holdings list')
        return
      }
      if (sfAcc.balance == null) return
      const balance = parseFloat(sfAcc.balance)
      if (!Number.isFinite(balance)) {
        counts.failedHoldings++
        logFailure('read cash balance', null, accountId)
        return
      }
      // Use 0.01 minimum in case the database requires avg_cost_basis > 0
      await saveCash({ avg_cost_basis: Math.max(balance, CASH_MINIMUM_BALANCE), last_synced_price: null })
      return
    }

    const storedById = new Map(storedHoldings.map((h) => [h.simplefin_id, h]))
    const keptIds = new Set()
    const rows = []
    let holdingsTotal = 0
    let failed = 0

    // Keyed by id so a repeated holding is saved and valued once; the last copy wins
    const withId = new Map(sfHoldings.filter((h) => h.id).map((h) => [h.id, h]))
    // Without an id a holding cannot be matched next time and would be added again every sync
    failed += sfHoldings.filter((h) => !h.id).length

    for (const h of withId.values()) {
      const shares = parseFloat(h.shares)
      const marketValue = parseFloat(h.market_value)
      if (!isNaN(marketValue)) holdingsTotal += marketValue

      // Listed at zero shares and zero value: sold, so its stored row is removed below
      if (shares === 0 && marketValue === 0) continue
      keptIds.add(h.id)
      // No usable share count: never saved, and a stored row stays as it is
      if (!(shares > 0)) continue

      const costBasisTotal = parseFloat(h.cost_basis) > 0 ? parseFloat(h.cost_basis) : null
      const purchasePrice = parseFloat(h.purchase_price) > 0 ? parseFloat(h.purchase_price) : null

      const existing = storedById.get(h.id)
      const metadata = planHoldingMetadata(existing, h.symbol, h.description)
      const looked = metadata.lookup
        ? await onMetadataDue({
          accountId,
          simplefinId: h.id,
          ticker: h.symbol,
          providerDesc: h.description || null,
          keptDescription: metadata.fields.description,
        })
        : null

      rows.push({
        account_id: accountId,
        ticker: h.symbol,
        shares,
        avg_cost_basis: costBasisTotal ? costBasisTotal / shares : purchasePrice ?? 0,
        simplefin_id: h.id,
        is_synced: true,
        // Market value per share, or null when SimpleFIN gave no market value
        last_synced_price: isNaN(marketValue) ? null : marketValue / shares,
        // Every row carries all four metadata columns, stored values unless the plan or the
        // lookup changed them, so the batch never nulls a column one row leaves out
        description: existing?.description ?? null,
        security_type: existing?.security_type ?? null,
        provider_description: existing?.provider_description ?? null,
        metadata_refreshed_at: existing?.metadata_refreshed_at ?? null,
        ...metadata.fields,
        ...looked,
        cost_basis_total: costBasisTotal,
        currency: h.currency || 'USD',
        purchase_price: purchasePrice,
        updated_at: updatedAt,
      })
    }

    const saved = await saveRows(supabase, 'holdings', rows, 'account_id,simplefin_id', checkDeadline)
    counts.holdingsSynced += rows.length - saved.failed
    failed += saved.failed
    if (failed > 0) {
      // Without every holding saved, neither the cash nor what was sold can be trusted
      counts.failedHoldings += failed
      logFailure('save holdings', { code: saved.code }, accountId)
      return
    }

    // Cash is the gap between the account balance and the holdings' market values. It is NaN
    // when the balance is unreadable, and the cash row is then left alone.
    const cashGap = parseFloat(sfAcc.balance) - holdingsTotal
    if (cashGap > 1) {
      const cashSaved = await saveCash({ avg_cost_basis: cashGap, last_synced_price: cashGap, description: 'Uninvested Cash' })
      // The cash replaces what was sold, so keep the sold holdings until it is saved
      if (!cashSaved) return
    }

    // Holdings SimpleFIN no longer returns were sold. The cash row goes too when there is no gap.
    const goneIds = storedPositions.filter((h) => h.is_synced && !keptIds.has(h.simplefin_id)).map((h) => h.id)
    const cashRow = storedById.get(cashId)
    if (cashGap <= 1 && cashRow) goneIds.push(cashRow.id)
    if (goneIds.length > 0) {
      const { error } = await db.from('holdings').delete().in('id', goneIds)
      if (error) {
        counts.failedHoldings += goneIds.length
        logFailure('delete sold holdings', error, accountId)
      }
    }
  }

  async function syncAccount(sfAcc, sfErrors) {
    const [accountRes, liabilityRes] = await Promise.all([
      db.from('accounts')
        .select('id, type, balance, last_balance_date')
        .eq('user_id', userId)
        .eq('simplefin_id', sfAcc.id)
        .maybeSingle(),
      db.from('liabilities')
        .select('id')
        .eq('user_id', userId)
        .eq('simplefin_id', sfAcc.id)
        .maybeSingle(),
    ])
    const stored = accountRes.data
    const liability = liabilityRes.data
    const readError = accountRes.error || liabilityRes.error
    if (readError) {
      counts.failedAccounts++
      logFailure('read account', readError, stored?.id)
      return
    }

    let storedHoldings = []
    if (stored) {
      const { data, error } = await db.from('holdings')
        .select('id, simplefin_id, is_synced, ticker, description, security_type, provider_description, metadata_refreshed_at')
        .eq('account_id', stored.id)
      if (error) {
        counts.failedAccounts++
        logFailure('read holdings', error, stored.id)
        return
      }
      storedHoldings = data
    }
    const storedPositions = storedHoldings.filter((h) => h.simplefin_id && !h.simplefin_id.endsWith('-cash'))

    const nameIsCard = /credit|card|freedom|sapphire|venture|cash back|quicksilver|slate|ink|reserve/.test((sfAcc.name || '').toLowerCase())
    const isCard = isCreditCard(sfAcc, nameIsCard, stored, storedPositions, liability)

    const skipReason = accountSkipReason(sfAcc, sfErrors, isCard ? null : stored)
    if (skipReason) {
      counts.skippedAccounts++
      console.log('[simplefin] kept account needing attention:', stored?.id ?? liability?.id ?? 'new account', skipReason)
      return
    }

    if (isCard) return syncCreditCard(sfAcc, nameIsCard, stored, liability)

    const newType = detectAccountType(sfAcc.name, sfAcc.org?.name)
    const fields = {
      is_synced: true,
      balance: parseFloat(sfAcc.balance) || 0,
      available_balance: parseFloat(sfAcc['available-balance']) || 0,
      currency: sfAcc.currency || 'USD',
      last_balance_date: sfAcc['balance-date'] ? new Date(sfAcc['balance-date'] * 1000).toISOString() : null,
    }

    let accountId = stored?.id
    if (stored) {
      // Never writes name, so a name the user edited is kept
      const { error } = await db.from('accounts')
        .update({
          ...fields,
          ...(sfAcc.org?.name ? { provider: sfAcc.org.name } : {}),
          // Update type if it was auto-detected as brokerage but new detection says otherwise
          ...(stored.type === 'brokerage' && newType !== 'brokerage' ? { type: newType } : {}),
        })
        .eq('id', stored.id)
      if (error) {
        counts.failedAccounts++
        logFailure('update account', error, stored.id)
        return
      }
    } else {
      const { data, error } = await db.from('accounts')
        .insert({
          ...fields,
          user_id: userId,
          name: sfAcc.name,
          provider: sfAcc.org?.name ?? 'SimpleFIN',
          provider_url: sfAcc.org?.url || null,
          type: newType,
          simplefin_id: sfAcc.id,
        })
        .select('id')
        .single()
      if (error) {
        counts.failedAccounts++
        logFailure('insert account', error)
        return
      }
      accountId = data.id
    }
    counts.accountsSynced++

    await syncHoldings(sfAcc, accountId, storedHoldings, storedPositions)
    await syncTransactions(sfAcc, { account_id: accountId, user_id: userId })
  }

  try {
    const { data: conn, error: connErr } = await db.from('simplefin_connections')
      .select('access_url, last_synced_at')
      .eq('user_id', userId)
      .maybeSingle()
    if (connErr) {
      logFailure('read connection', connErr)
      return result('failed', 'Could not read the SimpleFIN connection')
    }
    if (!conn?.access_url) return result('none')
    if (conn.last_synced_at && Date.now() - new Date(conn.last_synced_at).getTime() < SYNC_FRESH_MS) {
      return result('fresh')
    }
    // Refuse to send credentials anywhere but a SimpleFIN host
    if (!isSimplefinUrl(conn.access_url)) {
      console.error('[simplefin] stored URL failed the host check')
      return result('invalid')
    }

    checkDeadline()
    const feed = await fetchFeed(conn.access_url, deadline)
    const sfErrors = feed.errlist ?? feed.errors ?? []
    const sfAccounts = feed.accounts ?? []
    progress.accountsTotal = sfAccounts.length

    for (const sfAcc of sfAccounts) {
      checkDeadline()
      try {
        await syncAccount(sfAcc, sfErrors)
      } catch (err) {
        if (err instanceof SyncBudgetExceeded) throw err
        // One account's bad data never stops the others
        counts.failedAccounts++
        logFailure('sync account', { code: err?.name })
      }
      progress.accountsDone++
    }

    const connectionErrors = sfErrors
      .filter((e) => e.code && (e.msg || e.message))
      .map((e) => ({
        code: e.code,
        message: e.msg || e.message,
        conn_id: e.conn_id || null,
        detected_at: new Date().toISOString(),
      }))
    const { error: updateErr } = await db.from('simplefin_connections')
      .update({
        last_synced_at: new Date().toISOString(),
        connection_errors: connectionErrors.length > 0 ? connectionErrors : null,
      })
      .eq('user_id', userId)
    if (updateErr) {
      counts.failedSteps++
      logFailure('update connection', updateErr)
    }
    return result('ok')
  } catch (err) {
    if (err instanceof SyncBudgetExceeded) {
      console.error('[simplefin] out of time:', `${progress.accountsDone} of ${progress.accountsTotal} accounts synced`)
      return result('budget')
    }
    // Only fetchFeed's own messages reach the caller; anything else could carry data
    const message = /^SimpleFIN (returned \d+|request failed)$/.test(err?.message) ? err.message : 'SimpleFIN sync failed'
    console.error('[simplefin]', message)
    return result('failed', message)
  }
}
