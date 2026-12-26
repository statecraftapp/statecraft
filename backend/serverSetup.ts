// Server setup (`/server`): the checklist a team server's admin uses to see what
// is set up and what is missing.
//
// Settings come from the container's environment, which the launcher copies
// onto this deployment at every start. So this page reads them and never
// changes them, and never returns a secret's value: only whether it is set.
//
// Checks that only the launcher can run (can the server reach its own
// addresses, does SMTP connect, are the worker and relay running) arrive as a
// report from the launcher. "Check again" asks the launcher for a new one.
import { internalMutation, internalQuery, mutation, query, type QueryCtx } from './_generated/server';
import { auth } from './auth';
import { throwAppError } from './lib/appErrors';
import { adminEmails, isServerAdmin, serverOwnerId } from './lib/serverAdmin';
import { serverSetupReport } from './schema';
import { githubApiUrl, githubWebUrl, gitlabUrl } from './lib/providerUrls';
import { bundleByteLimits, commentNotifyLimits, imageUploadLimits } from './lib/operatorLimits';

// Every setting the page reports on. Keep in step with OPERATOR_ENV in
// scripts/local/stack.mjs.
const SETTINGS = [
  'SIGN_UP_EMAILS',
  'ADMIN_EMAILS',
  'ANTHROPIC_API_KEY',
  'LLM_PROVIDER',
  'LLM_MODEL',
  'LLM_BASE_URL',
  'OPENAI_API_KEY',
  'OPENROUTER_API_KEY',
  'OLLAMA_BASE_URL',
  'EMAIL_FROM',
  'SMTP_URL',
  'MAILERSEND_API_KEY',
  'MAILERSEND_FROM',
  'AUTH_GITHUB_ID',
  'AUTH_GITHUB_SECRET',
  'AUTH_GOOGLE_ID',
  'AUTH_GOOGLE_SECRET',
  'GITHUB_APP_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_WEBHOOK_SECRET',
  'GITHUB_APP_CLIENT_ID',
  'GITHUB_APP_CLIENT_SECRET',
  'GITLAB_OAUTH_CLIENT_ID',
  'GITLAB_OAUTH_CLIENT_SECRET',
  'GITLAB_URL',
  'GITHUB_URL',
  'GITHUB_API_URL',
  'FIGMA_CLIENT_ID',
  'FIGMA_CLIENT_SECRET',
  'STATECRAFT_ALLOW_PRIVATE_HOSTS',
  'STATECRAFT_BLOCK_PRIVATE_HOSTS',
  'STATECRAFT_EXTERNAL_BUILD_RUNNER',
  'STATECRAFT_BUILD_MAX_MEMORY_MB',
  'STATECRAFT_BUILD_MAX_CPU_SECONDS',
  'STATECRAFT_BUILD_MAX_FILE_MB',
  'STATECRAFT_BUILD_MAX_PROCS',
  'STATECRAFT_IMAGE_UPLOADS_PER_HOUR',
  'STATECRAFT_IMAGE_UPLOADS_PER_DAY',
  'STATECRAFT_COMMENT_NOTIFICATIONS_PER_HOUR',
  'STATECRAFT_COMMENT_NOTIFICATIONS_PER_DAY',
  'STATECRAFT_BUNDLE_JS_MAX_MB',
  'STATECRAFT_BUNDLE_CSS_MAX_MB',
  'STATECRAFT_BUNDLE_TOTAL_MAX_MB',
] as const;

const env = (name: string) => process.env[name]?.trim() || undefined;

function positiveIntEnv(name: string): number | null {
  const raw = env(name);
  if (!raw) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function serverLlmSummary(): {
  provider: 'anthropic' | 'openai' | 'openrouter' | 'ollama';
  model: string;
  baseUrl: string;
  configured: boolean;
} {
  const explicit = env('LLM_PROVIDER')?.toLowerCase();
  const provider: 'anthropic' | 'openai' | 'openrouter' | 'ollama' =
    explicit === 'openai' || explicit === 'openrouter' || explicit === 'ollama' || explicit === 'anthropic'
      ? explicit
      : env('ANTHROPIC_API_KEY')
        ? 'anthropic'
        : env('OPENROUTER_API_KEY')
          ? 'openrouter'
          : env('OPENAI_API_KEY') || env('OPENAI_BASE_URL')
            ? 'openai'
            : env('OLLAMA_BASE_URL') || env('OLLAMA_MODEL')
              ? 'ollama'
              : 'anthropic';

  if (provider === 'openai') {
    return {
      provider,
      model: env('LLM_MODEL') ?? env('OPENAI_MODEL') ?? 'gpt-4.1',
      baseUrl: env('OPENAI_BASE_URL') ?? env('LLM_BASE_URL') ?? 'https://api.openai.com/v1',
      configured: Boolean(env('OPENAI_API_KEY') || env('LLM_API_KEY')),
    };
  }
  if (provider === 'openrouter') {
    return {
      provider,
      model: env('LLM_MODEL') ?? env('OPENROUTER_MODEL') ?? 'anthropic/claude-sonnet-4',
      baseUrl: env('OPENROUTER_BASE_URL') ?? env('LLM_BASE_URL') ?? 'https://openrouter.ai/api/v1',
      configured: Boolean(env('OPENROUTER_API_KEY') || env('LLM_API_KEY')),
    };
  }
  if (provider === 'ollama') {
    return {
      provider,
      model: env('LLM_MODEL') ?? env('OLLAMA_MODEL') ?? 'qwen2.5-coder:32b',
      baseUrl: env('OLLAMA_BASE_URL') ?? env('LLM_BASE_URL') ?? 'http://127.0.0.1:11434/v1',
      configured: true,
    };
  }
  return {
    provider: 'anthropic',
    model: env('LLM_MODEL') ?? env('ANTHROPIC_MODEL') ?? 'claude-opus-5-5',
    baseUrl: env('LLM_BASE_URL') ?? 'https://api.anthropic.com',
    configured: Boolean(env('ANTHROPIC_API_KEY') || env('LLM_API_KEY')),
  };
}

// The host of SMTP_URL, without the user name or password in it.
function smtpHost(): string | undefined {
  const raw = env('SMTP_URL');
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.port ? `${url.hostname}:${url.port}` : url.hostname;
  } catch {
    return 'not a valid URL';
  }
}

async function singleton(ctx: QueryCtx) {
  return await ctx.db.query('serverSetup').first();
}

async function requireAdmin(ctx: QueryCtx) {
  const userId = await auth.getUserId(ctx);
  if (!userId) throwAppError('UNAUTHENTICATED');
  if (!(await isServerAdmin(ctx, userId))) {
    throwAppError('FORBIDDEN_ROLE', { message: 'Only server admins can do this.' });
  }
  return userId;
}

/**
 * The signed-in person's place on the server, for the menu, the redirect and
 * Profile. `mustHandOver`: they are the server owner and other people have
 * accounts, so they cannot delete their account yet.
 */
export const viewer = query({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId || !(await isServerAdmin(ctx, userId))) {
      return { isAdmin: false, setupVisited: true, mustHandOver: false };
    }
    const row = await singleton(ctx);
    const isOwner = (await serverOwnerId(ctx)) === userId;
    const others = isOwner && (await ctx.db.query('users').take(2)).length > 1;
    return { isAdmin: true, setupVisited: row?.setupVisitedAt !== undefined, mustHandOver: others };
  },
});

/** Everything the setup page shows. Server admins only. */
export const status = query({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId || !(await isServerAdmin(ctx, userId))) return null;
    const row = await singleton(ctx);
    const set = Object.fromEntries(
      SETTINGS.map((name) => [
        name,
        name === 'STATECRAFT_BLOCK_PRIVATE_HOSTS' || name === 'STATECRAFT_ALLOW_PRIVATE_HOSTS'
          ? env(name) === 'true'
          : Boolean(env(name)),
      ]),
    ) as Record<(typeof SETTINGS)[number], boolean>;
    const listed = adminEmails();
    return {
      editorUrl: env('APP_URL') ?? null,
      canvasUrl: env('DS_ASSET_BASE_URL') ?? null,
      set,
      // Values that are not secret, shown so the admin can check them.
      shown: {
        signUpEmails: env('SIGN_UP_EMAILS') ?? null,
        adminEmails: listed,
        emailFrom: env('EMAIL_FROM') ?? env('MAILERSEND_FROM') ?? null,
        smtpHost: smtpHost() ?? null,
        githubAppSlug: env('GITHUB_APP_SLUG') ?? null,
        githubUrl: githubWebUrl(),
        githubApiUrl: githubApiUrl(),
        gitlabUrl: gitlabUrl(),
        // The limits in force, with defaults filled in. See lib/operatorLimits.ts.
        imageUploads: imageUploadLimits(),
        commentNotifications: commentNotifyLimits(),
        bundleCaps: bundleByteLimits(),
        llm: serverLlmSummary(),
        buildRunner: {
          external:
            env('STATECRAFT_EXTERNAL_BUILD_RUNNER') === '1' ||
            env('STATECRAFT_EXTERNAL_BUILD_RUNNER') === 'true',
          maxMemoryMb: positiveIntEnv('STATECRAFT_BUILD_MAX_MEMORY_MB'),
          maxCpuSeconds: positiveIntEnv('STATECRAFT_BUILD_MAX_CPU_SECONDS'),
          maxFileSizeMb: positiveIntEnv('STATECRAFT_BUILD_MAX_FILE_MB'),
          maxProcesses: positiveIntEnv('STATECRAFT_BUILD_MAX_PROCS'),
        },
      },
      adminBecause: (await serverOwnerId(ctx)) === userId ? ('owner' as const) : ('listed' as const),
      report: row?.report ?? null,
      recheckRequestedAt: row?.recheckRequestedAt ?? null,
    };
  },
});

/** "Check again". The launcher sees the new time within a few seconds. */
export const requestRecheck = mutation({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const row = await singleton(ctx);
    const now = Date.now();
    if (row) await ctx.db.patch(row._id, { recheckRequestedAt: now });
    else await ctx.db.insert('serverSetup', { recheckRequestedAt: now });
  },
});

export const markVisited = mutation({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const row = await singleton(ctx);
    if (row?.setupVisitedAt !== undefined) return;
    if (row) await ctx.db.patch(row._id, { setupVisitedAt: Date.now() });
    else await ctx.db.insert('serverSetup', { setupVisitedAt: Date.now() });
  },
});

// --- Called by the launcher with its admin key ------------------------------

export const report = internalMutation({
  args: { report: serverSetupReport },
  handler: async (ctx, { report }) => {
    const row = await singleton(ctx);
    if (row) await ctx.db.patch(row._id, { report });
    else await ctx.db.insert('serverSetup', { report });
  },
});

export const recheckRequestedAt = internalQuery({
  args: {},
  handler: async (ctx) => (await singleton(ctx))?.recheckRequestedAt ?? 0,
});
