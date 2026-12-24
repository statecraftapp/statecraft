// The "Other" rows of the Import menu on the Projects page: imports that
// do not start from code. Kept free of
// React so the unit tests can check which rows show.

export type ProjectImportRowKey = 'figma' | 'trace' | 'folder';

export interface ProjectImportRowCopy {
  key: ProjectImportRowKey;
  label: string;
  status: string;
}

/**
 * "Project folder" always shows: in a browser on a team server its page gives
 * a command to run.
 *
 * Figma shows only on a server with a Figma app, and only once the answer is
 * known (`figmaAllowed === true`). "Trace a page" always shows: it opens the
 * trace dialog, which needs no account.
 */
export function projectImportRows(figmaAllowed: boolean | undefined): ProjectImportRowCopy[] {
  const rows: ProjectImportRowCopy[] = [];
  if (figmaAllowed === true) {
    rows.push({
      key: 'figma',
      label: 'Figma',
      status: 'Rebuild frames from a Figma file in your design system',
    });
  }
  rows.push({
    key: 'trace',
    label: 'Trace a page',
    status: 'Rebuild a live web page as a frame in your design system',
  });
  rows.push({
    key: 'folder',
    label: 'Project folder',
    status: 'Make a new project from a Statecraft folder on your computer',
  });
  return rows;
}
