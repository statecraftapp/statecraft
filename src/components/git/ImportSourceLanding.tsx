import { GroupedList, GroupedRow, Heading, PageHeader, Stack } from '../../ui';
import {
  IMPORT_SOURCE_LABEL,
  importSourceTile,
  importSourceTrailing,
  useImportSources,
  type ImportSource,
} from './importSources';

// Step one as a page, for when it wasn't answered by the button.
//
// The normal path never renders this: the entry buttons carry an
// `ImportSourceMenu`, so a source is chosen before this route is reached and
// `?source` is set. This covers a bookmark, a pasted link, or an entry point
// that hasn't been given a menu — cases where the honest move is to ask rather
// than default to GitHub and decide for the user.
//
// Rows carry no Connect button, unlike the menu-less version this replaces:
// picking an unconnected source lands on the form, which offers to connect it in
// the place its fields will occupy. One affordance, one place.

export function ImportSourceLanding({
  title,
  blurb,
  onPick,
}: {
  title: string;
  blurb: string;
  onPick: (source: ImportSource) => void;
}) {
  const { rows } = useImportSources();

  return (
    <Stack align="center">
      <Stack gap={7} width="100%" maxWidth={680}>
        <PageHeader title={title} description={blurb} spaceBelow={0} />

        <Stack gap={2.5}>
          <Stack paddingX={1}>
            <Heading level={3} as="h2">
              Import from
            </Heading>
          </Stack>
          <GroupedList>
            {rows.map((row) => (
              <GroupedRow
                key={row.source}
                lead={importSourceTile(row.source)}
                title={IMPORT_SOURCE_LABEL[row.source]}
                status={row.detail}
                trailing={importSourceTrailing(row)}
                disabled={row.disabled}
                onClick={() => onPick(row.source)}
              />
            ))}
          </GroupedList>
        </Stack>
      </Stack>
    </Stack>
  );
}
