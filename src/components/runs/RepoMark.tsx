import { GitHubLogoIcon } from '@radix-ui/react-icons';
import { Icon, IconTile } from '../../ui';

/**
 * The run card's tile for a run that reads a repository: GitHub's mark on the
 * inverse tile, a globe for another git host, a folder for a folder on this Mac.
 */
export function RepoMark({ kind }: { kind: string | undefined }) {
  if (kind === 'folder') {
    return (
      <IconTile size={52} tone="well">
        <Icon name="folder" size={24} />
      </IconTile>
    );
  }
  if (kind === 'git') {
    return (
      <IconTile size={52} tone="well">
        <Icon name="globe" size={24} />
      </IconTile>
    );
  }
  return (
    <IconTile size={52} tone="inverse">
      <GitHubLogoIcon width={26} height={26} />
    </IconTile>
  );
}
