// Typed wrapper re-exporting pure-Node ESM `codegen.mjs`.
import { generateBackendBindings as runCodegen } from './codegen.mjs';

export function generateBackendBindings(repoRoot: string): { moduleCount: number } {
  return runCodegen(repoRoot);
}
