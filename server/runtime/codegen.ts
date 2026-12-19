// Typed wrapper re-exporting pure-Node ESM `codegen.mjs`.
import { generateConvexBindings as runCodegen } from './codegen.mjs';

export function generateConvexBindings(repoRoot: string): { moduleCount: number } {
  return runCodegen(repoRoot);
}
