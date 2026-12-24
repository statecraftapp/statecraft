import { useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';

// Whether this server can import from Figma (`backend/lib/figmaAccess.ts`).
//
// Three-state on purpose: `undefined` while the query is in flight. Every call
// site must render *nothing* in that state rather than defaulting to visible —
// a Figma button that flashes in and then disappears is worse than one that
// arrives a beat late, and the server-side gate would reject the click anyway.
export function useFigmaAccess(): boolean | undefined {
  return useQuery(api.figma.getFigmaAccess, {});
}
