// Moved to `backend/lib/dsScope.ts` so Backend's MCP write path and the worker
// validate state code against one scope parser. Re-exported for the worker's
// existing importers.
export * from '../../../backend/lib/dsScope.js';
