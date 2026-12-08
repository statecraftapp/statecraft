// Moved to `convex/lib/dsScope.ts` so Convex's MCP write path and the worker
// validate state code against one scope parser. Re-exported for the worker's
// existing importers.
export * from '../../../convex/lib/dsScope.js';
