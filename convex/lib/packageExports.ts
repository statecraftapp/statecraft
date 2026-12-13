/** An export of a design system's bundle that comes from an installed npm package. */
export interface PackageExport {
  name: string;
  package: string;
}

/**
 * The npm package a component comes from, when the build found that the
 * bundle re-exports it from an installed package. Its source is not in the
 * repository, so the editor does not offer to edit it and the server refuses
 * to start an edit. For a tag such as `TextField.Root`, the export is
 * `TextField`.
 */
export function componentPackage(
  packageExports: readonly PackageExport[] | undefined,
  tagName: string,
): string | undefined {
  const exported = tagName.split('.')[0];
  return packageExports?.find((p) => p.name === exported)?.package;
}
