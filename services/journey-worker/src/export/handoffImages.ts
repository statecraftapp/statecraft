// Copy a design's images into the repository an export writes to.
//
// An image on the canvas points at Statecraft's storage, and in Local mode that
// address stops working when Statecraft stops. Before the agent starts, this
// copies each referenced image into the clone and points each `<img>` in the
// design at its copy. `open_pr` then commits the copies with the agent's
// files. See `convex/lib/handoffImages.ts` for how tags and paths are matched.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  findImageRefsInAll,
  planImageCopies,
  rewriteImageSrcs,
  type StoredImage,
} from '../../../../convex/lib/handoffImages.js';
import type { ProjectReadout } from '../outbound/readProject.js';
import { safeResolve } from '../outbound/repoTools.js';

/** The largest image Statecraft accepts (`convex/projectImages.ts`). */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface CopiedImage {
  /** Repository-relative path of the copy. */
  path: string;
  bytes: Buffer;
}

export interface CopyImagesResult {
  /** The design with each copied image's `src` pointing at its copy. */
  design: ProjectReadout;
  copied: CopiedImage[];
  /** Images referenced in the design that Statecraft no longer holds. */
  missing: string[];
  /** Images that could not be downloaded or written, with the reason. */
  failed: Array<{ path: string; error: string }>;
}

async function downloadImage(url: string): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > MAX_IMAGE_BYTES) throw new Error('the image is larger than 10 MB');
  return buf;
}

/**
 * Write `bytes` to `rel` under `repoRoot`. The repository is untrusted, so a
 * folder or file that is a symbolic link leading elsewhere is refused.
 */
async function writeInside(repoRoot: string, rel: string, bytes: Buffer): Promise<void> {
  const abs = safeResolve(repoRoot, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  const realRoot = await fs.realpath(repoRoot);
  const realDir = await fs.realpath(path.dirname(abs));
  if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) {
    throw new Error('the folder leads outside the repository');
  }
  const existing = await fs.lstat(abs).catch(() => null);
  if (existing && !existing.isFile()) throw new Error('a link or folder already has this name');
  await fs.writeFile(abs, bytes);
}

export async function copyHandoffImages(opts: {
  design: ProjectReadout;
  repoRoot: string;
  folder: string;
  /** The stored images among these ids, from `exportRuns.getImagesForRun`. */
  getStoredImages: (storageIds: string[]) => Promise<StoredImage[]>;
  /** Test hook. */
  download?: (url: string) => Promise<Buffer>;
}): Promise<CopyImagesResult> {
  const refs = findImageRefsInAll(opts.design.states.map((s) => s.code ?? ''));
  if (refs.length === 0) return { design: opts.design, copied: [], missing: [], failed: [] };

  const stored = await opts.getStoredImages(refs.map((r) => r.storageId));
  const plan = planImageCopies(refs, stored, opts.folder);
  const download = opts.download ?? downloadImage;
  const copied: CopiedImage[] = [];
  const failed: CopyImagesResult['failed'] = [];
  const srcById = new Map<string, string>();
  for (const copy of plan.copies) {
    try {
      const bytes = await download(copy.url);
      await writeInside(opts.repoRoot, copy.path, bytes);
      copied.push({ path: copy.path, bytes });
      srcById.set(copy.storageId, copy.path);
    } catch (err) {
      failed.push({ path: copy.path, error: err instanceof Error ? err.message : String(err) });
    }
  }

  const design: ProjectReadout = {
    ...opts.design,
    states: opts.design.states.map((s) => (s.code ? { ...s, code: rewriteImageSrcs(s.code, srcById) } : s)),
  };
  return { design, copied, missing: plan.missing, failed };
}
