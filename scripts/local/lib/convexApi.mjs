// The handful of admin calls the launcher makes against its own backend.
// These are the same endpoints `npx convex deploy` / `env set` / `run` use;
// calling them directly means a local install needs neither the Convex CLI
// nor the source tree at runtime.
import { readFileSync } from 'node:fs';
import { brotliCompressSync, constants } from 'node:zlib';


function headers(adminKey, extra = {}) {
  return {
    Authorization: `Convex ${adminKey}`,
    'Content-Type': 'application/json',
    'Convex-Client': `npm-cli-1.39.1`,
    ...extra,
  };
}

async function post(url, adminKey, path, body, { compress = false } = {}) {
  const res = await fetch(url + path, {
    method: 'POST',
    headers: headers(adminKey, compress ? { 'Content-Encoding': 'br' } : {}),
    body: compress
      ? brotliCompressSync(JSON.stringify(body), { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
      : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} → ${res.status}: ${text.slice(0, 800)}`);
  return text ? JSON.parse(text) : null;
}

export async function waitForBackend(url, { timeoutMs = 60_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(`${url}/version`);
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`The backend did not start within ${timeoutMs / 1000} s.`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

// Replays a push request recorded at build time by
// `convex deploy --write-push-request` (see scripts/local/build.mjs):
// start_push → wait_for_schema → finish_push, as the CLI does.
export async function pushFunctions(url, adminKey, pushRequestFile) {
  const request = JSON.parse(readFileSync(pushRequestFile, 'utf8'));
  request.adminKey = adminKey;
  request.dryRun = false;
  const start = await post(url, adminKey, '/api/deploy2/start_push', request, { compress: true });
  for (;;) {
    const status = await post(url, adminKey, '/api/deploy2/wait_for_schema', {
      adminKey,
      schemaChange: start.schemaChange,
      timeoutMs: 10_000,
      dryRun: false,
    });
    if (status.type === 'complete') break;
    if (status.type !== 'inProgress') {
      throw new Error(`Deploying functions failed: ${JSON.stringify(status).slice(0, 800)}`);
    }
  }
  await post(url, adminKey, '/api/deploy2/finish_push', { adminKey, startPush: start, dryRun: false }, { compress: true });
}

export async function setEnv(url, adminKey, vars) {
  await post(url, adminKey, '/api/update_environment_variables', {
    changes: Object.entries(vars).map(([name, value]) => ({ name, value })),
  });
}

// Admin keys may call internal functions, which is how the launcher mints the
// worker's service token without exposing a public mutation for it.
export async function runMutation(url, adminKey, path, args) {
  const res = await post(url, adminKey, '/api/mutation', { path, args, format: 'json' });
  if (res?.status !== 'success') throw new Error(`${path}: ${res?.errorMessage ?? JSON.stringify(res)}`);
  return res.value;
}


export async function runQuery(url, adminKey, path, args) {
  const res = await post(url, adminKey, '/api/query', { path, args, format: 'json' });
  if (res?.status !== 'success') throw new Error(`${path}: ${res?.errorMessage ?? JSON.stringify(res)}`);
  return res.value;
}
