'use client'

import { useState, useEffect, useCallback } from 'react'
import { createClient } from '@/lib/supabase'
import NetWorthWidget from '@/components/dashboard/NetWorthWidget'
import TrendChart from '@/components/dashboard/TrendChart'
import AllocationWidget from '@/components/dashboard/AllocationWidget'
import HoldingsWidget from '@/components/dashboard/HoldingsWidget'
import MoversWidget from '@/components/dashboard/MoversWidget'
import WatchlistWidget from '@/components/dashboard/WatchlistWidget'
import ErrorBoundary from '@/components/ErrorBoundary'

export default function OverviewTab({ onOpenDrawer, onDataLoaded }) {
  const supabase = createClient()
  const [snapshots, setSnapshots] = useState([])
  const [holdings, setHoldings] = useState([])
  const [prices, setPrices] = useState({})
  const [sparklines, setSparklines] = useState({})
  const [wlFundamentals, setWlFundamentals] = useState({})
  const [watchlist, setWatchlist] = useState([])
  const [liveLiabilities, setLiveLiabilities] = useState([])
  const [liveAccounts, setLiveAccounts] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [range, setRange] = useState('7d')

  const loadData = useCallback(async () => {
    setLoading(true)
    setError(null)

    const [snapshotsRes, holdingsRes, watchlistRes, liabRes, accountsRes] = await Promise.all([
      // Newest 500 first, reversed below so the chart reads oldest to newest
      supabase.from('net_worth_snapshots').select('*').order('date', { ascending: false }).limit(500),
      supabase.from('holdings').select('*').limit(500),
      supabase.from('watchlist').select('*').order('added_at', { ascending: false }).limit(500),
      supabase.from('liabilities').select('balance'),
      supabase.from('accounts').select('id, name, is_synced, balance, is_excluded, is_hidden'),
    ])

    // Without the accounts there is no telling which holdings are excluded
    const loadError = snapshotsRes.error ?? accountsRes.error
    if (loadError) {
      setError(loadError.message)
      setLoading(false)
      return
    }

    // Drop excluded and hidden accounts and their holdings here, so nothing below counts them
    const excludedAccountIds = new Set(
      (accountsRes.data ?? []).filter((a) => a.is_hidden || a.is_excluded).map((a) => a.id)
    )
    const allAccounts = (accountsRes.data ?? []).filter((a) => !excludedAccountIds.has(a.id))
    const allHoldings = (holdingsRes.data ?? []).filter((h) => !excludedAccountIds.has(h.account_id))

    // A synced account counts by its balance only, so its holdings are never manual assets,
    // even when the balance is zero or negative (same as the nightly snapshot)
    const syncedAccountIds = new Set(
      allAccounts.filter((a) => a.is_synced).map((a) => a.id)
    )

    const manualHoldings = allHoldings.filter((h) => !h.is_synced)
    const syncedHoldings = allHoldings.filter((h) => h.is_synced)

    // Step 1: build base price map from last_synced_price — never let Finnhub zero overwrite this
    const syncedPriceMap = {}
    syncedHoldings.forEach((h) => {
      if (h.last_synced_price > 0) syncedPriceMap[h.ticker] = { price: h.last_synced_price }
    })

    const wlItems = watchlistRes.data ?? []
    const wlTickers = wlItems.map((w) => w.ticker)

    // Step 2: only fetch Finnhub for manual holdings, synced holdings with no price, and watchlist
    // Do NOT fetch for synced mutual funds that already have last_synced_price
    const holdingTickers = [...new Set(allHoldings.map((h) => h.ticker))].filter(
      (t) => t !== 'CASH',
    )
    const tickersNeedingQuotes = [
      ...new Set([
        ...manualHoldings.map((h) => h.ticker),
        ...syncedHoldings
          .filter((h) => !h.last_synced_price || h.last_synced_price <= 0)
          .map((h) => h.ticker),
        ...wlTickers,
      ]),
    ].filter((t) => t !== 'CASH')

    const priceResults = await Promise.all(
      tickersNeedingQuotes.map((t) =>
        fetch(`/api/stock/quote?ticker=${t}`)
          .then((r) => r.json())
          .then((q) => ({ t, q }))
          .catch(() => ({ t, q: null })),
      ),
    )
    const liveQuoteMap = {}
    priceResults.forEach(({ t, q }) => {
      if (q) liveQuoteMap[t] = q
    })

    // Step 3: merge — live quote only overwrites syncedPriceMap if Finnhub returned a real price
    const priceMap = { ...syncedPriceMap }
    Object.entries(liveQuoteMap).forEach(([ticker, data]) => {
      if (data?.price > 0) priceMap[ticker] = data
    })

    const accountNameMap = {}
    ;(accountsRes.data ?? []).forEach((a) => { accountNameMap[a.id] = a.name })

    // Annotate CASH holdings with account name
    const annotatedHoldings = allHoldings.map((h) =>
      h.ticker === 'CASH' ? { ...h, _accountName: accountNameMap[h.account_id] ?? '' } : h
    )

    setSnapshots((snapshotsRes.data ?? []).reverse())
    setHoldings(annotatedHoldings)
    setPrices(priceMap)
    setWatchlist(wlItems)
    setLiveLiabilities(liabRes.data ?? [])
    setLiveAccounts(allAccounts)
    setLoading(false)

    // Update top bar net worth using live liabilities total
    const liveLiabTotal = (liabRes.data ?? []).reduce(
      (sum, l) => sum + (Number.isFinite(Number(l.balance)) ? Number(l.balance) : 0),
      0,
    )

    // Use account balance for synced accounts, holdings * price for manual (excluded accounts already dropped)
    const syncedAssetsLive = allAccounts
      .filter((a) => a.is_synced && a.balance > 0)
      .reduce((sum, a) => sum + (Number.isFinite(Number(a.balance)) ? Number(a.balance) : 0), 0)
    const manualAssetsLive = allHoldings
      .filter((h) => !syncedAccountIds.has(h.account_id))
      .reduce((sum, h) => {
        if (h.ticker === 'CASH') return sum + h.avg_cost_basis
        return sum + h.shares * (priceMap[h.ticker]?.price ?? 0)
      }, 0)
    const liveAssetsTotal = syncedAssetsLive + manualAssetsLive
    const topBarNetWorth = liveAssetsTotal - liveLiabTotal

    const dayChange = allHoldings.reduce((sum, h) => {
      if (h.ticker === 'CASH') return sum
      return sum + h.shares * (priceMap[h.ticker]?.change ?? 0)
    }, 0)
    onDataLoaded?.({
      value: topBarNetWorth,
      change: dayChange,
      changePositive: dayChange >= 0,
      liveLiabilitiesTotal: liveLiabTotal,
    })

    // Fetch sparklines and watchlist fundamentals in background
    const bgFetches = []

    // Sparklines come from our own nightly prices, because one Polygon request per holding
    // uses up its rate limit. The route takes 50 tickers at a time.
    if (holdingTickers.length > 0) {
      const batches = []
      for (let i = 0; i < holdingTickers.length; i += 50) batches.push(holdingTickers.slice(i, i + 50))
      bgFetches.push(
        Promise.all(
          batches.map((batch) =>
            fetch(`/api/holdings/history?tickers=${batch.join(',')}&days=10`)
              .then((r) => r.json())
              .then((d) => d.histories ?? {}),
          ),
        ).then((results) => {
          const map = {}
          Object.entries(Object.assign({}, ...results)).forEach(([t, history]) => {
            // One price per day, even when several accounts hold the ticker
            map[t] = Object.values(Object.fromEntries(
              history.filter((h) => h.price > 0).map((h) => [h.date, h.price]),
            ))
          })
          setSparklines(map)
        }).catch(err => console.error('Background fetch failed:', err)),
      )
    }

    if (wlTickers.length > 0) {
      bgFetches.push(
        Promise.all(
          wlTickers.map((t) =>
            fetch(`/api/stock/fundamentals?ticker=${t}`)
              .then((r) => r.json())
              .then((f) => ({ t, f }))
              .catch(() => ({ t, f: null })),
          ),
        ).then((results) => {
          const map = {}
          results.forEach(({ t, f }) => {
            if (f) map[t] = f
          })
          setWlFundamentals(map)
        }).catch(err => console.error('Background fetch failed:', err)),
      )
    }
  }, [onDataLoaded])

  useEffect(() => {
    loadData()
  }, [loadData])

  const latest = snapshots[snapshots.length - 1]
  const liveLiabilitiesTotal = liveLiabilities.reduce(
    (sum, l) => sum + (Number.isFinite(Number(l.balance)) ? Number(l.balance) : 0),
    0,
  )

  // Use account balance for synced accounts, holdings * price for manual (excluded already dropped)
  const syncedAccountIdSet = new Set(
    liveAccounts.filter((a) => a.is_synced).map((a) => a.id)
  )
  const syncedAssetsDisplay = liveAccounts
    .filter((a) => a.is_synced && a.balance > 0)
    .reduce((sum, a) => sum + (Number.isFinite(Number(a.balance)) ? Number(a.balance) : 0), 0)
  const manualAssetsDisplay = holdings
    .filter((h) => !syncedAccountIdSet.has(h.account_id))
    .reduce((sum, h) => {
      if (h.ticker === 'CASH') return sum + h.avg_cost_basis
      return sum + h.shares * (prices[h.ticker]?.price ?? 0)
    }, 0)
  const totalAssets = syncedAssetsDisplay + manualAssetsDisplay
  const netWorth = totalAssets - liveLiabilitiesTotal

  const dayChange = holdings.reduce(
    (sum, h) => sum + h.shares * (prices[h.ticker]?.change ?? 0),
    0,
  )
  const portfolioValue = holdings.reduce(
    (sum, h) => sum + h.shares * (prices[h.ticker]?.price ?? 0),
    0,
  )

  // Total cost basis (invested)
  const totalInvested = holdings.reduce(
    (sum, h) => sum + h.shares * h.avg_cost_basis,
    0,
  )

  // Calculate change based on selected range
  function getChangeForRange() {
    if (snapshots.length === 0) return { changeDollar: 0, changePct: 0 }
    const latestNw = latest?.net_worth || 0

    const daysBack = range === '7d' ? 7 : range === '30d' ? 30 : range === '90d' ? 90 : 365
    const cutoff = new Date()
    cutoff.setDate(cutoff.getDate() - daysBack)

    // Find snapshot closest to cutoff date, ignoring zero-value snapshots
    const validSnapshots = snapshots.filter((s) => s.net_worth !== 0 && s.net_worth != null)
    const closest = validSnapshots.length > 0
      ? validSnapshots.reduce((c, s) => {
          const sDiff = Math.abs(new Date(s.date) - cutoff)
          const cDiff = Math.abs(new Date(c.date) - cutoff)
          return sDiff < cDiff ? s : c
        }, validSnapshots[0])
      : null

    const oldNw = closest?.net_worth || 0
    const changeDollar = latestNw - oldNw
    const changePct = oldNw !== 0 ? (changeDollar / Math.abs(oldNw)) * 100 : 0
    return { changeDollar, changePct }
  }

  const { changeDollar, changePct } = getChangeForRange()
  const changePositive = changeDollar >= 0

  // Merge duplicate tickers before enrichment (CASH rows stay separate per account)
  const mergedHoldingsMap = {}
  for (const h of holdings) {
    if (h.ticker === 'CASH') {
      mergedHoldingsMap[`CASH-${h.account_id}`] = { ...h }
    } else if (mergedHoldingsMap[h.ticker]) {
      const ex = mergedHoldingsMap[h.ticker]
      const totalShares = ex.shares + h.shares
      const exCBT = ex.cost_basis_total || ex.shares * ex.avg_cost_basis
      const hCBT = h.cost_basis_total || h.shares * h.avg_cost_basis
      const totalCBT = exCBT + hCBT
      mergedHoldingsMap[h.ticker] = {
        ...ex,
        shares: totalShares,
        avg_cost_basis: totalShares > 0 ? totalCBT / totalShares : ex.avg_cost_basis,
        cost_basis_total: totalCBT,
      }
    } else {
      mergedHoldingsMap[h.ticker] = { ...h }
    }
  }
  const mergedHoldings = Object.values(mergedHoldingsMap)

  const enrichedHoldings = mergedHoldings
    .map((h) => {
      if (h.ticker === 'CASH') {
        return {
          ...h,
          livePrice: h.avg_cost_basis,
          value: h.avg_cost_basis,
          costBasis: h.avg_cost_basis,
          gainLoss: 0,
          gainPct: 0,
          positive: true,
          hasPrice: true,
          name: '',
          description: h._accountName ? `Cash - ${h._accountName}` : 'Cash Balance',
        }
      }
      const hasPrice = prices[h.ticker]?.price != null && prices[h.ticker].price > 0
      const livePrice = hasPrice ? prices[h.ticker].price : null
      const value = hasPrice ? h.shares * livePrice : null
      const costBasis = h.shares * h.avg_cost_basis
      const gainLoss = value != null ? value - costBasis : null
      const gainPct = value != null && costBasis > 0 ? (gainLoss / costBasis) * 100 : null
      return {
        ...h,
        livePrice,
        value: value ?? 0,
        costBasis,
        gainLoss,
        gainPct,
        changePercent: prices[h.ticker]?.changePercent ?? null,
        positive: gainLoss != null ? gainLoss >= 0 : true,
        hasPrice,
        name: prices[h.ticker]?.name ?? '',
      }
    })
    .sort((a, b) => b.value - a.value)

  const enrichedWatchlist = watchlist.map((w) => ({
    ...w,
    quote: prices[w.ticker] ?? null,
  }))

  const rangeLabel =
    range === '7d' ? 'past 7 days' : range === '30d' ? 'past 30 days' : range === '90d' ? 'past 90 days' : 'past year'

  return (
    <div className="px-4 md:px-6 py-4 min-h-[calc(100vh-48px)] flex flex-col gap-4">
      {error && <p className="text-xs text-[#f87171]">{error}</p>}

      {/* Row 1: Hero - Net Worth (40%) + Trend Chart (60%) */}
      <div className="grid grid-cols-1 md:grid-cols-[2fr_3fr] gap-4">
        <NetWorthWidget
          loading={loading}
          netWorth={netWorth}
          totalAssets={totalAssets}
          totalLiabilities={liveLiabilitiesTotal}
          totalInvested={totalInvested}
          changeDollar={changeDollar}
          changePct={changePct}
          changePositive={changePositive}
          rangeLabel={rangeLabel}
          range={range}
          onRangeChange={setRange}
        />
        <TrendChart loading={loading} snapshots={snapshots} range={range} />
      </div>

      {/* Row 2: Holdings (1.8fr) | Allocation (1fr) | Top Movers (1fr) */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-[1.8fr_1fr_1fr] gap-4 items-stretch">
        <div className="md:col-span-2 xl:col-span-1">
          <ErrorBoundary>
            <HoldingsWidget
              loading={loading}
              holdings={enrichedHoldings}
              sparklines={sparklines}
              onOpenDrawer={onOpenDrawer}
              range={range}
            />
          </ErrorBoundary>
        </div>
        <ErrorBoundary>
          <AllocationWidget loading={loading} holdings={enrichedHoldings} />
        </ErrorBoundary>
        <ErrorBoundary>
          <MoversWidget onOpenDrawer={onOpenDrawer} />
        </ErrorBoundary>
      </div>

      {/* Row 3: Full width watchlist */}
      <ErrorBoundary>
        <WatchlistWidget
          loading={loading}
          watchlist={enrichedWatchlist.slice(0, 8)}
          fundamentals={wlFundamentals}
          onOpenDrawer={onOpenDrawer}
        />
      </ErrorBoundary>
    </div>
  )
}
