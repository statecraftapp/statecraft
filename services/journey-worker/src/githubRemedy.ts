// What to tell a user who has no credential for a GitHub repository.
//
// Whether the GitHub App is an option depends on the deployment: a server with
// no App configured (`GITHUB_APP_SLUG` unset, read through
// `users.githubAppMeta`) can only use a personal access token, and pointing
// that user at an App install sends them to something that does not exist.

import type { BackendClientWrapper } from './backendClient.js';

const TOKEN_PAGE = 'Account → Integrations → GitHub access';

/** True when this deployment has a GitHub App. A failed read counts as no App. */
export async function githubAppConfigured(client: BackendClientWrapper): Promise<boolean> {
  try {
    const meta = await client.raw.query(client.api.users.githubAppMeta, {});
    return meta.slug !== null;
  } catch {
    return false;
  }
}

export function noGithubCredentialMessage(appConfigured: boolean): string {
  return appConfigured
    ? `You have not connected GitHub for this repository. Install the Statecraft GitHub App on the repository's owner, or add a personal access token, under ${TOKEN_PAGE}. Then try again.`
    : `You have not connected GitHub. Add a personal access token under ${TOKEN_PAGE}. Then try again.`;
}
