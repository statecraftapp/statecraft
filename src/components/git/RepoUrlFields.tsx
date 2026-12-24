import { Field, Input, Stack } from '../../ui';
import { isRepoUrl, type RepoUrlValue } from './repoUrl';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { repoUrlHint } from '../imports/modeCopy';

/** The repository address and branch, as the person types them. */
export function RepoUrlFields({
  value,
  onChange,
  onPanel,
}: {
  value: RepoUrlValue;
  onChange: (value: RepoUrlValue) => void;
  onPanel?: boolean;
}) {
  const invalid = value.url.trim() !== '' && !isRepoUrl(value.url);
  return (
    <Stack gap={3}>
      <Field
        label="Repository"
        labelStyle="sentence"
        hint={repoUrlHint(runtimeConfig().localMode)}
        error={
          invalid
            ? runtimeConfig().localMode
              ? 'Enter the full address, starting with https://, or an SSH address such as git@github.com:acme/ui.git'
              : 'Enter the full address, starting with https:// or http://'
            : undefined
        }
      >
        <Input
          type="text"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          placeholder="https://github.com/acme/ui"
          value={value.url}
          onPanel={onPanel}
          invalid={invalid}
          onChange={(e) => onChange({ ...value, url: e.target.value })}
        />
      </Field>
      <Field label="Branch" labelStyle="sentence" hint="Leave blank to use the repository's default branch.">
        <Input
          autoComplete="off"
          spellCheck={false}
          placeholder="main"
          value={value.branch}
          onPanel={onPanel}
          onChange={(e) => onChange({ ...value, branch: e.target.value })}
        />
      </Field>
    </Stack>
  );
}
