import { Component, type ErrorInfo, type ReactNode } from 'react';
import { translateError, type TranslatedError } from '../utils/errorMessages';
import { Button, Card, Row, Stack, Text } from '../ui';

interface AppErrorBoundaryProps {
  children: ReactNode;
  // Optional override for the fallback. Receives the translated error + a
  // reset callback that re-mounts children.
  fallback?: (error: TranslatedError, reset: () => void) => ReactNode;
}

interface AppErrorBoundaryState {
  error: TranslatedError | null;
  stack: string | null;
}

export class AppErrorBoundary extends Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  state: AppErrorBoundaryState = { error: null, stack: null };

  static getDerivedStateFromError(err: unknown): AppErrorBoundaryState {
    return {
      error: translateError(err),
      stack: err instanceof Error ? err.stack ?? null : null,
    };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error('[boundary]', error, info.componentStack);
    // The boundary swallows the error so it never reaches Sentry's global
    // handlers — report it explicitly (filtered to real bugs by beforeSend).
  }

  reset = () => this.setState({ error: null, stack: null });

  render() {
    const { error, stack } = this.state;
    if (!error) return this.props.children;
    if (this.props.fallback) return this.props.fallback(error, this.reset);

    return (
      <Stack align="center" justify="center" padding={6} minHeight="100vh">
        <Stack maxWidth={480} width="100%">
          <Card tone="quiet" padding={6}>
            <Stack gap={5}>
              <Stack gap={3}>
                <Text as="div" mono size="xs" tone="error">
                  {error.code}
                </Text>
                <Text as="div" size="lg" weight="semibold">{error.title}</Text>
                <Text as="div" size="base" tone="tertiary">{error.message}</Text>
              </Stack>
              <Row gap={2}>
                <Button variant="primary" onClick={() => window.location.reload()}>
                  Reload
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => {
                    const payload = JSON.stringify(
                      {
                        code: error.code,
                        title: error.title,
                        message: error.message,
                        stack,
                      },
                      null,
                      2,
                    );
                    navigator.clipboard?.writeText(payload).catch(() => {});
                  }}
                >
                  Copy details
                </Button>
              </Row>
            </Stack>
          </Card>
        </Stack>
      </Stack>
    );
  }
}
