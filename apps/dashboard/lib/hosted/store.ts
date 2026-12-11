// Hosted-mode storage: users, sessions, sites, members and ingest keys, in
// the same DuckDB file as the spans. Only hosted mode writes these tables.
import { runParams } from '../db';
import {
  generateIngestKey,
  looksLikeIngestKey,
  newId,
  randomToken,
  sha256Hex,
  SESSION_TTL_MS,
  type GoogleIdentity,
  type Membership,
  type Role,
} from './core';

export interface User {
  id: string;
  email: string;
  name: string | null;
  picture: string | null;
  created_at: string;
}

export interface SiteRow {
  id: string;
  name: string;
  role: Role;
  created_at: string;
}

export interface IngestKeyRow {
  id: string;
  site_id: string;
  display_prefix: string;
  label: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

const iso = (v: unknown): string => {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString();
  return String(v);
};
const isoOrNull = (v: unknown): string | null => (v == null ? null : iso(v));

function rowToUser(r: any): User {
  return {
    id: String(r.id),
    email: String(r.email ?? ''),
    name: r.name == null ? null : String(r.name),
    picture: r.picture == null ? null : String(r.picture),
    created_at: iso(r.created_at),
  };
}

// ---- users ------------------------------------------------------------------

/** Finds the user for a Google account, creating them on first sign-in. */
export async function upsertGoogleUser(g: GoogleIdentity): Promise<User> {
  const found = await runParams(`SELECT * FROM users WHERE google_sub = ?`, [g.sub]);
  if (found[0]) {
    await runParams(
      `UPDATE users SET email = ?, name = ?, picture = ?, last_login_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [g.email, g.name, g.picture, String(found[0].id)],
    );
    return { ...rowToUser(found[0]), email: g.email, name: g.name, picture: g.picture };
  }
  const id = newId('usr');
  await runParams(
    `INSERT INTO users (id, google_sub, email, name, picture, last_login_at)
     VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
    [id, g.sub, g.email, g.name, g.picture],
  );
  const rows = await runParams(`SELECT * FROM users WHERE id = ?`, [id]);
  return rowToUser(rows[0]);
}

// ---- sessions ---------------------------------------------------------------

/** Starts a session and returns the raw token for the cookie. Only its hash is stored. */
export async function createSession(userId: string): Promise<{ token: string; expires: Date }> {
  const token = randomToken(32);
  const expires = new Date(Date.now() + SESSION_TTL_MS);
  await runParams(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, CAST(? AS TIMESTAMP))`,
    [sha256Hex(token), userId, expires.toISOString()],
  );
  return { token, expires };
}

export async function userForSession(token: string | null | undefined): Promise<User | null> {
  if (!token) return null;
  const rows = await runParams(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND (s.expires_at AT TIME ZONE 'UTC') > CURRENT_TIMESTAMP`,
    [sha256Hex(token)],
  );
  return rows[0] ? rowToUser(rows[0]) : null;
}

export async function deleteSession(token: string | null | undefined): Promise<void> {
  if (!token) return;
  await runParams(`DELETE FROM sessions WHERE token_hash = ?`, [sha256Hex(token)]);
}

// ---- sites + members --------------------------------------------------------

export async function membershipsFor(userId: string): Promise<Membership[]> {
  const rows = await runParams(
    `SELECT site_id, role FROM site_members WHERE user_id = ? ORDER BY created_at ASC`,
    [userId],
  );
  return rows.map((r: any) => ({ site_id: String(r.site_id), role: (r.role === 'owner' ? 'owner' : 'member') as Role }));
}

export async function sitesFor(userId: string): Promise<SiteRow[]> {
  const rows = await runParams(
    `SELECT s.id, s.name, s.created_at, m.role
     FROM site_members m JOIN sites s ON s.id = m.site_id
     WHERE m.user_id = ? ORDER BY m.created_at ASC`,
    [userId],
  );
  return rows.map((r: any) => ({
    id: String(r.id),
    name: String(r.name ?? ''),
    role: (r.role === 'owner' ? 'owner' : 'member') as Role,
    created_at: iso(r.created_at),
  }));
}

export async function createSite(userId: string, name: string): Promise<SiteRow> {
  // The app shares one DuckDB connection across requests, so these run as
  // separate statements rather than an explicit transaction. A site row
  // without its owner row is unreachable, which is the safe way to fail.
  const id = newId('site');
  await runParams(`INSERT INTO sites (id, name, created_by) VALUES (?, ?, ?)`, [id, name, userId]);
  await runParams(`INSERT INTO site_members (site_id, user_id, role) VALUES (?, ?, 'owner')`, [id, userId]);
  return { id, name, role: 'owner', created_at: new Date().toISOString() };
}

export async function renameSite(siteId: string, name: string): Promise<void> {
  await runParams(`UPDATE sites SET name = ? WHERE id = ?`, [name, siteId]);
}

/** Removes a site and everything recorded for it. */
export async function deleteSite(siteId: string): Promise<void> {
  // Access goes first (members, then keys), so if a later step fails the
  // leftover rows can't be read or written by anyone.
  for (const table of ['site_members', 'ingest_keys', 'spans', 'alerts', 'evals', 'advisor_notes', 'site_baselines']) {
    await runParams(`DELETE FROM ${table} WHERE site_id = ?`, [siteId]);
  }
  await runParams(`DELETE FROM sites WHERE id = ?`, [siteId]);
}

/**
 * Deletes a user's account: their sessions, their memberships, and every
 * site they own along with that site's data.
 */
export async function deleteUser(userId: string): Promise<void> {
  const owned = (await membershipsFor(userId)).filter((m) => m.role === 'owner');
  for (const m of owned) await deleteSite(m.site_id);
  await runParams(`DELETE FROM site_members WHERE user_id = ?`, [userId]);
  await runParams(`DELETE FROM sessions WHERE user_id = ?`, [userId]);
  await runParams(`DELETE FROM users WHERE id = ?`, [userId]);
}

// ---- ingest keys ------------------------------------------------------------

/** Makes a key for a site. The full key is returned once and never stored. */
export async function createIngestKey(siteId: string, label: string | null): Promise<{ row: IngestKeyRow; key: string }> {
  const { key, hash, displayPrefix } = generateIngestKey();
  const id = newId('key');
  await runParams(
    `INSERT INTO ingest_keys (id, site_id, key_hash, display_prefix, label) VALUES (?, ?, ?, ?, ?)`,
    [id, siteId, hash, displayPrefix, label],
  );
  return {
    key,
    row: {
      id,
      site_id: siteId,
      display_prefix: displayPrefix,
      label,
      created_at: new Date().toISOString(),
      last_used_at: null,
      revoked_at: null,
    },
  };
}

export async function listIngestKeys(siteId: string): Promise<IngestKeyRow[]> {
  const rows = await runParams(
    `SELECT id, site_id, display_prefix, label, created_at, last_used_at, revoked_at
     FROM ingest_keys WHERE site_id = ? ORDER BY created_at DESC`,
    [siteId],
  );
  return rows.map((r: any) => ({
    id: String(r.id),
    site_id: String(r.site_id),
    display_prefix: String(r.display_prefix ?? ''),
    label: r.label == null ? null : String(r.label),
    created_at: iso(r.created_at),
    last_used_at: isoOrNull(r.last_used_at),
    revoked_at: isoOrNull(r.revoked_at),
  }));
}

export async function revokeIngestKey(siteId: string, keyId: string): Promise<boolean> {
  const before = await runParams(
    `SELECT id FROM ingest_keys WHERE id = ? AND site_id = ? AND revoked_at IS NULL`,
    [keyId, siteId],
  );
  if (!before[0]) return false;
  await runParams(`UPDATE ingest_keys SET revoked_at = CURRENT_TIMESTAMP WHERE id = ? AND site_id = ?`, [keyId, siteId]);
  return true;
}

/** The site a live ingest key belongs to, or null. */
export async function siteForIngestKey(key: string): Promise<string | null> {
  if (!looksLikeIngestKey(key)) return null;
  const hash = sha256Hex(key);
  const rows = await runParams(
    `SELECT id, site_id, last_used_at FROM ingest_keys WHERE key_hash = ? AND revoked_at IS NULL`,
    [hash],
  );
  const r = rows[0];
  if (!r) return null;
  // Record use at most once a minute so busy senders don't write on every batch.
  const last = r.last_used_at ? new Date(iso(r.last_used_at)).getTime() : 0;
  if (!Number.isFinite(last) || Date.now() - last > 60_000) {
    await runParams(`UPDATE ingest_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?`, [String(r.id)]);
  }
  return String(r.site_id);
}
