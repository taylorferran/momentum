import { NextResponse } from 'next/server'
import { env } from '@/lib/server/env'

export const dynamic = 'force-dynamic'
export const GET = () => NextResponse.json({ ok: true, mode: env.mode })
