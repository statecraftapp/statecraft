// Images in a handoff.
//
// An image dropped on the canvas is stored by Statecraft, and its `<img>` points
// at Statecraft's storage address. In Local mode that is an address like
// `http://127.0.0.1:3210/api/storage/…`, which stops working once Statecraft
// stops. So when a handoff writes code into a repository, Statecraft copies each
// image into the repository and points the `<img>` at the copy.
//
// Each image tag carries `data-sc-image-id`, the storage id of its file. That id
// is how a tag is matched to its `projectImages` row.
//
// The folder the copies go into comes from `handoff.assetsFolder` in
// statecraft.yaml, or from what the user typed in the handoff step. Nothing here
// searches a repository for a folder.
//
// Pure functions only. Used by Backend (`mcpWrite.readHandoffContext`), the
// worker (`export/handoffImages.ts`) and the editor's handoff step.

/** The value the handoff step offers when statecraft.yaml does not set a folder. */
export const DEFAULT_ASSETS_FOLDER = 'public/images';

/** File extensions a copied image may have. Matches `projectImages.ALLOWED_MIME`. */
export const IMAGE_EXTENSIONS = ['png', 'jpg', 'gif', 'webp', 'avif'] as const;

const EXTENSION_BY_MIME: Record<string, (typeof IMAGE_EXTENSIONS)[number]> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
};

const IMG_TAG = /<img\b[^>]*>/gi;
const ID_ATTR = /\sdata-sc-image-id\s*=\s*(["'])([^"']+)\1/i;
// `\s` before `src`, so `data-src` does not match.
const SRC_ATTR = /(\ssrc\s*=\s*)(["'])([^"']*)\2/i;

export interface ImageRef {
  /** The storage id from `data-sc-image-id`. */
  storageId: string;
  /** The `src` the tag has now. Empty when the tag has no quoted `src`. */
  src: string;
}

/** Every image tag with a `data-sc-image-id`, once per id, in order of appearance. */
export function findImageRefs(code: string): ImageRef[] {
  const out: ImageRef[] = [];
  const seen = new Set<string>();
  for (const tag of code.match(IMG_TAG) ?? []) {
    const id = ID_ATTR.exec(tag)?.[2]?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ storageId: id, src: SRC_ATTR.exec(tag)?.[3] ?? '' });
  }
  return out;
}

/** The image refs across several pieces of code, once per id. */
export function findImageRefsInAll(codes: string[]): ImageRef[] {
  const out: ImageRef[] = [];
  const seen = new Set<string>();
  for (const code of codes) {
    for (const ref of findImageRefs(code)) {
      if (seen.has(ref.storageId)) continue;
      seen.add(ref.storageId);
      out.push(ref);
    }
  }
  return out;
}

/**
 * Point each image tag whose `data-sc-image-id` is in `srcById` at its new
 * address. Tags without an entry are left as they are.
 */
export function rewriteImageSrcs(code: string, srcById: ReadonlyMap<string, string>): string {
  if (srcById.size === 0) return code;
  return code.replace(IMG_TAG, (tag) => {
    const id = ID_ATTR.exec(tag)?.[2]?.trim();
    const next = id ? srcById.get(id) : undefined;
    if (next === undefined) return tag;
    if (SRC_ATTR.test(tag)) {
      return tag.replace(SRC_ATTR, (_m, lead: string, quote: string) => `${lead}${quote}${next}${quote}`);
    }
    return tag.replace(/^<img\b/i, `<img src="${next}"`);
  });
}

/**
 * Check an assets folder and put it in one form: repository-relative, forward
 * slashes, no leading `./` and no trailing `/`. Returns null for anything that
 * is not a plain folder inside the repository.
 */
export function normaliseAssetsFolder(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s || s.length > 200) return null;
  if (s.includes('\\') || s.startsWith('/') || s.startsWith('~') || /^[a-zA-Z]:/.test(s)) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f"'<>|*?]/.test(s)) return null;
  while (s.startsWith('./')) s = s.slice(2);
  s = s.replace(/\/+$/, '');
  if (!s) return null;
  const parts = s.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p.toLowerCase() === '.git')) return null;
  return parts.join('/');
}

/**
 * The file name a copied image gets: its uploaded name made safe, then the end
 * of its storage id so two images with the same name do not overwrite each
 * other. The same image always gets the same name.
 */
export function imageFileName(image: { storageId: string; fileName?: string; mime?: string }): string {
  const rawName = (image.fileName ?? '').replace(/\.[^./\\]+$/, '');
  const base =
    rawName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '') || 'image';
  const suffix = image.storageId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-8) || 'image';
  const ext = (image.mime && EXTENSION_BY_MIME[image.mime]) || extensionFromName(image.fileName) || 'png';
  return `${base}-${suffix}.${ext}`;
}

function extensionFromName(fileName: string | undefined): string | null {
  const ext = /\.([^./\\]+)$/.exec(fileName ?? '')?.[1]?.toLowerCase();
  if (!ext) return null;
  if (ext === 'jpeg') return 'jpg';
  return (IMAGE_EXTENSIONS as readonly string[]).includes(ext) ? ext : null;
}

export interface StoredImage {
  storageId: string;
  fileName: string;
  mime: string;
  /** Where Statecraft serves the file now. */
  url: string;
}

export interface ImageCopy {
  storageId: string;
  /** Repository-relative path of the copy. Also the new `src`. */
  path: string;
  /** Where to download the file from. */
  url: string;
}

/**
 * Decide where each referenced image goes. `stored` is what Statecraft holds
 * for the referenced ids. A ref with no stored image is reported in `missing`
 * and its tag is left as it is.
 */
export function planImageCopies(
  refs: ImageRef[],
  stored: StoredImage[],
  folder: string,
): { copies: ImageCopy[]; missing: string[]; srcById: Map<string, string> } {
  const byId = new Map(stored.map((s) => [s.storageId, s]));
  const copies: ImageCopy[] = [];
  const missing: string[] = [];
  const srcById = new Map<string, string>();
  for (const ref of refs) {
    const image = byId.get(ref.storageId);
    if (!image) {
      missing.push(ref.storageId);
      continue;
    }
    const path = `${folder}/${imageFileName(image)}`;
    copies.push({ storageId: ref.storageId, path, url: image.url });
    srcById.set(ref.storageId, path);
  }
  return { copies, missing, srcById };
}

/**
 * The instruction a coding agent gets with the copied images. The rewritten
 * `src` is a repository path, which is rarely the address the app serves the
 * file from, so the agent finishes the job in the repository's own way.
 */
export function copiedImagesNote(folder: string): string {
  return (
    `Each <img> with a data-sc-image-id now has a src that is the repository path of a copy of that image in \`${folder}\`. ` +
    'Reference each file the way this repository serves or imports static files, for example a file in `public/` is served from `/`. ' +
    'Do not use any other address for these images, and leave out the data-sc-image-id attribute.'
  );
}
