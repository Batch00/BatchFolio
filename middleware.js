import { createServerClient } from '@supabase/ssr'
import { isAuthRetryableFetchError } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'
import { sessionSafeFetch } from '@/lib/session-fetch'

// supabase-js retries a failed refresh for up to 30 seconds. Stop waiting well
// before the hosting limit for middleware.
const SESSION_CHECK_TIMEOUT_MS = 5000

export async function middleware(request) {
  const { pathname } = request.nextUrl
  if (
    pathname.startsWith('/set-password') ||
    pathname.startsWith('/auth/callback')
  ) {
    return NextResponse.next()
  }

  let supabaseResponse = NextResponse.next({ request })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    {
      db: { schema: 'batchfolio' },
      global: { fetch: sessionSafeFetch },
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value, options }) =>
            request.cookies.set(name, value, options),
          )
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options),
          )
        },
      },
    },
  )

  // Refresh session if expired. null means the check timed out
  const check = await Promise.race([
    supabase.auth.getUser(),
    new Promise((resolve) => setTimeout(() => resolve(null), SESSION_CHECK_TIMEOUT_MS)),
  ])

  // Carry any refreshed or deleted auth cookies onto another response so they are not lost
  function withAuthCookies(response) {
    supabaseResponse.cookies.getAll().forEach((cookie) => response.cookies.set(cookie))
    return response
  }

  function redirectTo(path) {
    return withAuthCookies(NextResponse.redirect(new URL(path, request.url)))
  }

  // A temporary error is not a sign-out, so never send it to the login page
  if (!check || isAuthRetryableFetchError(check.error)) {
    // Fetches get a plain 503, which makes Next.js reload the page in full
    if (request.headers.get('sec-fetch-dest') === 'empty') {
      return withAuthCookies(NextResponse.json({ error: "Can't connect, try again" }, { status: 503 }))
    }
    return withAuthCookies(NextResponse.rewrite(new URL('/cant-connect', request.url)))
  }

  const { user } = check.data

  if (!user && !pathname.startsWith('/login')) {
    return redirectTo('/login')
  }

  if (user && pathname.startsWith('/login')) {
    return redirectTo('/')
  }

  return supabaseResponse
}

export const config = {
  matcher: ['/((?!api|_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)'],
}
