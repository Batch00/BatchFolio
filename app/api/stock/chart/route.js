import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase-server'

const RANGE_DAYS = { '30d': 30, '90d': 90, '1y': 365 }

function isoDaysAgo(days) {
  const date = new Date()
  date.setDate(date.getDate() - days)
  return date.toISOString().split('T')[0]
}

// Always asks for the full year and keeps the answer for an hour, so every range of a
// ticker costs one Polygon request (the free tier allows 5 a minute). Next.js does not
// cache failed responses.
async function fetchYearOfCandles(ticker) {
  const url = `https://api.polygon.io/v2/aggs/ticker/${ticker}/range/1/day/${isoDaysAgo(365)}/${isoDaysAgo(0)}?adjusted=true&sort=asc&limit=500`

  const res = await fetch(url, {
    headers: { 'Authorization': `Bearer ${process.env.POLYGON_API_KEY}` },
    next: { revalidate: 3600 },
  })

  if (!res.ok) {
    console.error('Polygon error:', res.status, ticker)
    return { candles: [], rateLimited: res.status === 429 }
  }

  const data = await res.json()
  if (!Array.isArray(data?.results) || data.results.length === 0) {
    console.error('Polygon no data:', ticker, data?.status)
    return { candles: [], rateLimited: false }
  }

  const candles = data.results.map((bar) => ({
    date:   new Date(bar.t).toISOString().split('T')[0],
    open:   bar.o ?? 0,
    high:   bar.h ?? 0,
    low:    bar.l ?? 0,
    close:  bar.c ?? 0,
    volume: bar.v ?? 0,
  }))
  return { candles, rateLimited: false }
}

export async function GET(request) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { searchParams } = new URL(request.url)
  const ticker = searchParams.get('ticker')?.toUpperCase().trim()
  const range  = searchParams.get('range') || '30d'

  const TICKER_REGEX = /^[A-Z0-9.\-]{1,10}$/
  if (!ticker || !TICKER_REGEX.test(ticker)) {
    return NextResponse.json({ error: 'Invalid ticker symbol' }, { status: 400 })
  }

  try {
    const { candles, rateLimited } = await fetchYearOfCandles(ticker)
    const from = isoDaysAgo(RANGE_DAYS[range] ?? RANGE_DAYS['30d'])
    return NextResponse.json({ candles: candles.filter((c) => c.date >= from), rateLimited })
  } catch {
    console.error('Chart route error:', ticker, range)
    return NextResponse.json({ candles: [] })
  }
}
