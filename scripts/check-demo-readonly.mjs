// Confirms the database refuses writes from the demo account. Run it after
// step 1 of supabase/manual/2026-12-22_demo_read_only.sql:
//   node --env-file=.env.local scripts/check-demo-readonly.mjs
import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

const DEMO_EMAIL = 'demo@batchfolio.app'
const DEMO_USER_ID = '47c88099-a0b4-424e-a056-1ac108cefb48'
const REFUSAL = 'The BatchFolio demo account is read-only.'

const url = process.env.NEXT_PUBLIC_SUPABASE_URL
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
const serviceRoleKey = process.env.SERVICE_ROLE_KEY
if (!url || !anonKey || !serviceRoleKey) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY or SERVICE_ROLE_KEY')
  process.exit(1)
}

const options = {
  db: { schema: 'batchfolio' },
  auth: { autoRefreshToken: false, persistSession: false },
}
const admin = createClient(url, serviceRoleKey, options)
const demo = createClient(url, anonKey, options)

async function main() {
  const { data: link, error: linkError } = await admin.auth.admin.generateLink({
    type: 'magiclink',
    email: DEMO_EMAIL,
  })
  if (linkError) throw linkError
  if (link.user.id !== DEMO_USER_ID) throw new Error('Not the demo user')

  const { error: verifyError } = await demo.auth.verifyOtp({
    token_hash: link.properties.hashed_token,
    type: 'email',
  })
  if (verifyError) throw verifyError

  // Not a real ticker, so it cannot clash with a seeded watchlist row.
  const id = randomUUID()
  const { error } = await demo.from('watchlist').insert({
    id,
    user_id: DEMO_USER_ID,
    ticker: 'DEMO-CHECK',
  })

  // Row level security also refuses with 42501, so the message has to match too.
  if (error?.code === '42501' && error.message === REFUSAL) {
    console.log(`PASS: insert refused with 42501 (${error.message})`)
  } else if (error) {
    process.exitCode = 1
    console.error(`FAIL: insert failed for another reason: ${error.code} ${error.message}`)
  } else {
    process.exitCode = 1
    console.error('FAIL: the demo user was able to insert a watchlist row')
    const { error: deleteError } = await admin.from('watchlist').delete().eq('id', id)
    console.error(
      deleteError ? `Could not delete test row ${id}: ${deleteError.message}` : 'Test row deleted',
    )
  }

  await demo.auth.signOut({ scope: 'local' })
}

main().catch((err) => {
  console.error('FAIL: could not run the check:', err)
  process.exitCode = 1
})
