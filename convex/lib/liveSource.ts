import { parse } from 'yaml';

/** What a person sees when a design system is not a live one. */
export const NOT_LIVE_SOURCE =
  'This design system is not built from a repository. Its statecraft.yaml must have `source: { live: true }`.';

/** What a person sees when the statecraft.yaml sent with a build or update is not a live one. */
export const SENT_MANIFEST_NOT_LIVE = 'The statecraft.yaml sent with this build must have `source: { live: true }`.';

/**
 * True when a manifest declares a live source, in any YAML style. The rule is
 * the one `src/adapters/yamlSchema.ts` (`SourceInputZ`) applies: `live: true`
 * and no other source type. `yaml_source_kind` in the sync code follows the
 * same rules.
 */
export function yamlIsLiveSource(yaml: string): boolean {
  const source = sourceOf(yaml);
  if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
  const s = source as Record<string, unknown>;
  const types = [s.none === true, s.css === true, s.npm !== undefined, s.host !== undefined, s.live === true];
  return s.live === true && types.filter(Boolean).length === 1;
}

/**
 * The value of the top-level `source:` key. When the whole file is not valid
 * YAML, only the `source:` block is read, so a mistake elsewhere in the file
 * does not change the answer.
 */
function sourceOf(yaml: string): unknown {
  const text = yaml.replace(/^\uFEFF/, '');
  try {
    const doc = parse(text) as { source?: unknown } | null;
    return doc && typeof doc === 'object' ? doc.source : undefined;
  } catch {
    // Read only the block below.
  }
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^source\s*:/.test(line));
  if (start < 0) return undefined;
  // The block ends at the next line that starts at column 0 and is not a
  // comment or a flow collection's closing bracket.
  const length = lines.slice(start + 1).findIndex((line) => /^[^\s#\]}]/.test(line));
  const block = lines.slice(start, length < 0 ? undefined : start + 1 + length).join('\n');
  try {
    return (parse(block) as { source?: unknown } | null)?.source;
  } catch {
    return undefined;
  }
}
