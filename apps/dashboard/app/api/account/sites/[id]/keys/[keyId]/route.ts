// DELETE /api/account/sites/[id]/keys/[keyId] — revokes an ingest key (owner
// only). Senders using it get 401 from then on.
import { NextRequest, NextResponse } from 'next/server';
import { accountUser, isResponse, json, roleOn } from '@/lib/hosted/context';
import { revokeIngestKey } from '@/lib/hosted/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function DELETE(req: NextRequest, { params }: { params: { id: string; keyId: string } }) {
  const user = await accountUser(req, { write: true });
  if (isResponse(user)) return user;
  const role = await roleOn(user, params.id, true);
  if (isResponse(role)) return role;
  const done = await revokeIngestKey(params.id, params.keyId);
  if (!done) return json(404, { error: 'no-such-key' });
  return NextResponse.json({ ok: true });
}
