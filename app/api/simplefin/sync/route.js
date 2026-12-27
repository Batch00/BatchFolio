import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { createClient as createServiceClient } from '@supabase/supabase-js'
import { DEMO_USER_ID } from '@/lib/constants'
import { resolveHoldingMetadata } from '@/lib/security-metadata'
import { isSimplefinUrl, simplefinAccountSkipReason } from '@/lib/simplefin'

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

const SIMPLEFIN_LOOKBACK_DAYS = 90
const CASH_MINIMUM_BALANCE = 0.01
const SYNC_RATE_LIMIT_MS = 60 * 60 * 1000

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

function isCreditCardAccount(name, balance) {
  const lower = (name || '').toLowerCase()
  return (
    /credit|card|freedom|sapphire|venture|cash back|quicksilver|slate|ink|reserve/.test(lower) ||
    parseFloat(balance) < 0
  )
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

    // Get access URL from DB
    const { data: conn, error: connErr } = await supabase
      .from('simplefin_connections')
      .select('access_url, last_synced_at')
      .eq('user_id', user.id)
      .single()

    if (connErr || !conn) {
      return Response.json({ error: 'No SimpleFIN connection' }, { status: 400 })
    }

    if (conn.last_synced_at) {
      const lastSync = new Date(conn.last_synced_at)
      const oneHourAgo = new Date(Date.now() - SYNC_RATE_LIMIT_MS)
      if (lastSync > oneHourAgo) {
        return Response.json({
          alreadySynced: true,
          message: 'Already synced recently. SimpleFIN updates once per day.'
        })
      }
    }

    // Refuse to send credentials anywhere but a SimpleFIN host
    if (!isSimplefinUrl(conn.access_url)) {
      return Response.json({ error: 'Invalid SimpleFIN connection' }, { status: 400 })
    }

    // Parse access URL for credentials
    const url = new URL(conn.access_url)
    const username = url.username
    const password = url.password
    const baseUrl = `${url.protocol}//${url.host}${url.pathname}`
    const credentials = Buffer.from(`${username}:${password}`).toString('base64')

    // Fetch accounts + transactions from SimpleFIN (90 days back)
    const startDate = Math.floor((Date.now() - SIMPLEFIN_LOOKBACK_DAYS * 24 * 60 * 60 * 1000) / 1000)
    const sfRes = await fetch(`${baseUrl}/accounts?version=2&start-date=${startDate}`, {
      headers: { Authorization: `Basic ${credentials}` },
    })
    if (!sfRes.ok) {
      throw new Error(`SimpleFIN returned ${sfRes.status}`)
    }
    const sfData = await sfRes.json()
    const sfAccounts = sfData.accounts ?? []


    // Parse connection errors from SimpleFIN response
    const sfErrors = sfData.errlist ?? sfData.errors ?? []
    const connectionErrors = sfErrors
      .filter((e) => e.code && (e.msg || e.message))
      .map((e) => ({
        code: e.code,
        message: e.msg || e.message,
        conn_id: e.conn_id || null,
        detected_at: new Date().toISOString(),
      }))

    let accountsSynced = 0
    let holdingsSynced = 0
    let transactionsSynced = 0
    let failedHoldings = 0
    let failedTransactions = 0
    let failedAccounts = 0
    let skippedAccounts = 0

    for (const sfAcc of sfAccounts) {
     try {
      // Auto-detect credit cards: route them to liabilities + sync transactions via shadow account
      // Requires: ALTER TABLE batchfolio.liabilities ADD COLUMN IF NOT EXISTS simplefin_id text UNIQUE;
      //           ALTER TABLE batchfolio.liabilities ADD COLUMN IF NOT EXISTS is_synced boolean DEFAULT false;
      if (isCreditCardAccount(sfAcc.name, sfAcc.balance)) {
        if (simplefinAccountSkipReason(sfAcc, sfErrors, null)) {
          skippedAccounts++
          console.log('Skipped account needing attention:', sfAcc.id, 'connection error')
          continue
        }
        const balanceAbs = Math.abs(parseFloat(sfAcc.balance) || 0)
        try {
          // 1. Upsert liability
          let liabilityId = null
          const { data: existingLiab } = await supabase
            .from('liabilities')
            .select('id')
            .eq('user_id', user.id)
            .eq('simplefin_id', sfAcc.id)
            .maybeSingle()

          if (existingLiab) {
            await supabase
              .from('liabilities')
              .update({ balance: balanceAbs, is_synced: true })
              .eq('id', existingLiab.id)
            liabilityId = existingLiab.id
          } else {
            const { data: newLiab } = await supabase.from('liabilities').insert({
              user_id: user.id,
              name: sfAcc.name,
              type: 'credit card',
              balance: balanceAbs,
              interest_rate: null,
              simplefin_id: sfAcc.id,
              is_synced: true,
            }).select('id').single()
            liabilityId = newLiab?.id ?? null
          }

          // 2. Delete any old non-shadow account for this SimpleFIN ID
          const { data: existingCCAccount } = await supabase
            .from('accounts')
            .select('id')
            .eq('user_id', user.id)
            .eq('simplefin_id', sfAcc.id)
            .maybeSingle()

          if (existingCCAccount) {
            await supabase.from('holdings').delete().eq('account_id', existingCCAccount.id)
            await supabase.from('accounts').delete().eq('id', existingCCAccount.id)
          }

          // 3. Upsert hidden shadow account to hold transactions
          if (liabilityId) {
            const { data: shadowAcc } = await supabase
              .from('accounts')
              .upsert(
                {
                  user_id: user.id,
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
              .maybeSingle()

            // 4. Sync credit card transactions
            if (shadowAcc?.id) {
              const sfTransactions = sfAcc.transactions ?? []
              for (const tx of sfTransactions) {
                if (!tx.id) continue
                const amount = parseFloat(tx.amount)
                if (amount === 0 || isNaN(amount)) continue

                const { error: txErr } = await supabase
                  .from('transactions')
                  .upsert(
                    {
                      account_id: shadowAcc.id,
                      liability_id: liabilityId,
                      user_id: user.id,
                      simplefin_id: tx.id,
                      posted_at: tx.posted ? new Date(tx.posted * 1000).toISOString() : null,
                      transacted_at: tx.transacted_at ? new Date(tx.transacted_at * 1000).toISOString() : null,
                      amount,
                      description: tx.description || null,
                      payee: tx.payee || null,
                      memo: tx.memo || null,
                      pending: tx.pending || false,
                      tx_type: amount > 0 ? 'credit' : 'debit',
                    },
                    { onConflict: 'simplefin_id' },
                  )

                if (txErr) {
                  failedTransactions++
                } else {
                  transactionsSynced++
                }
              }
            }
          }
        } catch {
          // simplefin_id column may not exist yet - skip gracefully
        }
        continue
      }

      // Preserve user-edited names: insert with SimpleFIN name only on first sync,
      // update provider/type/is_synced on subsequent syncs without touching name.
      const { data: existingAcc } = await supabase
        .from('accounts')
        .select('id, type, balance, last_balance_date')
        .eq('user_id', user.id)
        .eq('simplefin_id', sfAcc.id)
        .maybeSingle()

      // Keep an account's stored balance, holdings and cash while its connection needs re-auth
      const skipReason = simplefinAccountSkipReason(sfAcc, sfErrors, existingAcc ?? null)
      if (skipReason) {
        skippedAccounts++
        console.log('Skipped account needing attention:', sfAcc.id, skipReason)
        continue
      }

      const balanceNum = parseFloat(sfAcc.balance) || 0
      const availableBalanceNum = parseFloat(sfAcc['available-balance']) || 0
      const currency = sfAcc.currency || 'USD'
      const lastBalanceDate = sfAcc['balance-date']
        ? new Date(sfAcc['balance-date'] * 1000).toISOString()
        : null
      const newType = detectAccountType(sfAcc.name, sfAcc.org?.name)

      let accountId
      if (existingAcc) {
        await supabase
          .from('accounts')
          .update({
            provider: sfAcc.org?.name ?? 'SimpleFIN',
            is_synced: true,
            balance: balanceNum,
            available_balance: availableBalanceNum,
            currency,
            last_balance_date: lastBalanceDate,
            // Update type if it was auto-detected as brokerage but new detection says otherwise
            ...(existingAcc.type === 'brokerage' && newType !== 'brokerage' ? { type: newType } : {}),
          })
          .eq('id', existingAcc.id)
        accountId = existingAcc.id
      } else {
        const { data: newAcc, error: insertErr } = await supabase
          .from('accounts')
          .insert({
            user_id: user.id,
            name: sfAcc.name,
            provider: sfAcc.org?.name ?? 'SimpleFIN',
            provider_url: sfAcc.org?.url || null,
            type: newType,
            simplefin_id: sfAcc.id,
            is_synced: true,
            balance: balanceNum,
            available_balance: availableBalanceNum,
            currency,
            last_balance_date: lastBalanceDate,
          })
          .select('id')
          .single()
        if (insertErr) {
          console.error('Account insert error:', insertErr.message)
          continue
        }
        accountId = newAcc.id
      }

      accountsSynced++
      const sfHoldings = sfAcc.holdings ?? []

      if (sfHoldings.length > 0) {
        const { data: cachedHoldings } = await supabase
          .from('holdings')
          .select('simplefin_id, ticker, description, provider_description, metadata_refreshed_at')
          .eq('account_id', accountId)
        const cachedById = new Map((cachedHoldings || []).map((c) => [c.simplefin_id, c]))

        // Deduplicate by holding.id in case SimpleFIN returns duplicates
        const seenHoldingIds = new Set()
        for (const h of sfHoldings) {
          if (seenHoldingIds.has(h.id)) continue
          seenHoldingIds.add(h.id)

          const mv = parseFloat(h.market_value)
          const sh = parseFloat(h.shares)
          let sharesNum = !isNaN(sh) ? sh : 0
          if (sharesNum <= 0) continue
          const costBasisTotal = parseFloat(h.cost_basis) > 0 ? parseFloat(h.cost_basis) : null
          const purchasePrice = parseFloat(h.purchase_price) > 0 ? parseFloat(h.purchase_price) : null

          // Updated avg_cost_basis calculation
          let avgCost
          if (costBasisTotal > 0 && sharesNum > 0) {
            avgCost = costBasisTotal / sharesNum
          } else if (purchasePrice > 0) {
            avgCost = purchasePrice
          } else {
            avgCost = 0
          }

          // Compute last_synced_price: market value per share from SimpleFIN
          const lastSyncedPrice = (!isNaN(mv) && !isNaN(sh) && sh > 0)
            ? mv / sh
            : (!isNaN(mv) && mv > 0 ? mv : null)

          if (sharesNum <= 0 && !isNaN(mv) && mv > 0) {
            sharesNum = 1
          }

          const metadata = await resolveHoldingMetadata(cachedById.get(h.id), h.symbol, h.description)

          const { error: holdErr } = await supabase
            .from('holdings')
            .upsert(
              {
                account_id: accountId,
                ticker: h.symbol,
                shares: sharesNum,
                avg_cost_basis: avgCost,
                simplefin_id: h.id,
                is_synced: true,
                last_synced_price: lastSyncedPrice,
                ...metadata,
                cost_basis_total: costBasisTotal,
                currency: h.currency || 'USD',
                purchase_price: purchasePrice,
                updated_at: new Date().toISOString(),
              },
              { onConflict: 'account_id,simplefin_id' },
            )

          if (holdErr) {
            console.error('Holding upsert error:', holdErr.message)
            failedHoldings++
          } else {
            holdingsSynced++
          }
        }

        // Calculate cash gap between account balance and holdings market values
        const holdingsTotal = sfHoldings.reduce((sum, h) => {
          const mv = parseFloat(h.market_value ?? '0')
          return sum + (isNaN(mv) ? 0 : mv)
        }, 0)
        const cashGap = balanceNum - holdingsTotal

        if (cashGap > 1) {
          const { error: gapErr } = await supabase.from('holdings').upsert(
            {
              account_id: accountId,
              ticker: 'CASH',
              shares: 1,
              avg_cost_basis: cashGap,
              last_synced_price: cashGap,
              simplefin_id: `${sfAcc.id}-cash`,
              is_synced: true,
              description: 'Uninvested Cash',
              updated_at: new Date().toISOString(),
            },
            { onConflict: 'account_id,simplefin_id' },
          )
          if (gapErr) {
            console.error('Cash gap upsert error:', gapErr.message)
            failedHoldings++
          } else {
            holdingsSynced++
          }
        } else {
          await supabase.from('holdings')
            .delete()
            .eq('account_id', accountId)
            .eq('simplefin_id', `${sfAcc.id}-cash`)
        }

        // Delete synced holdings no longer returned by SimpleFIN (sold positions)
        const returnedHoldingIds = new Set(sfHoldings.map((h) => h.id))
        const { data: existingHoldings } = await supabase
          .from('holdings')
          .select('id, simplefin_id, ticker')
          .eq('account_id', accountId)
          .eq('is_synced', true)
          .not('simplefin_id', 'like', '%-cash')
        const toDelete = (existingHoldings || []).filter(
          (h) => h.simplefin_id && !returnedHoldingIds.has(h.simplefin_id)
        )
        for (const h of toDelete) {
          await supabase.from('holdings').delete().eq('id', h.id)
          console.log('Removed stale holding:', h.ticker, h.simplefin_id)
        }
      } else if (sfAcc.balance != null) {
        // Cash account — store as CASH holding
        // Use 0.01 minimum to satisfy the avg_cost_basis > 0 check constraint
        const cashBalance = Math.max(parseFloat(sfAcc.balance ?? 0), CASH_MINIMUM_BALANCE)
        const { error: cashErr } = await supabase
          .from('holdings')
          .upsert(
            {
              account_id: accountId,
              ticker: 'CASH',
              shares: 1,
              avg_cost_basis: cashBalance,
              simplefin_id: `${sfAcc.id}-cash`,
              is_synced: true,
              last_synced_price: null,
              updated_at: new Date().toISOString(),
            },
            { onConflict: 'account_id,simplefin_id' },
          )

        if (cashErr) {
          console.error('Cash holding upsert error:', cashErr.message)
          failedHoldings++
        } else {
          holdingsSynced++
        }
      }

      // Sync transactions
      const sfTransactions = sfAcc.transactions ?? []
      for (const tx of sfTransactions) {
        if (!tx.id) continue
        const amount = parseFloat(tx.amount)
        if (amount === 0 || isNaN(amount)) continue

        const { error: txErr } = await supabase
          .from('transactions')
          .upsert(
            {
              account_id: accountId,
              user_id: user.id,
              simplefin_id: tx.id,
              posted_at: tx.posted
                ? new Date(tx.posted * 1000).toISOString()
                : null,
              transacted_at: tx.transacted_at
                ? new Date(tx.transacted_at * 1000).toISOString()
                : null,
              amount,
              description: tx.description || null,
              payee: tx.payee || null,
              memo: tx.memo || null,
              pending: tx.pending || false,
              tx_type: amount > 0 ? 'credit' : 'debit',
            },
            { onConflict: 'simplefin_id' },
          )

        if (txErr) {
          console.error('Transaction upsert error:', txErr.message)
          failedTransactions++
        } else {
          transactionsSynced++
        }
      }
     } catch (err) {
      failedAccounts++
      console.error('Account sync failed:', sfAcc.name, err.message)
      continue
     }
    }

    // Write today's account balance snapshots
    // account_snapshots backfills automatically on each sync and nightly run
    const todayDate = new Date().toISOString().split('T')[0]
    const { data: snapshotAccounts } = await supabase
      .from('accounts')
      .select('id, balance')
      .eq('user_id', user.id)
      .eq('is_synced', true)
      .eq('is_excluded', false)
      .eq('is_hidden', false)

    for (const acc of (snapshotAccounts ?? [])) {
      if ((acc.balance ?? 0) <= 0) continue
      await supabase
        .from('account_snapshots')
        .upsert({
          user_id: user.id,
          account_id: acc.id,
          balance: acc.balance,
          date: todayDate,
        }, { onConflict: 'account_id,date' })
    }

    // Update last_synced_at and connection errors
    await supabase
      .from('simplefin_connections')
      .update({
        last_synced_at: new Date().toISOString(),
        connection_errors: connectionErrors.length > 0 ? connectionErrors : null,
      })
      .eq('user_id', user.id)

    return Response.json({ success: true, accountsSynced, holdingsSynced, transactionsSynced, failedHoldings, failedTransactions, failedAccounts, skippedAccounts })
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}
