// PATCH  /api/account/sites/[id] — { name } renames a site (owner only).
// DELETE /api/account/sites/[id] — deletes a site and all of its data (owner only).
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { cleanSiteName } from '@/lib/hosted/core';
import { accountUser, isResponse, json, roleOn } from '@/lib/hosted/context';
import { deleteSite, renameSite } from '@/lib/hosted/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Schema = z.object({ name: z.string() });

export async function PATCH(req: NextRequest, { params }: { params: { id: string } }) {
  const user = await accountUser(req, { write: true });
  if (isResponse(user)) return user;
  const role = await roleOn(user, params.id, true);
  if (isResponse(role)) return role;
  const parsed = Schema.safeParse(await req.json().catch(() => null));
  const name = parsed.success ? cleanSiteName(parsed.data.name) : null;
  if (!name) return json(400, { error: 'name-required' });
  await renameSite(params.id, name);
  return NextResponse.json({ ok: true });
}

export async function DELETE(req: NextRequest, { params }: { params: { id: string } }) {
  const user = await accountUser(req, { write: true });
  if (isResponse(user)) return user;
  const role = await roleOn(user, params.id, true);
  if (isResponse(role)) return role;
  await deleteSite(params.id);
  return NextResponse.json({ ok: true });
}
