// Moved to `backend/lib/textDiff.ts` so the MCP write path (`backend/mcpWrite.ts`)
// edits state code exactly the way the editor does. Re-exported here for
// existing importers.
export { applyTextDiff } from '../../backend/lib/textDiff'
