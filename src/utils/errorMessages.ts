import { BackendError } from '../../server/runtime/values';
import type {
  AppErrorCode,
  AppErrorData,
  AppErrorAction,
} from '../../backend/lib/appErrors';

export type { AppErrorCode, AppErrorAction };

export type TranslatedError = {
  code: AppErrorCode;
  title: string;
  message: string;
  action?: { label: string; kind: AppErrorAction };
  // Blocking states that a dismiss can only hide rather than resolve. The banner suppresses its dismiss "×" when this is false.
  dismissable?: boolean;
  raw?: unknown;
};

const ACTION_LABELS: Record<AppErrorAction, string> = {
  'sign-in': 'Sign in',
  // Covers every git host, not just GitHub. The action kind predates issue
  // #207, and renaming it would ripple through every `throwAppError` call site
  // for no user-visible gain, so only the label generalizes.
  'reconnect-github': 'Open Integrations',
  'add-byo-key': 'Add Anthropic key',
  reload: 'Reload',
};

function resourceLabel(resource: string | undefined): string {
  if (!resource) return 'resource';
  const map: Record<string, string> = {
    workspace: 'Workspace',
    project: 'Project',
    'design-system': 'Design system',
    'design-system-import': 'Design-system import',
    'journey-import': 'Journey import',
    invite: 'Invite',
    'join-link': 'Join link',
    member: 'Member',
    state: 'State',
    transition: 'Transition',
    snapshot: 'Snapshot',
    comment: 'Comment',
    token: 'Token',
    user: 'User',
    installation: 'GitHub installation',
    'git-connection': 'Git host connection',
  };
  return map[resource] ?? resource[0].toUpperCase() + resource.slice(1);
}

function fromAppErrorData(data: AppErrorData, raw?: unknown): TranslatedError {
  const { code, resource, hint, action } = data;
  const mkAction = (kind: AppErrorAction | undefined): TranslatedError['action'] =>
    kind ? { label: ACTION_LABELS[kind], kind } : undefined;

  switch (code) {
    case 'UNAUTHENTICATED':
      return {
        code,
        title: "You're signed out",
        message: 'Sign back in to continue where you left off.',
        action: mkAction(action ?? 'sign-in'),
        raw,
      };
    case 'FORBIDDEN_MEMBERSHIP':
      return {
        code,
        title: 'No access',
        message: `You are not a member of this ${resource ?? 'workspace'}.`,
        raw,
      };
    case 'FORBIDDEN_ROLE': {
      const role = hint ?? 'higher';
      return {
        code,
        title: 'Higher role required',
        message: `You need the ${role} role to do this. Ask a workspace owner to change your role.`,
        raw,
      };
    }
    case 'NOT_FOUND':
      return {
        code,
        title: `${resourceLabel(resource)} not found`,
        message: 'It may have been deleted or you may have lost access.',
        raw,
      };
    case 'VALIDATION': {
      const fallback = hint
        ? `Check the input (${hint}).`
        : 'One of the values is missing or invalid.';
      return {
        code,
        title: 'Check your input',
        message: data.message ?? fallback,
        raw,
      };
    }
    case 'CONFLICT': {
      const map: Record<string, { title: string; message: string }> = {
        'already-used': {
          title: 'Invite already used',
          message: 'Ask the workspace owner to send a new one.',
        },
        'self-remove': {
          title: "Cannot remove yourself",
          message: 'Use "Leave workspace" to remove yourself instead.',
        },
        'only-owner': {
          title: "Cannot remove the only owner",
          message: 'Promote another member to owner first.',
        },
        'only-owner-demote': {
          title: "Cannot demote the only owner",
          message: 'Promote another member to owner first.',
        },
        'only-owner-shared': {
          title: 'Make someone else an owner first',
          message: data.message ?? 'You are the only owner of a workspace other people use.',
        },
        'server-owner': {
          title: 'You are the server owner',
          message: 'Hand over ownership to someone else on the Server setup page before you delete your account.',
        },
        'only-owner-leave': {
          title: "You're the only owner",
          message: 'Transfer ownership to another member, or delete the workspace.',
        },
      };
      const entry = (hint && map[hint]) || {
        title: 'Conflict',
        message: data.message ?? "That action cannot be completed in the current state.",
      };
      return { code, ...entry, raw };
    }
    case 'RATE_LIMIT':
      return {
        code,
        title: 'Slow down',
        message: 'You’re doing that too often. Try again in a moment.',
        raw,
      };
    case 'TOKEN_INVALID':
      return {
        code,
        title: 'Token rejected',
        message: hint
          ? `The token doesn’t have the required scope (${hint}).`
          : 'That token isn’t recognized or has been revoked.',
        raw,
      };
    case 'EXTERNAL_SERVICE':
      return {
        code,
        title: 'External service unavailable',
        message:
          data.message ??
          'An upstream service didn’t respond as expected. Try again in a minute.',
        action: mkAction(action),
        raw,
      };
    case 'PRECONDITION':
      return {
        code,
        title: 'Setup needed',
        message: data.message ?? 'Some setup is needed before this can run.',
        action: mkAction(action),
        raw,
      };
    case 'INTERNAL':
    default:
      return {
        code: 'INTERNAL',
        title: 'Something went wrong',
        message: data.message ?? 'Please try again.',
        raw,
      };
  }
}

// Substring fallback for the un-migrated tail of plain `throw new Error()`
// calls. Maps the known message strings to a friendly TranslatedError so the
// UI never has to render raw backend text. Order matters: more specific
// matches come first.
/**
 * `generic` turns on the patterns that match any text, such as
 * "<words> not found". They are for Backend's own messages. A local server's
 * text is written for people, and those patterns would replace it: "Claude
 * Code CLI executable was not found…" became a "not found" message that lost
 * the install instruction.
 */
function fromLegacyMessage(message: string, raw: unknown, generic = true): TranslatedError | null {
  if (/Not authenticated/i.test(message)) {
    return fromAppErrorData({ code: 'UNAUTHENTICATED', action: 'sign-in' }, raw);
  }
  if (/Not a member of this workspace/i.test(message)) {
    return fromAppErrorData(
      { code: 'FORBIDDEN_MEMBERSHIP', resource: 'workspace' },
      raw,
    );
  }
  const roleMatch = /Requires (owner|editor|viewer) role/i.exec(message);
  if (roleMatch) {
    return fromAppErrorData({ code: 'FORBIDDEN_ROLE', hint: roleMatch[1] }, raw);
  }
  if (/Invite already used/i.test(message)) {
    return fromAppErrorData(
      { code: 'CONFLICT', resource: 'invite', hint: 'already-used' },
      raw,
    );
  }
  if (/Cannot remove the only owner/i.test(message)) {
    return fromAppErrorData(
      { code: 'CONFLICT', resource: 'member', hint: 'only-owner' },
      raw,
    );
  }
  if (/Cannot demote the only owner/i.test(message)) {
    return fromAppErrorData(
      { code: 'CONFLICT', resource: 'member', hint: 'only-owner-demote' },
      raw,
    );
  }
  if (/only owner/i.test(message)) {
    return fromAppErrorData(
      { code: 'CONFLICT', resource: 'workspace', hint: 'only-owner-leave' },
      raw,
    );
  }
  if (/Token .*not recognized|Invalid token|Token lacks/i.test(message)) {
    return fromAppErrorData({ code: 'TOKEN_INVALID' }, raw);
  }
  if (!generic) return null;
  const notFoundMatch = /(\w[\w\s-]*?) not found/i.exec(message);
  if (notFoundMatch) {
    const noun = notFoundMatch[1].trim().toLowerCase();
    const resource = noun.replace(/\s+/g, '-');
    return fromAppErrorData({ code: 'NOT_FOUND', resource }, raw);
  }
  if (/cannot be empty|is too long|invalid|must be/i.test(message)) {
    return fromAppErrorData({ code: 'VALIDATION', message }, raw);
  }
  return null;
}

function isAppErrorData(value: unknown): value is AppErrorData {
  if (!value || typeof value !== 'object') return false;
  const v = value as { code?: unknown };
  return typeof v.code === 'string';
}

export function translateError(err: unknown, fallback?: string): TranslatedError {
  if (err instanceof BackendError) {
    const data: unknown = err.data;
    if (isAppErrorData(data)) return fromAppErrorData(data, err);
    if (typeof data === 'string') {
      const legacy = fromLegacyMessage(data, err);
      if (legacy) return legacy;
    }
  }
  if (err instanceof Error) {
    const legacy = fromLegacyMessage(err.message, err);
    if (legacy) return legacy;
  }
  return {
    code: 'INTERNAL',
    title: 'Something went wrong',
    message: fallback ?? 'Please try again.',
    raw: err,
  };
}

/**
 * An error from this computer's own Statecraft server or desktop app, such as
 * a coding agent that could not start. That server writes its error text for
 * people to read, so show it under `title` in place of a general message.
 */
export function translateLocalError(err: unknown, title: string): TranslatedError {
  if (err instanceof BackendError) {
    const translated = translateError(err);
    if (translated.code !== 'INTERNAL') return translated;
  }
  const text = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  // Only the exact messages Backend sends, such as "Not authenticated".
  const known = fromLegacyMessage(text, err, false);
  if (known) return known;
  return { code: 'INTERNAL', title, message: text.trim() || 'Try again.', raw: err };
}
