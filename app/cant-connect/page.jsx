'use client'

import { useEffect } from 'react'
import { WifiOff } from 'lucide-react'
import { Button } from '@/components/ui/button'

const RETRY_MS = 5000

// middleware.js shows this at the address the visitor asked for, so a reload
// returns to that page once Supabase answers again.
export default function CantConnectPage() {
  useEffect(() => {
    const timer = setTimeout(() => window.location.reload(), RETRY_MS)
    return () => clearTimeout(timer)
  }, [])

  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-[#0d1117] px-4 text-center">
      <WifiOff className="h-10 w-10 text-[#7d8590]" />
      <h1 className="mt-4 text-xl font-semibold text-[#e6edf3]">Can&apos;t connect</h1>
      <p className="mt-2 mb-6 max-w-xs text-sm text-[#7d8590]">
        You are still signed in. This page tries again every few seconds.
      </p>
      <Button onClick={() => window.location.reload()}>Try again</Button>
    </div>
  )
}
