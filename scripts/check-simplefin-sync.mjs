// Checks the SimpleFIN sync with made-up data and a fake in-memory database:
//   node scripts/check-simplefin-sync.mjs
// Runs the real Sync Now route and nightly-snapshot function, and the versions from before
// FOLIO-4 (read from git), against the same feeds. Every network call is answered here or
// refused, so it never reaches the database, SimpleFIN or Finnhub. Needs Node 22.15 or later.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const BEFORE = 'be8f2d5' // main before FOLIO-4
const DEMO = '47c88099-a0b4-424e-a056-1ac108cefb48'
const USER = '00000000-0000-4000-8000-000000000001'
const DB_URL = 'http://fakedb.test'
const today = () => new Date(Date.now()).toISOString().split('T')[0]

// --------------------------------------------------------------------------- fake database

const UNIQUE = {
  accounts: [['id'], ['user_id', 'simplefin_id']],
  holdings: [['id'], ['account_id', 'simplefin_id']],
  liabilities: [['id'], ['simplefin_id']],
  transactions: [['id'], ['simplefin_id']],
  simplefin_connections: [['user_id']],
  account_snapshots: [['account_id', 'date']],
  net_worth_snapshots: [['user_id', 'date']],
  holding_snapshots: [['holding_id', 'date']],
  snapshot_runs: [['id']],
}
const NOT_NULL = {
  accounts: ['user_id', 'name', 'type', 'provider'],
  holdings: ['account_id', 'ticker', 'shares', 'avg_cost_basis'],
  liabilities: ['user_id', 'name', 'type', 'balance'],
  transactions: ['account_id', 'user_id', 'amount'],
}
// From supabase/schema.sql and the migration notes in the sync route
const CHECK = {
  accounts: (r) => ['brokerage', 'retirement', 'bank'].includes(r.type),
  holdings: (r) => r.shares > 0 && r.avg_cost_basis >= 0,
}
const DEFAULTS = {
  accounts: { is_excluded: false, is_hidden: false, is_synced: false, balance: null },
  holdings: { is_synced: false },
}
// CLAUDE.md records the holdings cascade; the others are assumed
const CASCADE = {
  accounts: [['holdings', 'account_id'], ['transactions', 'account_id'], ['account_snapshots', 'account_id']],
  holdings: [['holding_snapshots', 'holding_id']],
}

class DbError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    Object.assign(this, { code, status })
  }
}

function newDb() {
  return { tables: Object.fromEntries(Object.keys(UNIQUE).map((t) => [t, []])), failWhen: null, deletes: [], writes: 0 }
}

function checkRow(table, rows, row) {
  for (const col of NOT_NULL[table] ?? []) {
    if (row[col] == null) throw new DbError('23502', `null value in column "${col}" of "${table}"`)
  }
  if (CHECK[table] && !CHECK[table](row)) throw new DbError('23514', `check constraint on "${table}"`)
  for (const cols of UNIQUE[table]) {
    if (cols.some((c) => row[c] == null)) continue
    if (rows.some((r) => r !== row && cols.every((c) => r[c] === row[c]))) {
      throw new DbError('23505', `duplicate key in "${table}" (${cols})`)
    }
  }
}

function matcher(params) {
  const tests = []
  for (const [col, expr] of params) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(col)) continue
    const [, not, op, arg] = expr.match(/^(not\.)?(eq|in|like|lt|gt|is)\.(.*)$/s) ?? []
    let test
    if (op === 'eq') test = (v) => v != null && String(v) === arg
    else if (op === 'in') {
      const set = new Set(arg.slice(1, -1).split(',').map((s) => s.replace(/^"|"$/g, '')))
      test = (v) => set.has(String(v))
    } else if (op === 'like' && /^%[^%]+$/.test(arg)) test = (v) => String(v).endsWith(arg.slice(1))
    else if (op === 'lt') test = (v) => v != null && String(v) < arg
    else if (op === 'gt') test = (v) => v != null && Number(v) > Number(arg)
    if (!test) throw new Error(`Fake database does not support ${col}=${expr}`)
    // As in SQL, NOT of a comparison with null is null, so the row does not match
    tests.push((r) => (not ? r[col] != null && !test(r[col]) : test(r[col])))
  }
  return (row) => tests.every((t) => t(row))
}

function removeRows(db, table, doomed) {
  if (doomed.length === 0) return
  db.tables[table] = db.tables[table].filter((r) => !doomed.includes(r))
  for (const [child, col] of CASCADE[table] ?? []) {
    const ids = new Set(doomed.map((r) => r.id))
    removeRows(db, child, db.tables[child].filter((r) => ids.has(r[col])))
  }
}

// Answers one PostgREST request the way supabase-js expects
function handleRest(db, method, url, headers, bodyText) {
  const table = url.pathname.replace('/rest/v1/', '')
  if (!db.tables[table]) throw new Error(`Fake database has no table ${table}`)
  if ((headers.get('content-profile') ?? headers.get('accept-profile')) !== 'batchfolio') {
    throw new Error('Request did not use the batchfolio schema')
  }
  const prefer = headers.get('prefer') ?? ''
  const single = headers.get('accept')?.includes('vnd.pgrst.object')
  const body = bodyText ? JSON.parse(bodyText) : null
  const reply = (status, data) => new Response(data === undefined ? null : JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
  const before = structuredClone(db.tables)
  try {
    const op = method === 'POST' ? (prefer.includes('resolution=merge-duplicates') ? 'upsert' : 'insert') : { GET: 'select', PATCH: 'update', DELETE: 'delete' }[method]
    const rowsIn = body == null ? [] : Array.isArray(body) ? body : [body]
    const failCode = db.failWhen?.({ op, table, rows: rowsIn, url })
    // The message stands in for a real one that quotes personal data
    if (failCode) throw new DbError(failCode, 'SECRET-DB-MESSAGE Everyday Checking')
    if (op !== 'select' && table !== 'snapshot_runs') db.writes++

    let result = []
    if (op === 'insert' || op === 'upsert') {
      const cols = url.searchParams.get('columns')?.split(',').map((c) => c.replace(/"/g, ''))
      const conflict = url.searchParams.get('on_conflict')?.split(',')
      const touched = new Set()
      for (const given of rowsIn) {
        // With columns set, a key one row leaves out is written as null
        const values = cols ? Object.fromEntries(cols.map((c) => [c, given[c] ?? null])) : given
        const existing = op === 'upsert' && conflict.every((c) => values[c] != null)
          ? db.tables[table].find((r) => conflict.every((c) => r[c] === values[c]))
          : null
        if (existing) {
          if (touched.has(existing)) throw new DbError('21000', 'ON CONFLICT DO UPDATE cannot affect row a second time')
          Object.assign(existing, values)
        } else {
          db.tables[table].push({ id: randomUUID(), ...DEFAULTS[table], ...values })
        }
        const row = existing ?? db.tables[table].at(-1)
        touched.add(row)
        checkRow(table, db.tables[table], row)
        result.push(row)
      }
    } else {
      result = db.tables[table].filter(matcher(url.searchParams))
      if (op === 'update') {
        for (const row of result) {
          Object.assign(row, body)
          checkRow(table, db.tables[table], row)
        }
      } else if (op === 'delete') {
        for (const row of result) db.deletes.push(`${table}:${row.simplefin_id}`)
        removeRows(db, table, result)
      } else {
        const order = url.searchParams.get('order')?.split('.')
        if (order) result = [...result].sort((a, b) => (a[order[0]] < b[order[0]] ? -1 : 1) * (order[1] === 'desc' ? -1 : 1))
        const offset = Number(url.searchParams.get('offset') ?? 0)
        result = result.slice(offset, offset + Number(url.searchParams.get('limit') ?? 1000))
      }
    }
    if (op !== 'select' && !prefer.includes('return=representation')) return reply(op === 'insert' || op === 'upsert' ? 201 : 204)
    if (!single) return reply(200, result)
    if (result.length !== 1) return reply(406, { code: 'PGRST116', details: `The result contains ${result.length} rows`, message: 'not one row', hint: null })
    return reply(200, result[0])
  } catch (err) {
    if (!(err instanceof DbError)) throw err
    db.tables = before
    return reply(err.status, { code: err.code, message: err.message, details: null, hint: null })
  }
}

// --------------------------------------------------------------------------- fake network

const realNow = Date.now
const realTimeout = globalThis.setTimeout
let clockOffset = 0
Date.now = () => realNow() + clockOffset
// The nightly job spaces Finnhub calls a second apart. Skip the wait and move the clock instead.
globalThis.setTimeout = (fn, ms = 0, ...args) => {
  if (ms >= 200 && ms <= 1000) clockOffset += ms
  return realTimeout(fn, ms > 0 && ms <= 1000 ? 0 : ms, ...args)
}

const world = { db: null, feed: null, sfHost: null, sfCalls: 0, sfMode: 'ok', session: USER, finnhub: 'ok', refused: [], logs: [] }

const NAMES = { AAA: 'Alpha Test Corp', BBB: 'Beta Test Inc', CCC: 'Gamma Test Fund', DDD: 'Delta Test Co' }

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? input)
  const headers = new Headers(init.headers ?? input.headers)
  if (url.origin === DB_URL && url.pathname.startsWith('/rest/v1/')) {
    return handleRest(world.db, init.method ?? 'GET', url, headers, init.body)
  }
  if (url.origin === DB_URL && url.pathname === '/auth/v1/user') {
    return Response.json({ id: world.session, aud: 'authenticated', email: 'person@example.test' })
  }
  if (url.origin === DB_URL && url.pathname.startsWith('/auth/v1/admin/users/')) {
    const id = url.pathname.split('/').at(-1)
    return Response.json({ id, email: id === DEMO ? 'demo@batchfolio.app' : 'person@example.test' })
  }
  if (url.host === world.sfHost) {
    world.sfCalls++
    if (world.sfMode === 'timeout') throw new DOMException('timed out', 'TimeoutError')
    if (world.sfMode === 'network') throw new TypeError(`cannot reach ${url}`)
    if (world.sfMode === 'http') return new Response('no', { status: 403 })
    if (world.sfMode === 'slow') clockOffset += 101_000
    return Response.json(structuredClone(world.feed))
  }
  if (url.host === 'finnhub.io') {
    if (world.finnhub === 'limited') return new Response('{}', { status: 429 })
    const symbol = url.searchParams.get('symbol') ?? url.searchParams.get('q')
    if (url.pathname.endsWith('/search')) return Response.json({ result: NAMES[symbol] ? [{ symbol, description: symbol + ' SEARCH', type: 'Common Stock' }] : [] })
    if (url.pathname.endsWith('/profile2')) return Response.json(NAMES[symbol] ? { name: NAMES[symbol] } : {})
    if (url.pathname.endsWith('/quote')) return Response.json({ c: 50 })
  }
  world.refused.push(url.host)
  throw new Error('Refused network call')
}

const realConsole = { log: console.log, error: console.error }
for (const level of ['log', 'error', 'warn']) console[level] = (...args) => { world.logs.push(args.map(String).join(' ')) }

// --------------------------------------------------------------------------- load old and new code

const oldRoot = mkdtempSync(join(tmpdir(), 'folio4-before-'))
for (const file of [
  'app/api/simplefin/sync/route.js', 'supabase/functions/nightly-snapshot/index.ts',
  'lib/simplefin.js', 'lib/security-metadata.js', 'lib/finnhub.js', 'lib/constants.js',
]) {
  mkdirSync(dirname(join(oldRoot, file)), { recursive: true })
  writeFileSync(join(oldRoot, file), execFileSync('git', ['show', `${BEFORE}:${file}`], { cwd: REPO }))
}
registerHooks({
  resolve(specifier, context, next) {
    const fromRepo = { ...context, parentURL: import.meta.url }
    if (specifier === 'next/headers') {
      return { shortCircuit: true, url: 'data:text/javascript,export const cookies = async () => ({ getAll: () => globalThis.__cookies, set() {} })' }
    }
    if (specifier.startsWith('https://esm.sh/@supabase/supabase-js')) return next('@supabase/supabase-js', fromRepo)
    if (specifier.startsWith('@supabase/') && context.parentURL?.startsWith(pathToFileURL(oldRoot).href)) return next(specifier, fromRepo)
    if (specifier.startsWith('@/')) {
      const root = context.parentURL.startsWith(pathToFileURL(oldRoot).href) ? oldRoot : REPO
      const path = specifier.slice(2)
      return next(pathToFileURL(join(root, /\.\w+$/.test(path) ? path : `${path}.js`)).href, context)
    }
    return next(specifier, context)
  },
})

Object.assign(process.env, {
  NEXT_PUBLIC_SUPABASE_URL: DB_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'fake-anon', SERVICE_ROLE_KEY: 'fake-service', FINNHUB_API_KEY: 'fake-finnhub',
})
const denoEnv = { APP_SUPABASE_URL: DB_URL, SERVICE_ROLE_KEY: 'fake-service', FINNHUB_API_KEY: 'fake-finnhub', CRON_SECRET: 'fake-cron', DEMO_USER_ID: DEMO }
let served
globalThis.Deno = { env: { get: (k) => denoEnv[k] }, serve: (handler) => { served = handler } }

const load = (root, file) => import(pathToFileURL(join(root, file)).href)
const shared = await load(REPO, 'supabase/functions/_shared/simplefin-sync.js')
const oldRoute = (await load(oldRoot, 'app/api/simplefin/sync/route.js')).POST
const newRoute = (await load(REPO, 'app/api/simplefin/sync/route.js')).POST
await load(oldRoot, 'supabase/functions/nightly-snapshot/index.ts')
const oldNightly = served
await load(REPO, 'supabase/functions/nightly-snapshot/index.ts')
const newNightly = served
rmSync(oldRoot, { recursive: true, force: true })

world.sfHost = shared.SIMPLEFIN_HOSTS[0]
const accessUrl = new URL(`https://${world.sfHost}/made-up`)
accessUrl.username = 'fakeuser'
accessUrl.password = 'fakepass'

const cron = () => new Request('http://fn.test/', { method: 'POST', headers: { 'x-cron-secret': 'fake-cron' } })
const RUN = {
  'old route': async () => (await oldRoute()).json(),
  'new route': async () => (await newRoute()).json(),
  'old nightly': async () => (await oldNightly(cron())).json(),
  'new nightly': async () => (await newNightly(cron())).json(),
}
const NEW = ['new route', 'new nightly']

function signIn(id) {
  world.session = id
  const session = { access_token: 'fake', refresh_token: 'fake', token_type: 'bearer', expires_in: 36000, expires_at: Math.floor(Date.now() / 1000) + 36000, user: { id } }
  globalThis.__cookies = id ? [{ name: 'sb-fakedb-auth-token', value: 'base64-' + Buffer.from(JSON.stringify(session)).toString('base64url') }] : []
}

// --------------------------------------------------------------------------- made-up feeds

const T0 = Math.floor(realNow() / 1000) - 2 * 86400
const org = (name) => ({ name, url: 'https://example.test' })
const tx = (id, amount, day = 0) => ({ id, posted: T0 - day * 86400, amount: String(amount), description: `Made up ${id}`, payee: 'Test Payee', memo: '' })
const stock = (id, symbol, shares, value, extra = {}) => ({ id, symbol, shares: String(shares), market_value: String(value), cost_basis: String(value * 0.8), purchase_price: '0', description: `${symbol} broker name`, currency: 'USD', ...extra })
const account = (id, name, balance, extra = {}) => ({ id, conn_id: 'conn-1', name, currency: 'USD', balance: String(balance), 'available-balance': '0', 'balance-date': T0, org: org('Test Broker'), holdings: [], transactions: [], ...extra })

const brokerage = (over = {}) => account('sf-brk', 'Individual Brokerage', 10000, { holdings: [stock('h-aaa', 'AAA', 100, 6000), stock('h-bbb', 'BBB', 30, 3000)], transactions: [tx('t-brk-1', 250)], ...over })
const retirement = (over = {}) => account('sf-ira', 'Roth IRA', 5000, { holdings: [stock('h-ccc', 'CCC', 50, 4999.5), stock('h-fund', 'Test Pooled Fund', 1, 0.5)], ...over })
const checking = (over = {}) => account('sf-chk', 'Everyday Checking', 1200, { org: org('Test Bank'), transactions: [tx('t-chk-1', -40), tx('t-chk-2', 900, 3)], ...over })
const card = (over = {}) => account('sf-card', 'Test Rewards Card', -310.25, { org: org('Test Bank'), transactions: [tx('t-card-1', -60)], ...over })
const creditCardPositive = (over = {}) => account('sf-card2', 'Test Travel Card', 25, { org: org('Test Bank'), transactions: [tx('t-card2-1', 25)], ...over })
const feedOf = (...accounts) => ({ errlist: [], accounts })
const normalFeed = () => feedOf(brokerage(), retirement(), checking(), card(), creditCardPositive())

// --------------------------------------------------------------------------- helpers

function reset({ db = newDb(), feed = normalFeed(), lastSynced = null } = {}) {
  Object.assign(world, { db, feed, sfCalls: 0, sfMode: 'ok', finnhub: 'ok', logs: [] })
  if (!db.tables.simplefin_connections.length) {
    db.tables.simplefin_connections.push({ user_id: USER, access_url: accessUrl.href, last_synced_at: lastSynced, connection_errors: null })
  }
  signIn(USER)
}

// Runs one version. Clears last_synced_at first, so a repeat run really syncs.
async function run(which, feed) {
  if (feed) world.feed = feed
  world.db.tables.simplefin_connections[0].last_synced_at = null
  return RUN[which]()
}

// What was saved, with random ids swapped for SimpleFIN ids and run times left out
function saved({ snapshots = false } = {}) {
  const t = world.db.tables
  const name = new Map([...t.accounts, ...t.liabilities, ...t.holdings].map((r) => [r.id, r.simplefin_id ?? 'manual']))
  const clean = (rows) => rows.map((r) => {
    const out = {}
    for (const [k, v] of Object.entries(r)) {
      if (k === 'id' || k === 'updated_at') continue
      if (k === 'metadata_refreshed_at') out[k] = v != null
      else out[k] = ['account_id', 'liability_id', 'holding_id'].includes(k) ? name.get(v) ?? v ?? null : typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v ?? null
    }
    return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== null).sort())
  }).map((r) => JSON.stringify(r)).sort()
  const tables = ['accounts', 'holdings', 'liabilities', 'transactions', ...(snapshots ? ['account_snapshots', 'holding_snapshots', 'net_worth_snapshots'] : [])]
  return Object.fromEntries(tables.map((k) => [k, clean(t[k])]))
}
const acct = (id) => world.db.tables.accounts.find((a) => a.simplefin_id === id)
const holdingsOf = (id) => world.db.tables.holdings.filter((h) => h.account_id === acct(id)?.id)
const holding = (id) => world.db.tables.holdings.find((h) => h.simplefin_id === id)
const liability = (id) => world.db.tables.liabilities.find((l) => l.simplefin_id === id)
const valueOf = (id) => holdingsOf(id).reduce((s, h) => s + (h.ticker === 'CASH' ? h.avg_cost_basis : h.shares * h.last_synced_price), 0)
const near = (a, b) => Math.abs(a - b) < 0.001
const notesOf = () => JSON.parse(world.db.tables.snapshot_runs.at(-1).notes)
// How many failures of a kind a run reported, wherever that version reports them
const count = (which, result, key) => (which.endsWith('route') ? result[key] : notesOf()[key === 'skippedAccounts' ? 'accountsNeedingAttention' : key])

const results = new Map()
let current
const check = (label, ok, detail) => { results.get(current).push({ label, ok: Boolean(ok), detail }) }
const same = (label, a, b) => {
  const ok = isDeepStrictEqual(a, b)
  const diff = ok ? null : Object.keys(a).flatMap((k) => [...a[k].filter((r) => !b[k].includes(r)).map((r) => `first only ${k} ${r}`), ...b[k].filter((r) => !a[k].includes(r)).map((r) => `second only ${k} ${r}`)]).slice(0, 6).join('\n        ')
  check(label, ok, diff)
}
async function section(title, fn) {
  current = title
  results.set(title, [])
  try {
    await fn()
  } catch (err) {
    check(`threw: ${err.stack}`, false)
  }
}

const allLogs = []
const keepLogs = () => allLogs.push(...world.logs)

// --------------------------------------------------------------------------- checks

await section('1. Normal feed: old route, old nightly job and new sync save the same data', async () => {
  const second = () => feedOf(
    brokerage({ balance: '9000', holdings: [stock('h-aaa', 'AAA', 90, 5600), stock('h-ddd', 'DDD', 10, 1000)], transactions: [tx('t-brk-1', 250), tx('t-brk-2', -75)] }),
    retirement({ balance: '5100', holdings: [stock('h-ccc', 'CCC', 51, 5099.5), stock('h-fund', 'Test Pooled Fund', 1, 0.5)] }),
    checking({ balance: '1100' }), card({ balance: '-120' }), creditCardPositive({ balance: '0' }),
  )
  const states = {}
  for (const which of Object.keys(RUN)) {
    reset()
    const first = await run(which)
    const one = saved()
    await run(which, second())
    states[which] = { one, two: saved(), first, all: saved({ snapshots: true }) }
    if (NEW.includes(which)) keepLogs()
  }
  for (const phase of ['one', 'two']) {
    const label = phase === 'one' ? 'first sync' : 'second sync (one holding sold, one bought)'
    same(`${label}: new route = old route`, states['new route'][phase], states['old route'][phase])
    same(`${label}: new nightly = old nightly`, states['new nightly'][phase], states['old nightly'][phase])
    same(`${label}: new route = new nightly`, states['new route'][phase], states['new nightly'][phase])
  }
  const { failedSteps, ...oldFields } = states['new route'].first
  check('route response has the same fields and values, plus failedSteps', isDeepStrictEqual(oldFields, states['old route'].first) && failedSteps === 0, JSON.stringify(states['new route'].first))
  same('nightly snapshots = old nightly', states['new nightly'].all, states['old nightly'].all)
  same('route account snapshots = old route', states['new route'].all, states['old route'].all)
  const t = states['new route'].one
  check('feed really covered all types', t.accounts.length === 5 && t.holdings.length === 6 && t.liabilities.length === 2 && t.transactions.length === 5, JSON.stringify(Object.entries(t).map(([k, v]) => [k, v.length])))
  check('card with a positive balance is saved as a debt of that size, as before', t.liabilities.some((l) => l.includes('"balance":25,')))
})

await section('1b. Approved differences', async () => {
  for (const which of NEW) {
    // Zero shares
    reset(); await run(which)
    await run(which, feedOf(brokerage({ balance: '7000', holdings: [stock('h-aaa', 'AAA', 100, 6000), stock('h-bbb', 'BBB', 0, 0)] })))
    check(`${which}: zero shares and zero value is sold`, !holding('h-bbb') && holding('h-aaa') && near(holding('sf-brk-cash').avg_cost_basis, 1000))
    reset(); await run(which)
    await run(which, feedOf(brokerage({ balance: '6500', holdings: [stock('h-aaa', 'AAA', 0, 0), stock('h-bbb', 'BBB', 0, 0)] })))
    check(`${which}: every holding at zero is a sold-out account, all cash`, holdingsOf('sf-brk').length === 1 && near(valueOf('sf-brk'), 6500))
    reset(); await run(which)
    await run(which, feedOf(brokerage({ holdings: [stock('h-aaa', 'AAA', 100, 6000), stock('h-bbb', 'BBB', 0, 3000)] })))
    check(`${which}: zero shares with a value keeps the stored row`, holding('h-bbb')?.shares === 30 && near(valueOf('sf-brk'), 10000))

    // Cash accounts
    reset({ feed: feedOf(checking({ balance: '0' })) }); await run(which)
    check(`${which}: zero cash account stores one cent`, holding('sf-chk-cash')?.avg_cost_basis === 0.01)
    reset({ feed: feedOf(checking({ balance: 'n/a' })) })
    let r = await run(which)
    check(`${which}: unreadable cash balance is counted, no cash row`, !holding('sf-chk-cash') && count(which, r, 'failedHoldings') === 1)

    // Repeated holding and transaction, missing market value
    reset({ feed: feedOf(brokerage({ holdings: [stock('h-aaa', 'AAA', 90, 5400), stock('h-aaa', 'AAA', 100, 6000)], transactions: [tx('t-x', 5), tx('t-x', 5)] })) })
    r = await run(which)
    check(`${which}: repeated holding is valued once`, holding('h-aaa').shares === 100 && near(valueOf('sf-brk'), 10000))
    check(`${which}: repeated transaction is saved once`, world.db.tables.transactions.length === 1)
    reset({ feed: feedOf(brokerage({ holdings: [{ id: 'h-aaa', symbol: 'AAA', shares: '3' }] })) }); await run(which)
    check(`${which}: missing market value is unknown, not zero`, holding('h-aaa').last_synced_price === null)

    // Provider
    reset(); await run(which)
    await run(which, feedOf(checking({ org: org('Renamed Bank') }), brokerage({ org: undefined })))
    check(`${which}: provider follows the feed, and is kept when missing`, acct('sf-chk').provider === 'Renamed Bank' && acct('sf-brk').provider === 'Test Broker')

    // One bad row and one bad account
    reset({ feed: feedOf(brokerage({ holdings: [stock('h-aaa', 'AAA', 100, 6000), { ...stock('h-bad', 'x', 1, 1), symbol: null }] }), checking({ transactions: [{ ...tx('t-bad', 5), posted: 1e15 }] }), retirement()) })
    r = await run(which)
    check(`${which}: one bad holding does not hold back the good ones`, holding('h-aaa') && !holding('h-bad') && count(which, r, 'failedHoldings') === 1)
    check(`${which}: one crashed account does not stop the next`, acct('sf-ira') && holding('h-ccc') && count(which, r, 'failedAccounts') === 1)
    keepLogs()
  }
})

await section('2. Connection error, empty balance or older balance date leaves the account unchanged', async () => {
  const cases = {
    'connection error': () => ({ ...feedOf(brokerage({ balance: '1', holdings: [] }), checking({ balance: '1' }), card({ balance: '-1' })), errlist: [{ code: 'con.auth', msg: 'Reconnect', conn_id: 'conn-1' }] }),
    'account error': () => ({ ...feedOf(brokerage({ balance: '1', holdings: [], conn_id: undefined })), errlist: [{ code: 'act.failed', msg: 'Failed', account_id: 'sf-brk' }] }),
    'zero balance': () => feedOf(brokerage({ balance: '0', holdings: [] }), checking({ balance: '0' })),
    'empty balance': () => feedOf(brokerage({ balance: '', holdings: [] }), checking({ balance: '' }), card({ balance: '' })),
    'older balance date': () => feedOf(brokerage({ balance: '1', holdings: [], 'balance-date': T0 - 86400 }), checking({ balance: '1', 'balance-date': T0 - 86400 })),
  }
  for (const which of NEW) {
    for (const [label, feed] of Object.entries(cases)) {
      reset(); await run(which)
      const before = saved()
      const f = feed()
      const r = await run(which, f)
      same(`${which}: ${label}`, saved(), before)
      check(`${which}: ${label} is counted`, count(which, r, 'skippedAccounts') === f.accounts.length, JSON.stringify(r))
    }
    keepLogs()
  }
})

await section('3. Missing holdings list keeps holdings and cash, and nothing is counted twice', async () => {
  for (const which of Object.keys(RUN)) {
    for (const holdings of [[], undefined]) {
      reset(); await run(which)
      const before = saved().holdings
      const r = await run(which, feedOf(brokerage({ balance: '10400', 'balance-date': T0 + 3600, holdings, transactions: [tx('t-new', 400)] })))
      const label = `${which}, ${holdings ? 'empty list' : 'no list'}`
      if (which.startsWith('old')) {
        check(`${label}: shows the old double count (proves the test sees it)`, valueOf('sf-brk') > 19000, valueOf('sf-brk'))
        continue
      }
      check(`${label}: holdings and cash unchanged`, isDeepStrictEqual(saved().holdings, before))
      check(`${label}: holdings are not double the balance`, near(valueOf('sf-brk'), 10000), valueOf('sf-brk'))
      check(`${label}: balance and transactions still update`, acct('sf-brk').balance === 10400 && world.db.tables.transactions.some((t) => t.simplefin_id === 't-new'))
      check(`${label}: counted as needing attention`, count(which, r, 'skippedAccounts') === 1)
      // After disconnect and reconnect the stored rows are marked not synced
      world.db.tables.holdings.forEach((h) => { h.is_synced = false })
      await run(which)
      check(`${label}: also kept after a reconnect`, near(valueOf('sf-brk'), 10000), valueOf('sf-brk'))
      await run(which, normalFeed())
      check(`${label}: recovers when the list returns`, near(valueOf('sf-brk'), 10000) && holdingsOf('sf-brk').length === 3)
    }
    if (which.startsWith('new')) keepLogs()
  }
})

await section('4. A sold holding is removed, but nothing is removed when saving failed', async () => {
  const sold = () => feedOf(brokerage({ holdings: [stock('h-aaa', 'AAA', 100, 6100), stock('h-ddd', 'DDD', 1, 50)] }), checking())
  const failures = {
    'holdings rejected': ({ op, table, rows }) => (op === 'upsert' && table === 'holdings' && rows.some((r) => r.ticker !== 'CASH') ? '57014' : null),
    'one holding rejected': ({ op, table, rows }) => (op === 'upsert' && table === 'holdings' && rows.some((r) => r.ticker === 'DDD') ? '23514' : null),
  }
  for (const which of NEW) {
    reset(); await run(which); await run(which, sold())
    check(`${which}: sold holding removed, cash updated`, !holding('h-bbb') && near(holding('sf-brk-cash').avg_cost_basis, 3850))
    for (const [label, failWhen] of Object.entries(failures)) {
      reset(); await run(which)
      const cash = { ...holding('sf-brk-cash') }
      world.db.failWhen = failWhen
      world.db.deletes = []
      const r = await run(which, sold())
      check(`${which}: ${label}: nothing deleted, cash row untouched`, holding('h-bbb') && world.db.deletes.length === 0 && isDeepStrictEqual(cash, holding('sf-brk-cash')))
      check(`${which}: ${label}: counted, other account still synced`, count(which, r, 'failedHoldings') >= 1 && acct('sf-chk') && r.error === undefined)
    }
    reset(); await run(which)
    world.db.failWhen = ({ op, table, rows }) => (op === 'upsert' && table === 'holdings' && rows[0].ticker === 'CASH' ? '57014' : null)
    await run(which, sold())
    check(`${which}: cash not saved: sold holding kept until it is`, holding('h-bbb'))
    keepLogs()
  }
})

await section('4b. Overdrawn accounts, cards, and deletes only after the replacement is saved', async () => {
  for (const which of Object.keys(RUN)) {
    reset(); await run(which)
    acct('sf-chk').name = 'My Checking'
    const id = acct('sf-chk').id
    const r = await run(which, feedOf(checking({ balance: '-3.10' })))
    if (which.startsWith('old')) {
      check(`${which}: deleted an overdrawn checking account (proves the test sees it)`, !acct('sf-chk') && liability('sf-chk'))
      continue
    }
    check(`${which}: overdrawn checking stays the same account with its name`, acct('sf-chk')?.id === id && acct('sf-chk').name === 'My Checking' && acct('sf-chk').balance === -3.1 && !liability('sf-chk'), JSON.stringify(r))
    check(`${which}: overdrawn cash row is one cent`, holding('sf-chk-cash').avg_cost_basis === 0.01)
    await run(which, feedOf(checking({ balance: '50' })))
    check(`${which}: back to positive, still the same account`, acct('sf-chk').id === id && acct('sf-chk').balance === 50)

    reset(); await run(which)
    await run(which, feedOf(brokerage({ balance: '-15' })))
    check(`${which}: overdrawn brokerage with holdings stays an account`, acct('sf-brk') && !liability('sf-brk') && holding('h-aaa'))
    await run(which, feedOf(retirement({ balance: '-15' })))
    check(`${which}: overdrawn retirement account stays an account`, acct('sf-ira') && !liability('sf-ira'))

    // An account that already became a card stays one
    reset({ feed: feedOf(account('sf-gold', 'Test Gold', -80)) }); await run(which)
    check(`${which}: new account with a negative balance is a card`, liability('sf-gold')?.balance === 80 && !acct('sf-gold'))
    await run(which, feedOf(account('sf-gold', 'Test Gold', 20)))
    check(`${which}: it stays a card when positive, and owes nothing`, liability('sf-gold')?.balance === 0 && !acct('sf-gold'))

    // Checking that became a card, then came back as a second account under the old code
    reset({ feed: feedOf(checking()) }); await run(which)
    world.db.tables.liabilities.push({ id: randomUUID(), user_id: USER, name: 'Everyday Checking', type: 'credit card', balance: 3.1, simplefin_id: 'sf-chk', is_synced: true })
    await run(which, feedOf(checking({ balance: '700' })))
    check(`${which}: an account stored next to its old debt is not deleted`, acct('sf-chk')?.balance === 700 && liability('sf-chk').balance === 3.1)

    // A plain brokerage row that turns out to be a card is replaced only once the card is saved
    const steps = {
      'liability not saved': ({ op, table }) => (op === 'insert' && table === 'liabilities' ? '57014' : null),
      'transactions account not saved': ({ op, table }) => (op === 'upsert' && table === 'accounts' ? '57014' : null),
      'transactions not saved': ({ op, table }) => (op === 'upsert' && table === 'transactions' ? '57014' : null),
    }
    const goldFeed = () => feedOf(account('sf-gold', 'Test Gold', -80, { transactions: [tx('t-gold', -80)] }))
    for (const [label, failWhen] of Object.entries(steps)) {
      reset({ feed: feedOf(account('sf-gold', 'Test Gold', 5)) }); await run(which)
      world.db.failWhen = failWhen
      await run(which, goldFeed())
      check(`${which}: ${label}: old account and cash kept`, acct('sf-gold') && holding('sf-gold-cash'))
      world.db.failWhen = null
      await run(which)
      check(`${which}: ${label}: replaced once saving works`, !acct('sf-gold') && !holding('sf-gold-cash') && liability('sf-gold')?.balance === 80)
    }
    keepLogs()
  }
})

await section('5. Edited names are kept, and a second sync changes nothing', async () => {
  for (const which of NEW) {
    reset(); await run(which)
    acct('sf-brk').name = 'My Investing'
    liability('sf-card').name = 'My Card'
    // The run log gets one row per run, so it is left out
    const sizes = () => Object.fromEntries(Object.entries(world.db.tables).filter(([k]) => k !== 'snapshot_runs').map(([k, v]) => [k, v.length]))
    const before = { data: saved({ snapshots: true }), sizes: sizes() }
    await run(which); await run(which)
    same(`${which}: same data after two more syncs`, saved({ snapshots: true }), before.data)
    check(`${which}: no duplicates`, isDeepStrictEqual(sizes(), before.sizes), JSON.stringify(sizes()))
    check(`${which}: edited names kept`, acct('sf-brk').name === 'My Investing' && liability('sf-card').name === 'My Card')
    reset({ feed: feedOf(brokerage({ holdings: [stock('h-aaa', 'AAA', 1, 5), { ...stock('x', 'BBB', 1, 5), id: undefined }] })) })
    await run(which); await run(which)
    check(`${which}: a holding without an id is not added again each sync`, world.db.tables.holdings.length === 1)
  }
})

await section('6. Nightly job still writes snapshots, and the retry skips a fresh sync', async () => {
  const has = () => ({ nw: world.db.tables.net_worth_snapshots.find((s) => s.date === today()), acc: world.db.tables.account_snapshots.length, hold: world.db.tables.holding_snapshots.length })
  for (const mode of ['timeout', 'network', 'http', 'slow']) {
    reset(); await run('new route')
    world.db.tables.account_snapshots = []
    world.sfMode = mode
    const r = await run('new nightly', feedOf(brokerage({ balance: '1' })))
    const h = has()
    const notes = notesOf()
    check(`${mode}: snapshots written from stored data`, r.processed === 1 && near(h.nw?.net_worth, 10000 + 5000 + 1200 - 310.25 - 25) && h.acc === 3 && h.hold === 4, JSON.stringify({ r, h }))
    check(`${mode}: recorded in the run log, and left for the retry`, (['timeout', 'slow'].includes(mode) ? r.budgetExceeded === 1 : notes.syncFailed === 1) && world.db.tables.simplefin_connections[0].last_synced_at === null)
    if (mode === 'network') {
      const route = await run('new route')
      check('network error text shown by Sync Now has no URL', route.error === 'SimpleFIN request failed')
    }
    if (mode === 'http') check('Sync Now still reports the HTTP status', (await run('new route')).error === 'SimpleFIN returned 403')
    keepLogs()
  }
  reset()
  await RUN['new nightly']()
  const callsAfterFirst = world.sfCalls
  world.db.tables.net_worth_snapshots = []
  const retry = await RUN['new nightly']()
  check('retry after a good run does not call SimpleFIN but rewrites the snapshot', callsAfterFirst === 1 && world.sfCalls === 1 && has().nw && notesOf().syncFresh === 1 && retry.processed === 1)
  check('Sync Now within the hour says already synced', (await RUN['new route']()).alreadySynced === true && world.sfCalls === 1)
  world.db.tables.simplefin_connections[0].last_synced_at = new Date(Date.now() - 61 * 60 * 1000).toISOString()
  await RUN['new route']()
  check('Sync Now after an hour syncs again', world.sfCalls === 2)

  reset(); await run('new route')
  world.db.tables.net_worth_snapshots = []
  world.db.failWhen = ({ op, table, url }) => (op === 'select' && table === 'accounts' && url.searchParams.get('select').includes('is_excluded') ? '57014' : null)
  const bad = await run('new nightly')
  check('a failed read of the accounts writes no net worth, and is counted', world.db.tables.net_worth_snapshots.length === 0 && bad.failed === 1)

  reset(); world.finnhub = 'limited'; await run('new nightly')
  check('rate limited metadata is left for the next run', holding('h-aaa').description === 'AAA broker name' && !holding('h-aaa').metadata_refreshed_at)
  check('nightly job without the secret gets a 401', (await newNightly(new Request('http://fn.test/', { method: 'POST' }))).status === 401)
  keepLogs()
})

await section('6b. Every database error is counted and never stops the other accounts', async () => {
  const ops = [
    ['select', 'accounts'], ['select', 'liabilities'], ['select', 'holdings'], ['update', 'accounts'], ['insert', 'accounts'], ['upsert', 'accounts'],
    ['insert', 'liabilities'], ['update', 'liabilities'], ['upsert', 'holdings'], ['delete', 'holdings'], ['upsert', 'transactions'], ['update', 'simplefin_connections'],
  ]
  const total = (r) => ['failedHoldings', 'failedTransactions', 'failedAccounts', 'failedSteps'].reduce((s, k) => s + r[k], 0)
  for (const [op, table] of ops) {
    const fresh = op === 'insert'
    reset(); if (!fresh) await run('new route')
    // Fail the first such call only, so what follows must still work
    let hit = 0
    world.db.failWhen = (q) => (q.op === op && q.table === table && hit++ === 0 ? '57014' : null)
    const r = await run('new route', feedOf(brokerage({ balance: '9000', holdings: [stock('h-aaa', 'AAA', 100, 6000)] }), card(), retirement(), checking({ balance: '1234' })))
    check(`${op} ${table}: counted once, last account still synced`, r.success && total(r) >= 1 && hit >= 1 && acct('sf-chk')?.balance === 1234, JSON.stringify(r))
    keepLogs()
  }
  reset(); world.db.failWhen = ({ table }) => (table === 'simplefin_connections' ? '57014' : null)
  check('connection cannot be read: reported as a failure', (await RUN['new route']()).error === 'Could not read the SimpleFIN connection' && world.sfCalls === 0)
  reset(); world.db.failWhen = ({ table }) => (table === 'account_snapshots' ? '57014' : null)
  check('account snapshots not saved: counted in failedSteps', (await run('new route')).failedSteps === 1)
  keepLogs()
  const secrets = ['SECRET-DB-MESSAGE', 'fakeuser', 'fakepass', world.sfHost, 'made-up', 'Checking', 'Brokerage', 'Roth', 'Card', 'AAA', 'BBB', 'CCC', 'DDD', 'sf-', 'h-aaa', 'Test ', 'person@', USER, 'fake-finnhub', 'fake-service']
  const leaks = allLogs.filter((l) => secrets.some((s) => l.includes(s)))
  check(`${allLogs.length} log lines carry no names, tickers, SimpleFIN ids, error text or URL`, allLogs.length > 50 && leaks.length === 0, leaks.slice(0, 3).join(' | '))
})

await section('7. The demo account gets a 403 from Sync Now', async () => {
  reset(); signIn(DEMO)
  const writes = world.db.writes
  const res = await newRoute()
  check('demo user: 403, nothing fetched or written', res.status === 403 && world.sfCalls === 0 && world.db.writes === writes)
  signIn(null)
  check('signed out: 401', (await newRoute()).status === 401)
  reset(); world.db.tables.simplefin_connections[0].access_url = 'https://example.test/x'
  check('a URL that is not SimpleFIN: 400, nothing sent', (await newRoute()).status === 400 && world.sfCalls === 0)
  reset(); world.db.tables.simplefin_connections[0].access_url = null
  check('no connection: 400', (await newRoute()).status === 400)
})

await section('7b. The nightly job snapshots the demo account last, without SimpleFIN', async () => {
  // Manual accounts, as reset-demo seeds them, plus a connection that must never be used.
  // The first id sorts before any other, so the demo is the first user the job reads.
  const addDemo = () => {
    const t = world.db.tables
    const ids = ['00000000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-0000000000d2']
    for (const id of ids) t.accounts.push({ id, user_id: DEMO, name: 'Demo', type: 'brokerage', provider: 'Demo', is_synced: false, is_excluded: false, is_hidden: false, balance: null })
    const add = (account_id, ticker, shares, avg_cost_basis) => t.holdings.push({ id: randomUUID(), account_id, ticker, shares, avg_cost_basis, is_synced: false })
    add(ids[0], 'AAA', 10, 40); add(ids[0], 'CASH', 1, 250); add(ids[1], 'AAA', 5, 40); add(ids[1], 'BBB', 2, 40)
    t.liabilities.push({ id: randomUUID(), user_id: DEMO, name: 'Demo Loan', type: 'loan', balance: 300 })
    t.simplefin_connections.push({ user_id: DEMO, access_url: accessUrl.href, last_synced_at: null })
  }
  const demoRows = (table) => world.db.tables[table].filter((r) => r.user_id === DEMO && r.date === today())
  const demoSaved = () => near(demoRows('net_worth_snapshots')[0]?.net_worth, 800) && demoRows('account_snapshots').length === 2 && demoRows('holding_snapshots').length === 3
  const demoEmpty = () => ['net_worth_snapshots', 'account_snapshots', 'holding_snapshots'].every((table) => demoRows(table).length === 0)
  const realSnapshots = () => Object.fromEntries(Object.entries(saved({ snapshots: true })).filter(([k]) => k.endsWith('_snapshots')).map(([k, rows]) => [k, rows.filter((r) => !r.includes(DEMO))]))
  const runEnded = () => world.db.tables.snapshot_runs.length === 1 && world.db.tables.snapshot_runs[0].finished_at != null

  reset(); await run('new nightly')
  const expected = realSnapshots()
  check('the real user has snapshots to compare with', Object.values(expected).every((rows) => rows.length > 0))

  reset(); addDemo()
  let r = await run('new nightly')
  check('demo gets net worth, account and holding snapshots for today', demoSaved() && r.processed === 2 && r.skipped === 0, JSON.stringify(r))
  check('demo holdings are valued at the live quote', demoRows('holding_snapshots').every((s) => s.price === 50))
  check('SimpleFIN is called for the real user only', world.sfCalls === 1 && world.db.tables.simplefin_connections[1].last_synced_at === null)
  check('the real user is processed before the demo', isDeepStrictEqual(r.results.map((x) => x.uid), [USER, DEMO]))
  same('the real user gets the same snapshots as without the demo', realSnapshots(), expected)

  denoEnv.DEMO_USER_ID = ''
  reset(); addDemo()
  r = await run('new nightly')
  denoEnv.DEMO_USER_ID = DEMO
  check('same without the DEMO_USER_ID secret, found by email', demoSaved() && world.sfCalls === 1 && r.results.at(-1).uid === DEMO)

  // Moves the clock while the real user's snapshot is written, so the demo starts late in the run
  for (const [left, skipped] of [[25, 0], [19, 1]]) {
    reset(); addDemo()
    world.db.failWhen = ({ op, table, rows }) => {
      if (op === 'upsert' && table === 'net_worth_snapshots' && rows[0].user_id === USER) clockOffset += (135 - left) * 1000
      return null
    }
    r = await run('new nightly')
    check(`${left}s left: demo is ${skipped ? 'skipped and counted' : 'saved'}`, r.skipped === skipped && r.failed === 0 && (skipped ? demoEmpty() : demoSaved()), JSON.stringify(r))
    same(`${left}s left: real user still saved`, realSnapshots(), expected)
    check(`${left}s left: the run records its end`, runEnded() && world.db.tables.snapshot_runs[0].skipped === skipped)
  }
  world.db.failWhen = null
  r = await RUN['new nightly']()
  check('the retry picks up the skipped demo', demoSaved() && r.processed === 2 && r.skipped === 0)

  const failures = {
    'accounts not read': ({ op, table, url }) => (op === 'select' && table === 'accounts' && url.searchParams.get('user_id') === `eq.${DEMO}` ? '57014' : null),
    'net worth not saved': ({ op, table, rows }) => (op === 'upsert' && table === 'net_worth_snapshots' && rows[0].user_id === DEMO ? '57014' : null),
  }
  for (const [label, failWhen] of Object.entries(failures)) {
    reset(); addDemo()
    world.db.failWhen = failWhen
    r = await run('new nightly')
    check(`demo ${label}: counted as failed, the run records its end`, demoEmpty() && r.processed === 1 && r.failed === 1 && runEnded(), JSON.stringify(r))
    same(`demo ${label}: real user still saved`, realSnapshots(), expected)
  }
})

await section('Safety', async () => {
  check('no call left this script', world.refused.length === 0, world.refused.join())
  const source = readFileSync(join(REPO, 'supabase/functions/_shared/simplefin-sync.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '')
  check('shared file has no imports and nothing specific to Node or Deno', !/^\s*import\s|\bimport\(|\brequire\(|\bDeno\.|\bprocess\.|\bBuffer\b/m.test(source))
})

// --------------------------------------------------------------------------- report

let failedChecks = 0
for (const [title, list] of results) {
  const bad = list.filter((c) => !c.ok)
  failedChecks += bad.length
  realConsole.log(`${bad.length ? 'FAIL' : 'PASS'}  ${title}  (${list.length - bad.length}/${list.length})`)
  for (const c of process.argv.includes('--all') ? list : bad) realConsole.log(`      ${c.ok ? 'ok  ' : 'FAIL'} ${c.label}${c.ok || !c.detail ? '' : `\n        ${c.detail}`}`)
}
process.exit(failedChecks ? 1 : 0)
