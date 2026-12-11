// POST /api/account/sites/[id]/keys — { label? } makes a new ingest key for a
// site (owner only). The full key is in this response only.
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { accountUser, isResponse, json, roleOn } from '@/lib/hosted/context';
import { createIngestKey, listIngestKeys } from '@/lib/hosted/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_LIVE_KEYS = 10;
const Schema = z.object({ label: z.string().max(60).optional().nullable() });

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const user = await accountUser(req, { write: true });
  if (isResponse(user)) return user;
  const role = await roleOn(user, params.id, true);
  if (isResponse(role)) return role;
  const parsed = Schema.safeParse((await req.json().catch(() => ({}))) ?? {});
  if (!parsed.success) return json(400, { error: 'validation' });
  const live = (await listIngestKeys(params.id)).filter((k) => !k.revoked_at).length;
  if (live >= MAX_LIVE_KEYS) return json(409, { error: 'too-many-keys' });
  const label = parsed.data.label?.trim() || null;
  const { key, row } = await createIngestKey(params.id, label);
  return NextResponse.json({ ok: true, key: row, ingest_key: key });
}
