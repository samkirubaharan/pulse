// Journeys — what the user came to do, not how the run went.
//
// The flow filter used to offer "Healthy / Drift / Novel / Adversarial /
// Tool-heavy" under the label "User journey". Those are health states, not
// journeys: a developer wants to see "registration questions" or "visa
// questions" and then how healthy each of them is.
//
// A trace's journey is the knowledge-base document its query landed nearest
// to, when the match is good enough to trust. Queries that land below the
// grounding floor are "No KB match" (they are the novel intents), and traces
// with no retrieval at all are "No retrieval". No ML and no new fields: the
// agent already records nearest_doc on every retrieval span.
//
// Pure module with type-only imports, so the tests run on Node's type
// stripping with nothing to install.
import type { PerTrace } from './detectors';

export const JOURNEY_FLOOR = 0.45;
export const NO_MATCH = 'no-match';
export const NO_RETRIEVAL = 'no-retrieval';
export const ALL_JOURNEYS = 'all';

/** "kb/04-registration-and-passes.md" → "registration-and-passes". */
export function journeyIdFromDoc(doc: string): string {
  const base = doc.split('/').pop() ?? doc;
  return (
    base
      .replace(/\.(md|mdx|txt|html?)$/i, '')
      .replace(/^\d+[-_ ]+/, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || NO_MATCH
  );
}

export function journeyOf(t: Pick<PerTrace, 'nearest_doc' | 'nearest_score' | 'retrieval_present'>): string {
  if (!t.retrieval_present && t.nearest_doc == null) return NO_RETRIEVAL;
  if (!t.nearest_doc) return NO_MATCH;
  if (t.nearest_score != null && t.nearest_score < JOURNEY_FLOOR) return NO_MATCH;
  return journeyIdFromDoc(t.nearest_doc);
}

/** "registration-and-passes" → "Registration and passes". */
export function journeyLabel(id: string): string {
  if (id === ALL_JOURNEYS) return 'All journeys';
  if (id === NO_MATCH) return 'No KB match';
  if (id === NO_RETRIEVAL) return 'No retrieval';
  const words = id.split('-').filter(Boolean);
  if (words.length === 0) return id;
  const s = words.join(' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Journey ids are slugs; anything else in a query string is ignored. */
export function isJourneyId(x: string | null | undefined): x is string {
  return !!x && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(x) && x.length <= 80;
}
