import { useState } from 'react';
import { useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import { FirstUseShell } from './FirstUseShell';
import { Button, Card, Eyebrow, Row, Stack, Text } from '../../ui';

/**
 * The "I can't install apps on my organisation" branch: a common dev-tool
 * activation hurdle, handled as a designed path rather than an error.
 *
 * GitHub handles the mechanics: a non-admin walks the install flow, picks
 * repositories, and GitHub emails the owners, who can edit the selection before
 * approving. This only works from the App owner's page,
 * `/apps/<slug>/installations/new`, and not via Marketplace, so that is the link
 * in the message.
 *
 * The primary action is plain HTML rather than the wait, because a first-use
 * flow ending in "check back in two days" delivers nothing.
 */
export function NeedsApproval({
  onBack,
  onUsePlainHtml,
  onUsePublicRepo,
}: {
  onBack: () => void;
  onUsePlainHtml: () => void;
  onUsePublicRepo: () => void;
}) {
  const appMeta = useQuery(api.users.githubAppMeta);
  const [copied, setCopied] = useState(false);

  // A server without a GitHub App has nothing to install. The user reaches
  // GitHub through their own fine-grained token instead, and an organisation
  // can require an owner to approve those too.
  const message = appMeta?.slug
    ? [
        `I would like to install the GitHub App our Statecraft server uses (${appMeta.slug}) on our organisation, so I can design against our real components.`,
        '',
        'It asks for read and write access to code, pull requests and issues, on the repositories you choose. It cannot see a repository you do not share.',
        '',
        'Importing only reads. If we send work back from Statecraft later it opens a pull request on a new branch. It does not merge anything.',
        '',
        `You pick the repositories when you approve it: ${appMeta.webUrl}/apps/${appMeta.slug}/installations/new`,
      ].join('\n')
    : [
        'I would like to use a fine-grained GitHub token with Statecraft so I can design against our real components.',
        '',
        'It needs read access to contents on the repositories I choose. If we send work back from Statecraft later, it also needs write access to contents, pull requests, and issues. It opens a pull request on a new branch. It does not merge anything.',
        '',
        'You can approve the request under our organisation settings → Personal access tokens → Pending requests.',
      ].join('\n');

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can be refused (permissions, insecure context). The
      // text is on screen and selectable, so this is only a convenience.
    }
  };

  return (
    <FirstUseShell
      heading="Ask an owner to approve Statecraft"
      lede={
        appMeta?.slug
          ? 'Send them this. They pick which repositories to share before they approve it. GitHub tells you when they approve it.'
          : 'Send them this after you create the token. GitHub tells you when they approve it.'
      }
      onBack={onBack}
    >
      <Stack gap={6}>
        <Card tone="outline" padding={4} paddingX={4.5}>
          <Stack gap={2.5}>
            <Row justify="between">
              <Eyebrow>Send them this</Eyebrow>
              <Button variant="ghost" size="sm" onClick={() => void copy()}>
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </Row>
            <Text as="div" size="xs" tone="strong" mono preWrap lineHeight="relaxed">
              {message}
            </Text>
          </Stack>
        </Card>

        <Stack gap={3}>
          <Eyebrow>While you wait</Eyebrow>
          <Row gap={2} wrap>
            <Button variant="primary" onClick={onUsePlainHtml}>
              Start with plain HTML
            </Button>
            <Button onClick={onUsePublicRepo}>
              Use a public repository
            </Button>
          </Row>
        </Stack>
      </Stack>
    </FirstUseShell>
  );
}
