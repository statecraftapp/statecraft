import { useAction } from '../../../server/runtime/react';
import { useState } from 'react';
import { api } from '../../../backend/_generated/api';
import { useErrorState } from '../../hooks/useErrorState';

// Starting a GitLab OAuth connect, from wherever the user happens to be
// (issue #207 Phase 2). Lifted out of `account/GitHostsSection.tsx` when the
// import forms grew a "Connect →" affordance of their own — the point of that
// affordance is that you don't have to go to the account page first, which stops
// being true if the code to do it only exists there.
//
// `startGitlabConnect` mints a single-use, provider-matched nonce and hands back
// GitLab's authorize URL; the callback persists the credential encrypted
// server-side and redirects back here carrying nothing. So there is no return
// handler to write — `listConnections` is reactive, and the connection is simply
// there when the browser lands back on whichever page sent it.
//
// Two tiers, because GitLab has no fine-grained OAuth scopes: `read` is
// read_api + read_repository, `write` is account-wide `api`. Write is only ever
// requested from an explicit affordance the user pressed, never on first connect
// — which is why an import form only ever calls this with 'read'.
export function useGitlabConnect() {
  const startGitlabConnect = useAction(api.gitConnections.startGitlabConnect);
  const [busy, setBusy] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const connect = async (scope: 'read' | 'write') => {
    setBusy(true);
    clearError();
    try {
      const url = await startGitlabConnect({ redirectTo: window.location.href, scope });
      window.location.assign(url);
      // Stay busy on purpose: the page is navigating away, and flicking the
      // button back to its resting label mid-navigation reads as a failure.
    } catch (e) {
      // Chiefly `gitlab-oauth-not-configured` — a deployment with no OAuth app
      // behind it. PRECONDITION renders the server's own sentence, which names
      // the access-token path as the way through.
      handleError(e, 'Could not start the GitLab sign-in');
      setBusy(false);
    }
  };

  return { connect, busy, error, clearError };
}
