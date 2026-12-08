import { useEffect } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Stack, Text } from '../ui';

// Setup-URL dispatcher for the Statecraft GitHub App. GitHub redirects here
// after the user finishes installing (or re-configures) the App, carrying:
//   ?installation_id=<n>&setup_action=install&state=<our-state>
//
// The `state` is set by whichever button kicked off the install — usually a
// relative path back to the import form the user came from. We pop the user
// back there. If state is absent or not an in-app path, fall back to the
// Account page where they can see the new installation listed.
export function GithubInstalledRoute() {
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const navigate = useNavigate();
  useEffect(() => {
    const raw = typeof search.state === 'string' ? search.state : '';
    const target =
      raw && raw.startsWith('/') && !raw.startsWith('//') ? raw : '/account/profile';
    navigate({ to: target, replace: true });
  }, [search, navigate]);
  return (
    <Stack align="center" justify="center" height="100vh">
      <Text size="base" tone="secondary">
        Finishing GitHub App install…
      </Text>
    </Stack>
  );
}
