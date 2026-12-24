import type { IconName } from '../../ui';

// Plain-language lines for the tool calls agents record in their transcripts.
// The worker writes each call as JSON (`{ tool, input, ... }`); see
// services/journey-worker/src/tools.ts and dsImport/tools.ts. A tool this file
// does not know falls back to its own name: guessing at a summary would put
// words in the agent's mouth.

export interface ToolSummary {
  summary: string;
  icon: IconName;
}

type Json = Record<string, unknown>;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function proposedConfigLine(input: Json): string {
  const parts: string[] = [];
  const entry = str(input.entry) ?? (str(input.entrySource) ? 'generated entry' : undefined);
  if (entry) parts.push(`entry ${entry}`);
  if (str(input.framework)) parts.push(input.framework === 'vue' ? 'Vue' : 'React');
  const tw = input.tailwind as Json | undefined;
  const twMode = tw && typeof tw === 'object' ? str((tw.build as Json | undefined)?.mode ?? tw.mode) : str(input.tailwindMode);
  if (twMode && twMode !== 'none') parts.push(`Tailwind ${twMode}`);
  if (str(input.packageManager)) parts.push(String(input.packageManager));
  return parts.length > 0 ? `Proposed config: ${parts.join(', ')}` : 'Proposed config';
}

/** Summarise one `tool_use` turn's JSON content. Returns null when it is not tool JSON. */
export function summariseTool(content: string): ToolSummary | null {
  let parsed: Json;
  try {
    const v = JSON.parse(content);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    parsed = v as Json;
  } catch {
    return null;
  }
  const tool = str(parsed.tool);
  if (!tool) return null;
  const input = (parsed.input && typeof parsed.input === 'object' ? parsed.input : {}) as Json;

  switch (tool) {
    case 'read_file': {
      const path = str(input.path);
      return { summary: path ? `Read ${path}` : 'Read a file', icon: 'fileCode' };
    }
    case 'read_package_json':
      return { summary: `Read ${str(input.path) ?? 'package.json'}`, icon: 'fileCode' };
    case 'list_files': {
      const pattern = str(input.pattern) ?? str(input.path);
      return { summary: pattern ? `Listed ${pattern}` : 'Listed files', icon: 'folder' };
    }
    case 'grep': {
      const pattern = str(input.pattern);
      return { summary: pattern ? `Searched for ${pattern}` : 'Searched the code', icon: 'fileCode' };
    }
    case 'propose_config':
      return { summary: proposedConfigLine(input), icon: 'package' };
    case 'propose_components': {
      const count = num(parsed.count);
      const included = num(parsed.included);
      if (count === undefined) return { summary: 'Listed components', icon: 'package' };
      return {
        summary: included !== undefined && included !== count
          ? `Listed ${count} components, ${included} included`
          : `Listed ${count} components`,
        icon: 'package',
      };
    }
    case 'try_build': {
      const ok = parsed.ok === true;
      const err = str(parsed.classifiedError);
      return { summary: ok ? 'Build passed' : err ? `Build failed: ${err}` : 'Build failed', icon: ok ? 'circleCheck' : 'circleX' };
    }
    case 'finalize': {
      const outcome = str(parsed.outcome);
      if (outcome === 'validated') return { summary: 'Manifest validated', icon: 'circleCheck' };
      if (outcome === 'validation_failed') {
        const n = num(parsed.errorCount);
        return { summary: n !== undefined ? `Manifest has ${n} ${n === 1 ? 'error' : 'errors'}` : 'Manifest has errors', icon: 'circleX' };
      }
      return { summary: 'Could not finish yet', icon: 'triangleAlert' };
    }
    case 'propose_journey':
    case 'propose_affected_journey': {
      const name = str(input.name);
      return { summary: name ? `Found journey: ${name}` : 'Found a journey', icon: 'route' };
    }
    case 'commit_state': {
      const name = str(input.name);
      if (parsed.rejected) return { summary: name ? `State rejected: ${name}` : 'State rejected', icon: 'circleX' };
      return { summary: name ? `Committed state: ${name}` : 'Committed a state', icon: 'circleCheck' };
    }
    case 'delete_state': {
      const name = str(input.name) ?? str(input.stateId);
      return { summary: name ? `Deleted state: ${name}` : 'Deleted a state', icon: 'x' };
    }
    case 'commit_transition':
    case 'update_transition': {
      const label = str(input.label) ?? str(input.trigger);
      const verb = tool === 'commit_transition' ? 'Added transition' : 'Changed transition';
      return { summary: label ? `${verb}: ${label}` : verb, icon: 'route' };
    }
    case 'delete_transition':
      return { summary: 'Deleted a transition', icon: 'x' };
    default:
      return { summary: tool, icon: 'terminal' };
  }
}
