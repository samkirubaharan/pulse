// GET /api/health — liveness for load balancers. Says which mode is running
// and, in hosted mode, whether its settings are complete (names only, never
// values).
import { NextResponse } from 'next/server';
import { readHostedConfig } from '@/lib/hosted/core';
import { pulseMode } from '@/lib/hosted/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const mode = pulseMode();
  if (mode === 'self-hosted') return NextResponse.json({ ok: true, mode });
  const r = readHostedConfig(process.env);
  return NextResponse.json(
    r.ok ? { ok: true, mode } : { ok: false, mode, missing: r.missing, problems: r.problems },
    { status: r.ok ? 200 : 500 },
  );
}
