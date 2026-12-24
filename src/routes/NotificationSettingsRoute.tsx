import { useMutation, useQuery } from '../../server/runtime/react';
import { api } from '../../backend/_generated/api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { Checkbox, SettingsSection, Stack, Text } from '../ui';

export function NotificationSettingsSection() {
  const prefs = useQuery(api.users.getNotificationPreferences);
  const update = useMutation(api.users.updateNotificationPreferences);
  const { error, handleError, clearError } = useErrorState();

  const toggle = async (
    key: 'workspaceInvites' | 'commentNotifications' | 'runNotifications',
    value: boolean,
  ) => {
    clearError();
    try {
      await update({ [key]: value });
    } catch (err) {
      handleError(err, 'Failed to save');
    }
  };

  const disabled = prefs === undefined;

  return (
    <SettingsSection title="Email notifications" help="Applies to all your workspaces.">
      <ToggleRow
        label="Workspace invites"
        description="When you're invited to a workspace."
        checked={prefs?.workspaceInvites ?? true}
        disabled={disabled}
        onChange={(v) => toggle('workspaceInvites', v)}
      />
      <ToggleRow
        label="Comment notifications"
        description="When someone comments on a project in your workspace or replies to your thread."
        checked={prefs?.commentNotifications ?? true}
        disabled={disabled}
        onChange={(v) => toggle('commentNotifications', v)}
      />
      <ToggleRow
        label="Agent runs"
        description="When an import finishes and needs you to review it, or fails."
        checked={prefs?.runNotifications ?? true}
        disabled={disabled}
        onChange={(v) => toggle('runNotifications', v)}
      />
      {error && (
        <Stack paddingY={1}>
          <ErrorBanner error={error} onDismiss={clearError} />
        </Stack>
      )}
    </SettingsSection>
  );
}

function ToggleRow({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <Stack paddingY={2}>
      <Checkbox
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        label={
          <Stack>
            <Text size="md" weight="medium">{label}</Text>
            <Text size="xs" tone="secondary">
              {description}
            </Text>
          </Stack>
        }
      />
    </Stack>
  );
}
