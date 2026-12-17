'use client';

// Filter state — shared across Observe / Alerts / Debug / Verify via URL
// query params (?journey=<id>&flow=<health flow>) so a filtered view survives
// navigation. Journey is what the user came to do (nearest KB doc); flow is
// how healthy the run was.
//
// Using URL state rather than a context/provider keeps every tab's "copy this
// link" link honest, and avoids a hydration flash.
import { useRouter, useSearchParams, usePathname } from 'next/navigation';
import { useCallback } from 'react';
import type { Flow } from './types';
import { FLOW_ORDER, isFlow } from './flows';
import { ALL_JOURNEYS, isJourneyId, journeyLabel } from './journeys';

export function useFlow(): [Flow, (f: Flow) => void] {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const raw = sp.get('flow');
  const current: Flow = isFlow(raw) ? (raw as Flow) : 'all';
  const setFlow = useCallback(
    (f: Flow) => {
      const next = new URLSearchParams(sp.toString());
      if (f === 'all') next.delete('flow');
      else next.set('flow', f);
      const qs = next.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname);
    },
    [router, pathname, sp],
  );
  return [current, setFlow];
}

export function useJourney(): [string, (j: string) => void] {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const raw = sp.get('journey');
  const current = isJourneyId(raw) ? raw : ALL_JOURNEYS;
  const setJourney = useCallback(
    (j: string) => {
      const next = new URLSearchParams(sp.toString());
      if (j === ALL_JOURNEYS) next.delete('journey');
      else next.set('journey', j);
      const qs = next.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname);
    },
    [router, pathname, sp],
  );
  return [current, setJourney];
}

export function flowQuery(f: Flow): string {
  return f === 'all' ? '' : `?flow=${encodeURIComponent(f)}`;
}

/** Add the current slice to a query string builder. */
export function applySlice(qs: URLSearchParams, flow: Flow, journey: string): URLSearchParams {
  if (flow !== 'all') qs.set('flow', flow);
  if (journey !== ALL_JOURNEYS) qs.set('journey', journey);
  return qs;
}

/** "Registration and passes · Drift", or null when unfiltered. */
export function sliceLabel(flowLabel: string | null, journey: string): string | null {
  const parts = [journey !== ALL_JOURNEYS ? journeyLabel(journey) : null, flowLabel].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

export { FLOW_ORDER, isFlow };
