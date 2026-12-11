import { createHash } from 'node:crypto';

// Short, stable fingerprints for the things a developer changes on purpose:
// the system prompt, the tool schemas, the knowledge base. The agent stamps
// them on every llm_call span so the dashboard can mark the moment one of
// them changed, and tell a drift you caused from a drift you didn't.

/** JSON with object keys sorted, so the same value always hashes the same. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'undefined';
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

/** First 10 hex chars of the SHA-256 of a value (strings hash as-is). */
export function shortHash(value: unknown): string {
  const text = typeof value === 'string' ? value : stableStringify(value);
  return createHash('sha256').update(text).digest('hex').slice(0, 10);
}
