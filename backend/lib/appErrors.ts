import { BackendError } from '../../server/runtime/values';

export type AppErrorCode =
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN_MEMBERSHIP'
  | 'FORBIDDEN_ROLE'
  | 'NOT_FOUND'
  | 'VALIDATION'
  | 'CONFLICT'
  | 'RATE_LIMIT'
  | 'TOKEN_INVALID'
  | 'EXTERNAL_SERVICE'
  | 'PRECONDITION'
  | 'INTERNAL';

export type AppErrorAction =
  | 'sign-in'
  | 'reconnect-github'
  | 'add-byo-key'
  | 'reload';

export type AppErrorData = {
  code: AppErrorCode;
  message?: string;
  resource?: string;
  hint?: string;
  action?: AppErrorAction;
  /** For `RATE_LIMIT`: how many the limit allows in its period. */
  limit?: number;
};

export function appError(
  code: AppErrorCode,
  opts: Omit<AppErrorData, 'code'> = {},
): BackendError<AppErrorData> {
  return new BackendError<AppErrorData>({ code, ...opts });
}

export function throwAppError(
  code: AppErrorCode,
  opts: Omit<AppErrorData, 'code'> = {},
): never {
  throw appError(code, opts);
}

export function isAppErrorData(value: unknown): value is AppErrorData {
  if (!value || typeof value !== 'object') return false;
  const v = value as { code?: unknown };
  return typeof v.code === 'string';
}
