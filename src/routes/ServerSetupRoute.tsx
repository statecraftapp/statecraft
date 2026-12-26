import { useEffect, useState, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery } from '../../server/runtime/react';
import { resetLinkUrl } from '../lib/inviteLinks';
import type { Id } from '../../backend/_generated/dataModel';
import { api } from '../../backend/_generated/api';
import { AppShell } from '../components/AppShell';
import { ErrorBanner } from '../components/ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { IntegrationRow } from '../components/account/integrationRows';
import { formatRelativeTime } from '../lib/relativeTime';
import {
  Button,
  Callout,
  CopyField,
  Disclosure,
  Modal,
  Page,
  PageHeader,
  Row,
  SettingsSection,
  Stack,
  StatusDot,
  Text,
  TextLink,
} from '../ui';

// Server setup (`/server`): what a team server's admin has set up and what is
// missing. It belongs to the server, not to anyone's account or workspace, so
// it is a page of its own. Read-only, because every setting comes from the server's
// environment (see backend/serverSetup.ts). Each row says which settings to
// add, with the URLs to paste into GitHub, Google, GitLab or Figma.

type Status = NonNullable<ReturnType<typeof useStatus>>;
type SettingName = keyof Status['set'];

function useStatus() {
  return useQuery(api.serverSetup.status, {});
}

// A recheck the launcher has not answered after this long has gone missing.
const RECHECK_TIMEOUT_MS = 30_000;

export function ServerSetupRoute() {
  const status = useStatus();
  const viewer = useQuery(api.serverSetup.viewer, {});
  const markVisited = useMutation(api.serverSetup.markVisited);

  useEffect(() => {
    if (viewer?.isAdmin && !viewer.setupVisited) void markVisited({}).catch(() => {});
  }, [viewer, markVisited]);

  return (
    <AppShell chrome="detail" breadcrumb={[{ label: 'Server setup' }]}>
      <Page>
        <PageHeader
          title="Server setup"
          description="The settings for this Statecraft server. To change one, set it in the server's environment and restart the server. Only server admins see this page."
        />
        {status === undefined ? null : status === null ? (
          <Text as="p" size="sm" tone="secondary">
            Only server admins can see this page.
          </Text>
        ) : (
          <ServerSetup status={status} />
        )}
      </Page>
    </AppShell>
  );
}

function ServerSetup({ status }: { status: Status }) {
  const editor = status.editorUrl ?? window.location.origin;
  const problems = status.report?.problems ?? [];
  return (
    <div>
      {problems.length > 0 ? (
        <Stack paddingBottom={6}>
          <Callout
            tone="warning"
            title={problems.length === 1 ? '1 setting needs fixing' : `${problems.length} settings need fixing`}
            note={
              <Stack as="ul" gap={1}>
                {problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </Stack>
            }
          />
        </Stack>
      ) : null}

      <StatusSection status={status} />
      <InviteSection />
      <PeopleSection emailOn={Boolean(status.shown.emailFrom) && (status.set.SMTP_URL || status.set.MAILERSEND_API_KEY)} />
      <SignUpSection status={status} />
      <AdminsSection status={status} />
      <EmailSection status={status} />
      <SignInSection status={status} editor={editor} />
      <GithubAppSection status={status} editor={editor} />
      <OtherIntegrationsSection status={status} editor={editor} />
    </div>
  );
}

// --- Small parts --------------------------------------------------------------

function Ok({ children }: { children: ReactNode }) {
  return <StatusDot tone="success" emphasis>{children}</StatusDot>;
}
function Warn({ children }: { children: ReactNode }) {
  return <StatusDot tone="warning" emphasis>{children}</StatusDot>;
}
function Off({ children }: { children: ReactNode }) {
  return <StatusDot tone="muted">{children}</StatusDot>;
}

/** Set up, incomplete or not set up, from which of `names` are set. */
function groupState(status: Status, names: SettingName[]) {
  const missing = names.filter((n) => !status.set[n]);
  if (missing.length === 0) return { badge: <Ok>Set up</Ok>, missing };
  if (missing.length < names.length) return { badge: <Warn>Incomplete</Warn>, missing };
  return { badge: <Off>Not set up</Off>, missing };
}

function SettingList({ status, names }: { status: Status; names: SettingName[] }) {
  return (
    <Stack gap={1}>
      {names.map((n) => (
        <Text key={n} as="div" size="xs" tone="secondary">
          <code>{n}</code> {status.set[n] ? 'is set' : 'is missing'}
        </Text>
      ))}
    </Stack>
  );
}

function HowTo({ summary = 'How to set it up', children }: { summary?: string; children: ReactNode }) {
  return (
    <Disclosure summary={summary}>
      <Stack gap={3} paddingTop={2}>
        {children}
      </Stack>
    </Disclosure>
  );
}

function Step({ children }: { children: ReactNode }) {
  return (
    <Text as="p" size="xs" tone="secondary" lineHeight="normal">
      {children}
    </Text>
  );
}

// --- Sections -------------------------------------------------------------------

function StatusSection({ status }: { status: Status }) {
  const requestRecheck = useMutation(api.serverSetup.requestRecheck);
  const { error, handleError, clearError } = useErrorState();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);

  const report = status.report;
  const requested = status.recheckRequestedAt ?? 0;
  const pending = requested > (report?.checkedAt ?? 0);
  const lost = pending && now - requested > RECHECK_TIMEOUT_MS;

  const reach = (check: { ok: boolean; detail?: string } | undefined, url: string | null, label: string) => (
    <IntegrationRow
      divider
      title={label}
      subtitle={url ?? 'Not known'}
      badge={!check ? null : check.ok ? <Ok>Reachable</Ok> : <Warn>Cannot reach</Warn>}
    >
      {check && !check.ok ? (
        <Step>
          The server could not open this address ({check.detail}). Check that it points at this server.
        </Step>
      ) : null}
    </IntegrationRow>
  );

  return (
    <SettingsSection title="Status" help="What the server found when it last checked itself.">
      {report ? (
        <div>
          {reach(report.editor, status.editorUrl, 'Editor address')}
          {reach(report.canvas, status.canvasUrl, 'Canvas address')}
          <IntegrationRow
            divider
            title="Worker"
            subtitle={`Runs imports and other agent tasks, up to ${report.parallelRuns} at once. Set MAX_PARALLEL_RUNS to change this.`}
            badge={report.worker ? <Ok>Running</Ok> : <Warn>Stopped</Warn>}
          />
          <IntegrationRow
            divider
            title="Folder relay"
            subtitle="Lets the server read folders on people's computers during an import."
            badge={report.relay ? <Ok>Running</Ok> : <Warn>Stopped</Warn>}
          />
        </div>
      ) : (
        <Step>The server has not checked itself yet. It does this a few seconds after it starts.</Step>
      )}
      <Stack gap={2} paddingTop={3}>
        <Row gap={3} justify="between" wrap>
          <Text size="xs" tone="secondary">
            {report
              ? `Checked ${formatRelativeTime(report.checkedAt, now)}. Version ${report.version || 'unknown'}.`
              : ''}
          </Text>
          <Button
            size="sm"
            disabled={pending && !lost}
            onClick={() => {
              clearError();
              requestRecheck({}).catch((e) => handleError(e, 'Could not ask the server to check again'));
            }}
          >
            {pending && !lost ? 'Checking…' : 'Check again'}
          </Button>
        </Row>
        {lost ? (
          <Step>The server did not answer. Check that it is running, then try again.</Step>
        ) : null}
        {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
      </Stack>
    </SettingsSection>
  );
}

function InviteSection() {
  const workspaces = useQuery(api.workspaces.list);
  const owned = workspaces?.find((w) => w.role === 'owner') ?? workspaces?.[0];
  return (
    <SettingsSection title="Your team" help="People join a workspace with a join link or an email invitation.">
      <IntegrationRow
        title="Invite your team"
        subtitle={owned ? `Add people to ${owned.name}.` : 'Create a workspace first.'}
        actions={
          owned ? (
            <Button size="sm" variant="primary" asChild>
              <Link to="/w/$workspaceId/members" params={{ workspaceId: owned._id }}>
                Invite people
              </Link>
            </Button>
          ) : null
        }
      />
    </SettingsSection>
  );
}

function SignUpSection({ status }: { status: Status }) {
  const list = status.shown.signUpEmails;
  const anyone = list?.split(',').some((e) => e.trim() === '*');
  return (
    <SettingsSection title="Who can sign up" help="Setting: SIGN_UP_EMAILS">
      <IntegrationRow
        title={anyone ? 'Anyone' : list ? 'Invited people and listed addresses' : 'Invited people only'}
        badge={anyone ? <Warn>Open</Warn> : <Ok>Invite only</Ok>}
        subtitle={
          anyone
            ? 'Anyone who can open this server can create an account.'
            : list
              ? (
                  <>
                    People with an invite or join link, and <code>{list}</code>. These people get a workspace of
                    their own.
                  </>
                )
              : 'People can create an account only from an email invite or a join link.'
        }
      >
        {anyone ? null : (
          <HowTo summary="How to let people sign up without an invite">
            <Step>
              Set <code>SIGN_UP_EMAILS</code> to a list of addresses and domains, separated by commas. Use{' '}
              <code>*</code> to let anyone sign up. Then restart the server.
            </Step>
            <CopyField size="sm" label="Example" value="SIGN_UP_EMAILS=@yourcompany.com,contractor@elsewhere.com" />
          </HowTo>
        )}
      </IntegrationRow>
    </SettingsSection>
  );
}

type Person = NonNullable<ReturnType<typeof useQuery<typeof api.serverPeople.list>>>[number];

const METHOD_LABEL: Record<string, string> = { password: 'Password', github: 'GitHub', google: 'Google' };

function PeopleSection({ emailOn }: { emailOn: boolean }) {
  const people = useQuery(api.serverPeople.list, {});
  const [deleting, setDeleting] = useState<Person | null>(null);
  const [resetting, setResetting] = useState<Person | null>(null);
  const [handingOver, setHandingOver] = useState<Person | null>(null);
  if (!people) return null;
  const iAmOwner = people.some((p) => p.isYou && p.isOwner);
  return (
    <SettingsSection
      title="People"
      help={`${people.length} ${people.length === 1 ? 'account' : 'accounts'} on this server.`}
    >
      {people.map((p) => {
        const workspaces = p.workspaces.map((w) => `${w.name} (${w.role})`).join(', ');
        const methods = p.signInMethods.map((m) => METHOD_LABEL[m] ?? m).join(', ');
        return (
          <IntegrationRow
            key={p._id}
            title={`${p.name || p.email || 'No name'}${p.isYou ? ' (you)' : ''}`}
            badge={p.isOwner ? <Ok>Server owner</Ok> : p.isAdmin ? <Ok>Admin</Ok> : undefined}
            subtitle={
              <>
                {p.name && p.email ? `${p.email}. ` : ''}
                {methods ? `Signs in with ${methods}. ` : ''}
                {workspaces ? `In ${workspaces}.` : 'Not in any workspace.'}
              </>
            }
            actions={
              p.isYou ? null : (
                <Row gap={2}>
                  {iAmOwner ? (
                    <Button size="sm" onClick={() => setHandingOver(p)}>
                      Make server owner
                    </Button>
                  ) : null}
                  {!emailOn && !p.isAdmin && p.signInMethods.includes('password') ? (
                    <Button size="sm" onClick={() => setResetting(p)}>
                      Create reset link
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    tone="danger"
                    disabled={p.cannotDelete !== null}
                    title={p.cannotDelete ?? undefined}
                    onClick={() => setDeleting(p)}
                  >
                    Delete account
                  </Button>
                </Row>
              )
            }
          />
        );
      })}
      {deleting ? <DeletePersonModal person={deleting} onClose={() => setDeleting(null)} /> : null}
      {resetting ? <ResetLinkModal person={resetting} onClose={() => setResetting(null)} /> : null}
      {handingOver ? <HandOverModal person={handingOver} onClose={() => setHandingOver(null)} /> : null}
    </SettingsSection>
  );
}

function DeletePersonModal({ person, onClose }: { person: Person; onClose: () => void }) {
  const remove = useMutation(api.serverPeople.deleteAccount);
  const [working, setWorking] = useState(false);
  const { error, handleError, clearError } = useErrorState();
  const who = person.name || person.email || 'this person';

  return (
    <Modal
      title={`Delete ${who}'s account?`}
      tone="danger"
      onClose={onClose}
      footer={
        <Row gap={2}>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            tone="danger"
            disabled={working}
            onClick={async () => {
              setWorking(true);
              clearError();
              try {
                await remove({ userId: person._id as Id<'users'> });
                onClose();
              } catch (err) {
                handleError(err, 'Could not delete the account');
                setWorking(false);
              }
            }}
          >
            {working ? 'Deleting…' : 'Delete account'}
          </Button>
        </Row>
      }
    >
      <Stack gap={3}>
        <Text as="p">
          {who} will be signed out and removed from every workspace. They can create a new account later if you
          invite them again.
        </Text>
        {person.deletedWithThem.length > 0 ? (
          <Text as="p">
            Workspaces only they are in will be deleted: {person.deletedWithThem.join(', ')}.
          </Text>
        ) : null}
        {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
      </Stack>
    </Modal>
  );
}

function HandOverModal({ person, onClose }: { person: Person; onClose: () => void }) {
  const handOver = useMutation(api.serverPeople.handOverOwnership);
  const [working, setWorking] = useState(false);
  const { error, handleError, clearError } = useErrorState();
  const who = person.name || person.email || 'this person';
  return (
    <Modal
      title={`Make ${who} the server owner?`}
      onClose={onClose}
      footer={
        <Row gap={2}>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={working}
            onClick={async () => {
              setWorking(true);
              clearError();
              try {
                await handOver({ userId: person._id as Id<'users'> });
                onClose();
              } catch (err) {
                handleError(err, 'Could not hand over ownership');
                setWorking(false);
              }
            }}
          >
            {working ? 'Handing over…' : 'Make server owner'}
          </Button>
        </Row>
      }
    >
      <Stack gap={3}>
        <Text as="p">
          {who} will become the server owner. Only the server owner can hand over ownership, and their account cannot
          be deleted.
        </Text>
        <Text as="p">
          You will stop being a server admin, unless your email address is in <code>ADMIN_EMAILS</code>. You can then
          delete your account in Profile.
        </Text>
        {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
      </Stack>
    </Modal>
  );
}

function ResetLinkModal({ person, onClose }: { person: Person; onClose: () => void }) {
  const create = useMutation(api.serverPeople.createResetLink);
  const [url, setUrl] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const { error, handleError, clearError } = useErrorState();
  const who = person.name || person.email || 'this person';
  return (
    <Modal
      title={`Create a reset link for ${who}`}
      onClose={onClose}
      footer={
        url ? (
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <Row gap={2}>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              variant="primary"
              disabled={working}
              onClick={async () => {
                setWorking(true);
                clearError();
                try {
                  setUrl(resetLinkUrl(await create({ userId: person._id as Id<'users'> })));
                } catch (err) {
                  handleError(err, 'Could not create a reset link');
                } finally {
                  setWorking(false);
                }
              }}
            >
              {working ? 'Creating…' : 'Create link'}
            </Button>
          </Row>
        )
      }
    >
      <Stack gap={3}>
        {url ? (
          <>
            <Text as="p">Send this link to {who}. They open it to choose a new password.</Text>
            <CopyField label="Reset link" value={url} />
            <Text as="p" tone="secondary" size="sm">
              It works once, for 24 hours. This is the only time it is shown.
            </Text>
          </>
        ) : (
          <Text as="p">
            This server cannot send password reset emails. Create a link and send it to {who} yourself. Any
            earlier link for them stops working.
          </Text>
        )}
        {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
      </Stack>
    </Modal>
  );
}

function AdminsSection({ status }: { status: Status }) {
  const listed = status.shown.adminEmails;
  return (
    <SettingsSection title="Server admins" help="Setting: ADMIN_EMAILS">
      <IntegrationRow
        title={status.adminBecause === 'listed' ? 'You are listed in ADMIN_EMAILS' : 'You are the server owner'}
        subtitle={
          listed.length > 0 ? (
            <>
              The server owner is always an admin. So is anyone listed: <code>{listed.join(', ')}</code>
            </>
          ) : (
            'The server owner is always an admin. It starts as the first account. To change it, use Make server owner in People.'
          )
        }
      >
        <HowTo summary="How to add another admin">
          <Step>
            Add their email address to <code>ADMIN_EMAILS</code>, separated by commas, and restart the server. They
            must prove the address by signing in with GitHub or Google, or by entering an email code.
          </Step>
          <CopyField size="sm" label="Example" value="ADMIN_EMAILS=alex@yourcompany.com,sam@yourcompany.com" />
        </HowTo>
      </IntegrationRow>
    </SettingsSection>
  );
}

function EmailSection({ status }: { status: Status }) {
  const from = status.shown.emailFrom;
  const smtp = status.set.SMTP_URL;
  const mailersend = status.set.MAILERSEND_API_KEY;
  const transport = smtp || mailersend;
  const smtpCheck = status.report?.smtp;

  let badge: ReactNode;
  let subtitle: ReactNode;
  if (from && transport) {
    badge = smtp && smtpCheck && !smtpCheck.ok ? <Warn>Cannot connect</Warn> : <Ok>Set up</Ok>;
    subtitle = smtp ? `Sends from ${from} through ${status.shown.smtpHost}.` : `Sends from ${from} through MailerSend.`;
  } else if (from || transport) {
    badge = <Warn>Incomplete</Warn>;
    subtitle = from ? 'SMTP_URL is missing.' : 'EMAIL_FROM is missing.';
  } else {
    badge = <Off>Not set up</Off>;
    subtitle = 'Without email, nobody can reset a password, and invitations and notifications are not sent.';
  }

  return (
    <SettingsSection
      title="Email"
      help="Sends sign-up codes, password resets, invitations and notifications."
    >
      <IntegrationRow title="Email" badge={badge} subtitle={subtitle}>
        {smtp && smtpCheck && !smtpCheck.ok ? (
          <Step>The server could not connect to the SMTP server: {smtpCheck.detail}</Step>
        ) : null}
        {from && transport ? null : (
          <HowTo>
            <Step>
              Set <code>EMAIL_FROM</code> and <code>SMTP_URL</code>, then restart the server. Use{' '}
              <code>smtps://</code> for port 465 and <code>smtp://</code> for port 587. Encode special characters in
              the password, for example <code>@</code> as <code>%40</code>.
            </Step>
            <CopyField size="sm" label="Sender" value='EMAIL_FROM="Statecraft <statecraft@yourcompany.com>"' />
            <CopyField size="sm" label="SMTP server" value="SMTP_URL=smtps://user:password@smtp.yourcompany.com:465" />
          </HowTo>
        )}
      </IntegrationRow>
    </SettingsSection>
  );
}

function SignInSection({ status, editor }: { status: Status; editor: string }) {
  const github = groupState(status, ['AUTH_GITHUB_ID', 'AUTH_GITHUB_SECRET']);
  const google = groupState(status, ['AUTH_GOOGLE_ID', 'AUTH_GOOGLE_SECRET']);
  const emailOn = Boolean(status.shown.emailFrom) && (status.set.SMTP_URL || status.set.MAILERSEND_API_KEY);
  return (
    <SettingsSection title="Sign-in methods" help="Email and password always works. GitHub and Google are optional.">
      <IntegrationRow
        divider
        title="Email and password"
        badge={<Ok>On</Ok>}
        subtitle={
          emailOn
            ? 'New accounts confirm their address with a code.'
            : 'Accounts work straight away. Their addresses are not checked, because the server cannot send email.'
        }
      />
      <IntegrationRow divider title="Sign in with GitHub" badge={github.badge}>
        {github.missing.length === 0 ? null : (
          <HowTo>
            <Step>
              Create an OAuth app at{' '}
              <TextLink href="https://github.com/settings/developers" target="_blank" rel="noreferrer">
                github.com/settings/developers
              </TextLink>{' '}
              with this callback URL. Then set the client ID and secret, and restart the server.
            </Step>
            <CopyField size="sm" label="Callback URL" value={`${editor}/api/auth/callback/github`} />
            <SettingList status={status} names={['AUTH_GITHUB_ID', 'AUTH_GITHUB_SECRET']} />
          </HowTo>
        )}
      </IntegrationRow>
      <IntegrationRow title="Sign in with Google" badge={google.badge}>
        {google.missing.length === 0 ? null : (
          <HowTo>
            <Step>
              Create an OAuth client in the{' '}
              <TextLink href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noreferrer">
                Google Cloud console
              </TextLink>{' '}
              with this redirect URI. Then set the client ID and secret, and restart the server.
            </Step>
            <CopyField size="sm" label="Redirect URI" value={`${editor}/api/auth/callback/google`} />
            <SettingList status={status} names={['AUTH_GOOGLE_ID', 'AUTH_GOOGLE_SECRET']} />
          </HowTo>
        )}
      </IntegrationRow>
    </SettingsSection>
  );
}

const GITHUB_APP_REQUIRED: SettingName[] = [
  'GITHUB_APP_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_WEBHOOK_SECRET',
];

function GithubAppSection({ status, editor }: { status: Status; editor: string }) {
  const app = groupState(status, GITHUB_APP_REQUIRED);
  const chooser = groupState(status, ['GITHUB_APP_CLIENT_ID', 'GITHUB_APP_CLIENT_SECRET']);
  return (
    <SettingsSection
      title="GitHub App"
      help="For private repositories, pull requests and pull request review. Public repositories work without it."
    >
      <IntegrationRow
        title={status.shown.githubAppSlug ? `GitHub App ${status.shown.githubAppSlug}` : 'GitHub App'}
        badge={app.badge}
        subtitle={
          app.missing.length === 0 && chooser.missing.length > 0
            ? 'Set GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET to let people choose repositories from Statecraft.'
            : status.set.GITHUB_URL || status.set.GITHUB_API_URL
              ? `Uses GitHub at ${status.shown.githubUrl}, with its API at ${status.shown.githubApiUrl}.`
              : undefined
        }
      >
        {app.missing.length === 0 && chooser.missing.length === 0 ? null : (
          <HowTo>
            <Step>
              Create a GitHub App at{' '}
              <TextLink href={`${status.shown.githubUrl}/settings/apps/new`} target="_blank" rel="noreferrer">
                {status.shown.githubUrl.replace(/^https?:\/\//, '')}/settings/apps/new
              </TextLink>
              , or under your organisation&apos;s settings. Use these URLs:
            </Step>
            <CopyField size="sm" label="Callback URL" value={`${editor}/api/github/oauth-callback`} />
            <CopyField size="sm" label="Setup URL" value={`${editor}/account/github-installed`} />
            <CopyField size="sm" label="Webhook URL" value={`${editor}/api/github/webhook`} />
            <Step>
              Give it these repository permissions: Contents, Pull requests and Issues set to read and write, and
              Metadata set to read-only. It needs no extra webhook events. Set a webhook secret and generate a private
              key. Then add these settings and restart the server:
            </Step>
            <SettingList status={status} names={[...GITHUB_APP_REQUIRED, 'GITHUB_APP_CLIENT_ID', 'GITHUB_APP_CLIENT_SECRET']} />
            <Step>
              For GitHub Enterprise Server, also set GITHUB_URL to its address and GITHUB_API_URL to its API address,
              such as https://github.example.com/api/v3.
            </Step>
          </HowTo>
        )}
      </IntegrationRow>
    </SettingsSection>
  );
}

const LLM_PROVIDER_LABELS: Record<Status['shown']['llm']['provider'], string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  gemini: 'Google Gemini',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
  custom: 'Custom',
};

const LLM_SETTINGS: SettingName[] = [
  'LLM_PROVIDER',
  'LLM_MODEL',
  'LLM_BASE_URL',
  'LLM_API_KEY',
  'LLM_MAX_TOKENS',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'OLLAMA_BASE_URL',
  'OLLAMA_API_KEY',
];

const BUILD_LIMIT_SETTINGS: SettingName[] = [
  'STATECRAFT_EXTERNAL_BUILD_RUNNER',
  'STATECRAFT_BUILD_MAX_MEMORY_MB',
  'STATECRAFT_BUILD_MAX_CPU_SECONDS',
  'STATECRAFT_BUILD_MAX_FILE_MB',
  'STATECRAFT_BUILD_MAX_PROCS',
];

function BuildRunnerSummary({ status }: { status: Status }) {
  const { external, maxMemoryMb, maxCpuSeconds, maxFileSizeMb, maxProcesses } = status.shown.buildRunner;
  const caps = [
    maxMemoryMb ? `memory ${maxMemoryMb} MB` : null,
    maxCpuSeconds ? `CPU ${maxCpuSeconds}s` : null,
    maxFileSizeMb ? `file size ${maxFileSizeMb} MB` : null,
    maxProcesses ? `${maxProcesses} processes` : null,
  ].filter(Boolean);
  return (
    <Stack gap={1}>
      <span>
        {external
          ? 'Builds run in a separate container connected over STATECRAFT_BUILD_SOCKET with no access to /data.'
          : 'Builds run inside this container under per-workspace Linux accounts (build-20000 to build-21999).'}
      </span>
      <span>
        {caps.length > 0
          ? `Active prlimit caps: ${caps.join(', ')}.`
          : external
            ? 'Per-build prlimit caps are configured on the external runner container (deploy/docker-compose.runner.yml sets default caps and Docker cgroup ceilings).'
            : 'No per-build prlimit caps configured. Set STATECRAFT_BUILD_MAX_* or use deploy/docker-compose.runner.yml to add resource ceilings.'}
      </span>
    </Stack>
  );
}

function OtherIntegrationsSection({ status, editor }: { status: Status; editor: string }) {
  const gitlab = groupState(status, ['GITLAB_OAUTH_CLIENT_ID', 'GITLAB_OAUTH_CLIENT_SECRET']);
  const figma = groupState(status, ['FIGMA_CLIENT_ID', 'FIGMA_CLIENT_SECRET']);
  const { llm } = status.shown;
  const providerLabel = LLM_PROVIDER_LABELS[llm.provider];
  return (
    <SettingsSection
      title="Other settings"
      help="All optional. Without GitLab or Figma apps, people can still connect with an access token."
    >
      <IntegrationRow
        divider
        title="AI provider"
        badge={llm.configured ? <Ok>{providerLabel}</Ok> : <Off>Not set</Off>}
        subtitle={
          llm.configured
            ? `Active server provider: ${providerLabel} (model: ${llm.model}, endpoint: ${llm.baseUrl}). Used for in-editor chat and server-side agent runs when a person has not saved their own provider.`
            : 'No shared AI provider configured. People can import with their own coding agent, save a personal provider in Account > Integrations, or set LLM_PROVIDER (anthropic, openai, gemini, openrouter, ollama, custom) with credentials on this server.'
        }
      >
        <HowTo summary="Configure AI provider">
          <Step>
            Set LLM_PROVIDER to anthropic, openai, gemini, openrouter, ollama, or custom (along with the matching API
            key or base URL) and restart the server.
          </Step>
          <SettingList status={status} names={LLM_SETTINGS} />
        </HowTo>
      </IntegrationRow>
      <IntegrationRow
        divider
        title="Build runner & resource caps"
        badge={status.shown.buildRunner.external ? <Ok>Decoupled</Ok> : <Ok>In-container</Ok>}
        subtitle={<BuildRunnerSummary status={status} />}
      >
        <HowTo summary="Configure build isolation and caps">
          <Step>
            Set any STATECRAFT_BUILD_MAX_* cap for Linux prlimit enforcement, or run with deploy/docker-compose.runner.yml
            to isolate builds in a separate container.
          </Step>
          <SettingList status={status} names={BUILD_LIMIT_SETTINGS} />
        </HowTo>
      </IntegrationRow>
      <IntegrationRow
        divider
        title="GitLab sign-in for repositories"
        badge={gitlab.badge}
        subtitle={status.set.GITLAB_URL ? `Signs people in to ${status.shown.gitlabUrl}.` : undefined}
      >
        {gitlab.missing.length === 0 ? null : (
          <HowTo>
            <Step>
              Create an application in GitLab under User settings &gt; Applications with this redirect URI and scopes
              read_api and read_repository (plus api if you want merge requests / handoffs). Then set its ID and
              secret, and restart the server. For a GitLab other than gitlab.com, also set GITLAB_URL to its address.
            </Step>
            <CopyField size="sm" label="Redirect URI" value={`${editor}/api/gitlab/oauth-callback`} />
            <SettingList status={status} names={['GITLAB_OAUTH_CLIENT_ID', 'GITLAB_OAUTH_CLIENT_SECRET']} />
          </HowTo>
        )}
      </IntegrationRow>
      <IntegrationRow divider title="Figma import" badge={figma.badge}>
        {figma.missing.length === 0 ? null : (
          <HowTo>
            <Step>
              Create a Figma app at{' '}
              <TextLink href="https://www.figma.com/developers/apps" target="_blank" rel="noreferrer">
                figma.com/developers/apps
              </TextLink>{' '}
              with this callback URL and scopes current_user:read, file_content:read, and file_metadata:read. Then set
              its client ID and secret, and restart the server.
            </Step>
            <CopyField size="sm" label="Callback URL" value={`${editor}/api/figma/oauth-callback`} />
            <SettingList status={status} names={['FIGMA_CLIENT_ID', 'FIGMA_CLIENT_SECRET']} />
          </HowTo>
        )}
      </IntegrationRow>
      <IntegrationRow
        divider
        title="Private network addresses"
        badge={
          status.set.STATECRAFT_BLOCK_PRIVATE_HOSTS ? (
            <Off>Blocked</Off>
          ) : status.set.STATECRAFT_ALLOW_PRIVATE_HOSTS ? (
            <Warn>Allowed</Warn>
          ) : (
            <Warn>Repositories only</Warn>
          )
        }
        subtitle={
          status.set.STATECRAFT_BLOCK_PRIVATE_HOSTS
            ? 'Traces and repository imports cannot use addresses inside your network, because STATECRAFT_BLOCK_PRIVATE_HOSTS is set.'
            : status.set.STATECRAFT_ALLOW_PRIVATE_HOSTS
              ? 'Anyone with an account can make the server open addresses inside your network, such as a GitLab on 10.0.0.5.'
              : 'Repository imports can use git servers inside your network, such as a GitLab on 10.0.0.5. Traces cannot. Set STATECRAFT_ALLOW_PRIVATE_HOSTS=true to allow traces too, or STATECRAFT_BLOCK_PRIVATE_HOSTS=true to block both.'
        }
      />
      <IntegrationRow title="Limits" subtitle={<LimitsSummary status={status} />}>
        <HowTo summary="How to change them">
          <Step>Set any of these to a whole number, and restart the server.</Step>
          <SettingList status={status} names={LIMIT_SETTINGS} />
        </HowTo>
      </IntegrationRow>
    </SettingsSection>
  );
}

const LIMIT_SETTINGS: SettingName[] = [
  'STATECRAFT_IMAGE_UPLOADS_PER_HOUR',
  'STATECRAFT_IMAGE_UPLOADS_PER_DAY',
  'STATECRAFT_COMMENT_NOTIFICATIONS_PER_HOUR',
  'STATECRAFT_COMMENT_NOTIFICATIONS_PER_DAY',
  'STATECRAFT_BUNDLE_JS_MAX_MB',
  'STATECRAFT_BUNDLE_CSS_MAX_MB',
  'STATECRAFT_BUNDLE_TOTAL_MAX_MB',
];

const mb = (bytes: number | null) => (bytes === null ? 'no limit' : `${Math.round(bytes / (1024 * 1024))} MB`);

// The limits in force on this server, defaults included.
function LimitsSummary({ status }: { status: Status }) {
  const { imageUploads, commentNotifications, bundleCaps } = status.shown;
  return (
    <Stack gap={1}>
      {imageUploads ? (
        <span>
          Each person can add {imageUploads.perHour} images an hour and {imageUploads.perDay} a day.
        </span>
      ) : null}
      {commentNotifications ? (
        <span>
          Comments send notifications up to {commentNotifications.perHour} times an hour and{' '}
          {commentNotifications.perDay} times a day for each person. Comments over the limit are saved without notifications.
        </span>
      ) : null}
      <span>
        A design system bundle can have {mb(bundleCaps.jsMaxBytes)} of JavaScript, {mb(bundleCaps.cssMaxBytes)} of
        CSS, and {mb(bundleCaps.totalMaxBytes)} across all its files.
      </span>
    </Stack>
  );
}
