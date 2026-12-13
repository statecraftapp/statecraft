// The "Design" rows of the Import menu on the Projects page: imports that
// start from a design or a live page rather than from code. Kept free of
// React so the unit tests can check which rows show.

export type ProjectImportRowKey = 'figma' | 'trace';

export interface ProjectImportRowCopy {
  key: ProjectImportRowKey;
  label: string;
  status: string;
}

/**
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
  return rows;
}
