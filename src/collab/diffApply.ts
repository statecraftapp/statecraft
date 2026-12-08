// Moved to `convex/lib/textDiff.ts` so the MCP write path (`convex/mcpWrite.ts`)
// edits state code exactly the way the editor does. Re-exported here for
// existing importers.
export { applyTextDiff } from '../../convex/lib/textDiff'
