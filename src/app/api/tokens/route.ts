import { NextResponse } from 'next/server'

export async function GET() {
  return NextResponse.json({
    tokensUsed: 0,
    tokenLimit: 100000,
    tier: 'free',
    resetAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  })
}