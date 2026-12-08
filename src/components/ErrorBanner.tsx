import type { AppErrorAction, TranslatedError } from '../utils/errorMessages';
import { Button, Callout, IconButton, Row } from '../ui';

interface ErrorBannerProps {
  error: TranslatedError | null;
  onDismiss?: () => void;
  onAction?: (kind: AppErrorAction) => void;
  // Hide the dismiss "x" — useful for permanent banners that re-fire on retry.
  hideDismiss?: boolean;
  // Override compact rendering for tight layouts (e.g., dialog footers).
  // Accepted for existing callers; the notice is always the compact Callout.
  compact?: boolean;
}

function defaultActionHandler(kind: AppErrorAction) {
  switch (kind) {
    case 'sign-in':
      window.location.assign('/');
      return;
    case 'reconnect-github':
      // The Integrations page, not the `/account/github-installed` dispatcher.
      // That route expects a `state` return-path from GitHub's install redirect
      // and, called with none, silently fell through to /account/profile — which
      // hasn't listed installs since they moved (issue #208 Phase 2).
      window.location.assign('/account/integrations');
      return;
    case 'add-byo-key':
      window.location.assign('/account/integrations');
      return;
    case 'reload':
      window.location.reload();
      return;
  }
}

export function ErrorBanner({
  error,
  onDismiss,
  onAction,
  hideDismiss,
}: ErrorBannerProps) {
  if (!error) return null;

  const handleAction = () => {
    if (!error.action) return;
    if (onAction) onAction(error.action.kind);
    else defaultActionHandler(error.action.kind);
  };

  const showDismiss = !!onDismiss && !hideDismiss && error.dismissable !== false;

  return (
    <Callout
      tone="error"
      size="sm"
      title={error.title}
      note={error.message}
      actions={
        error.action || showDismiss ? (
          <Row gap={2}>
            {error.action && (
              <Button size="sm" onClick={handleAction}>
                {error.action.label}
              </Button>
            )}
            {showDismiss && (
              <IconButton label="Dismiss error" size="sm" tone="danger" onClick={onDismiss}>
                ×
              </IconButton>
            )}
          </Row>
        ) : undefined
      }
    />
  );
}
