// Trace capture → digest:
// - URL: headless Playwright/Chromium renders the page, serializes a computed-DOM
//   digest in-page, and takes a viewport screenshot for multimodal grounding.
// - HTML: jsdom parses pasted markup into a static digest (private-page / no-Chromium fallback).
//
// Digests are untrusted page content and must be wrapped with `wrapUntrusted` by callers.
// SSRF is checked at create time and again at fetch time on every request and final redirect target.

import { lookup } from "node:dns/promises";
import { JSDOM } from "jsdom";
import {
  checkUrlForSsrf,
  isBlockedHost,
  privateHostsAllowed,
} from "../../../../backend/lib/ssrfGuard.js";

// Local mode and opted-in team servers allow private hosts (see ssrfGuard.ts).
// The launcher passes STATECRAFT_ALLOW_PRIVATE_HOSTS to the worker.
const SSRF_OPTS = { allowPrivate: privateHostsAllowed(process.env) };
import { log } from "../log.js";
import { isLocalSingleUser } from "../config.js";

// Resolve a host to every A/AAAA address and report whether any is private.
// This is the real DNS-rebinding / private-A-record defense: a hostname string
// (all `page.url()` / `checkUrlForSsrf` can see) reveals nothing, since the
// danger is the address it resolves to. Literal IPs are checked directly (no
// DNS). Fails closed: a resolution error means "don't fetch". Cached per host
// for the life of a capture so the per-request route hook below stays cheap.
const resolveCache = new Map<string, boolean>();
async function hostResolvesPrivate(host: string): Promise<boolean> {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (isBlockedHost(h, SSRF_OPTS)) return true; // literal private IP / known-internal name
  // A public literal IP needs no DNS lookup.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":")) return false;
  const cached = resolveCache.get(h);
  if (cached !== undefined) return cached;
  let priv: boolean;
  try {
    const addrs = await lookup(h, { all: true });
    priv = addrs.length === 0 || addrs.some((a) => isBlockedHost(a.address, SSRF_OPTS));
  } catch {
    priv = true; // can't resolve → refuse
  }
  resolveCache.set(h, priv);
  return priv;
}

export interface CaptureResult {
  // The computed-DOM digest fed to the agent (untrusted, wrapped by the caller).
  digest: string;
  // The page <title>, used to name a new project + label the run.
  title?: string;
  // Multimodal grounding for the model (base64) plus, for paths that produce
  // the bytes locally (headless), a `buffer` the caller uploads to storage.
  // The `client` path omits `buffer`: the extension already uploaded the
  // screenshot at create time, so this carries only the base64 for grounding.
  screenshot?: {
    mediaType: "image/png" | "image/jpeg";
    base64: string;
    buffer?: Buffer;
  };
  // Which path produced this, surfaced in the transcript. `client` = a digest
  // built in the user's browser by the extension (no server-side render).
  mode: "headless" | "jsdom" | "client";
}

export class CaptureError extends Error {
  constructor(
    message: string,
    readonly kind:
      | "ssrf"
      | "no_chromium"
      | "nav_failed"
      | "timeout"
      | "empty"
      | "bad_input",
  ) {
    super(message);
    this.name = "CaptureError";
  }
}

const NAV_TIMEOUT_MS = 30_000;
const VIEWPORT = { width: 1280, height: 1600 };
// Anthropic caps image size; a viewport PNG is usually well under this, but a
// dense page can exceed it. Above this we store the screenshot but don't feed
// it to the model (the digest still carries the structure).
const MAX_MODEL_IMAGE_BASE64 = 3_600_000;
const MAX_DIGEST_CHARS = 60_000;

export interface CaptureIntent {
  kind: "url" | "html" | "client";
  url?: string;
  html?: string;
  // `client` kind (extension): the pre-built digest + the page URL, plus a
  // signed URL to the screenshot the extension already uploaded (grounding).
  digest?: string;
  sourceUrl?: string;
  screenshotUrl?: string | null;
  note?: string;
}

export async function capturePage(
  intent: CaptureIntent,
): Promise<CaptureResult> {
  if (intent.kind === "url") {
    if (!intent.url) throw new CaptureError("No URL provided.", "bad_input");
    return captureUrl(intent.url);
  }
  if (intent.kind === "client") {
    return captureClient(intent);
  }
  if (!intent.html || !intent.html.trim()) {
    throw new CaptureError("No HTML provided.", "bad_input");
  }
  return capturePastedHtml(intent.html);
}

// -- Client capture (browser extension) ---------------------------------------
// The extension computes styles and screenshots in the user's browser (handling
// logged-in/private pages with no server-side render or SSRF surface). Use the
// digest as-is and best-effort fetch the uploaded screenshot for grounding.
export async function captureClient(
  intent: CaptureIntent,
): Promise<CaptureResult> {
  const digest = intent.digest ?? "";
  if (!digest.trim())
    throw new CaptureError("No captured digest provided.", "bad_input");

  let title: string | undefined;
  if (intent.sourceUrl) {
    try {
      title = `Traced: ${new URL(intent.sourceUrl).hostname}`;
    } catch {
      /* leave undefined; deriveProjectName falls back */
    }
  }

  // Fetch the screenshot the extension uploaded at create time. Best-effort:
  // grounding is a bonus, the digest already carries structure + resolved
  // styles, so a fetch failure must not fail the run.
  let screenshot: CaptureResult["screenshot"];
  if (intent.screenshotUrl) {
    try {
      const res = await fetch(intent.screenshotUrl);
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        // The bytes came from a client upload (a caller-supplied storageId), so
        // don't trust the content-type header: sniff the magic bytes and bound
        // the size before feeding it to the model as an image. A non-image or
        // oversized blob degrades to "no screenshot" rather than being passed
        // through.
        const isPng =
          buf.length > 8 &&
          buf[0] === 0x89 &&
          buf[1] === 0x50 &&
          buf[2] === 0x4e &&
          buf[3] === 0x47;
        const isJpeg =
          buf.length > 3 &&
          buf[0] === 0xff &&
          buf[1] === 0xd8 &&
          buf[2] === 0xff;
        const MAX_SCREENSHOT_BYTES = 6_000_000;
        if ((isPng || isJpeg) && buf.length <= MAX_SCREENSHOT_BYTES) {
          // Omit `buffer`: the screenshot is already stored (screenshotStorageId
          // was set at create time), so the caller must not re-upload it.
          screenshot = {
            mediaType: isJpeg ? "image/jpeg" : "image/png",
            base64: buf.toString("base64"),
          };
        } else {
          log.error(
            "trace client screenshot rejected (not a bounded png/jpeg)",
            {
              bytes: buf.length,
              isPng,
              isJpeg,
            },
          );
        }
      }
    } catch (err) {
      log.error("trace client screenshot fetch failed", { error: String(err) });
    }
  }

  return { digest: clip(digest), title, screenshot, mode: "client" };
}

// -- Pasted HTML (jsdom) ------------------------------------------------------

export function capturePastedHtml(html: string): CaptureResult {
  let dom: JSDOM;
  try {
    dom = new JSDOM(html, { runScripts: "outside-only" });
  } catch (err) {
    throw new CaptureError(
      `Failed to parse pasted HTML: ${err instanceof Error ? err.message : String(err)}`,
      "bad_input",
    );
  }
  const doc = dom.window.document;
  const title = doc.title?.trim() || undefined;
  const digest = serializeStaticDom(doc);
  if (!digest.trim())
    throw new CaptureError("Pasted HTML produced an empty digest.", "empty");
  return { digest: clip(digest), title, mode: "jsdom" };
}

// Walk the jsdom tree (no computed styles, since there's no layout engine) and emit
// a bounded outline: tag, id/class, inline style, and text. Enough for the
// agent to reconstruct structure + intent; colors come from inline styles /
// classNames where present.
function serializeStaticDom(doc: Document): string {
  const body = doc.body;
  if (!body) return "";
  const lines: string[] = [];
  const SKIP = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEMPLATE",
    "SVG",
    "PATH",
    "LINK",
    "META",
  ]);
  let count = 0;
  const MAX_NODES = 1200;

  const walk = (el: Element, depth: number) => {
    if (count >= MAX_NODES || depth > 24) return;
    const tag = el.tagName.toUpperCase();
    if (SKIP.has(tag)) return;
    count++;
    const indent = "  ".repeat(Math.min(depth, 16));
    const attrs: string[] = [];
    const id = el.getAttribute("id");
    const cls = el.getAttribute("class");
    const style = el.getAttribute("style");
    const href = el.getAttribute("href");
    const src = el.getAttribute("src");
    const alt = el.getAttribute("alt");
    const type = el.getAttribute("type");
    const placeholder = el.getAttribute("placeholder");
    const role = el.getAttribute("role");
    if (id) attrs.push(`#${id}`);
    if (cls) attrs.push(`.${cls.trim().split(/\s+/).slice(0, 8).join(".")}`);
    if (role) attrs.push(`role=${role}`);
    if (type) attrs.push(`type=${type}`);
    if (placeholder)
      attrs.push(`placeholder=${JSON.stringify(clipShort(placeholder))}`);
    if (href) attrs.push(`href=${JSON.stringify(clipShort(href))}`);
    if (src) attrs.push(`src=${JSON.stringify(clipShort(src))}`);
    if (alt) attrs.push(`alt=${JSON.stringify(clipShort(alt))}`);
    if (style) attrs.push(`style=${JSON.stringify(clipShort(style, 200))}`);

    // Direct text (not from element children).
    const directText = Array.from(el.childNodes)
      .filter((n) => n.nodeType === 3)
      .map((n) => (n.textContent ?? "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join(" ");
    const textPart = directText ? `  "${clipShort(directText, 160)}"` : "";

    lines.push(
      `${indent}<${tag.toLowerCase()}${attrs.length ? " " + attrs.join(" ") : ""}>${textPart}`,
    );
    for (const child of Array.from(el.children)) walk(child, depth + 1);
  };
  walk(body, 0);
  return lines.join("\n");
}

// -- URL (headless Chromium via Playwright) -----------------------------------

/**
 * How to launch the browser for a URL capture. Local mode uses the Google
 * Chrome installed on the Mac, so the desktop app ships no browser. A team
 * server uses Playwright's own Chromium. The Docker image installs it only
 * when built with `WITH_CHROMIUM=1`.
 */
export function browserLaunchOptions(localMode: boolean): { headless: true; channel?: "chrome" } {
  return localMode ? { headless: true, channel: "chrome" } : { headless: true };
}

/** True when the worker runs in Statecraft's Docker image, which sets `STATECRAFT_DOCKER_IMAGE=1`. */
export function runsInDockerImage(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.STATECRAFT_DOCKER_IMAGE === "1";
}

/**
 * What to tell the user when there is no browser to capture with. The
 * `WITH_CHROMIUM` build argument is named only in the Docker image, because
 * a team server run outside Docker has no image to rebuild.
 */
export function noBrowserMessage(localMode: boolean, inDockerImage: boolean = runsInDockerImage()): string {
  if (localMode) {
    return (
      "Tracing a web address needs Google Chrome on this Mac. Install Chrome, then try again. " +
      "Pasting the page HTML works without it."
    );
  }
  const fix = inDockerImage
    ? "Ask your server admin to rebuild the image with WITH_CHROMIUM=1. "
    : "Ask your server admin to install Chromium for Playwright with `npx playwright install --with-deps chromium`. ";
  return "Tracing a web address needs Chromium, which this server does not have. " + fix + "Pasting the page HTML works without it.";
}

/** Did the launch fail because the browser is not installed? */
export function isMissingBrowserError(message: string): boolean {
  return /executable doesn't exist|distribution '[^']*' is not found|looks like playwright .* was just installed|please run the following command to download new browsers/i.test(
    message,
  );
}

const BROWSER_IDLE_TIMEOUT_MS = 60_000;

export interface PoolBrowserContext {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  addInitScript(fn: () => void): Promise<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  newPage(): Promise<any>;
  close(): Promise<void>;
}

export interface PoolBrowser {
  isConnected(): boolean;
  newContext(options?: Record<string, unknown>): Promise<PoolBrowserContext>;
  close(): Promise<void>;
  on?(event: "disconnected", listener: () => void): void;
}

export interface CaptureBrowserPool {
  withContext<T>(
    localMode: boolean,
    contextOptions: Record<string, unknown>,
    fn: (context: PoolBrowserContext) => Promise<T>,
  ): Promise<T>;
  close(): Promise<void>;
}

/**
 * Lazy single-browser pool for headless captures. Reuses one warm Chromium
 * process across captures while isolating every capture in its own fresh
 * `BrowserContext` (closed in `finally`), relaunches if the browser
 * disconnects, and shuts down after an idle timeout so idle workers do not
 * hold Chromium memory indefinitely.
 */
export function createCaptureBrowserPool(opts: {
  launch: (localMode: boolean) => Promise<PoolBrowser>;
  idleTimeoutMs?: number;
}): CaptureBrowserPool {
  const idleTimeoutMs = opts.idleTimeoutMs ?? BROWSER_IDLE_TIMEOUT_MS;
  let browser: PoolBrowser | null = null;
  let browserLocalMode: boolean | null = null;
  let launchPromise: Promise<PoolBrowser> | null = null;
  let launchLocalMode: boolean | null = null;
  let activeContexts = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;

  function clearIdleTimer(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleClose(): void {
    clearIdleTimer();
    if (activeContexts > 0 || !browser || !browser.isConnected()) return;
    if (idleTimeoutMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (activeContexts === 0) void close();
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  function attachDisconnectListener(b: PoolBrowser): void {
    b.on?.("disconnected", () => {
      if (browser === b) {
        browser = null;
        browserLocalMode = null;
        clearIdleTimer();
      }
    });
  }

  async function acquireBrowser(localMode: boolean): Promise<PoolBrowser> {
    if (browser) {
      if (browser.isConnected() && browserLocalMode === localMode) {
        return browser;
      }
      const stale = browser;
      browser = null;
      browserLocalMode = null;
      if (stale.isConnected()) {
        await stale.close().catch(() => undefined);
      }
    }

    if (launchPromise) {
      if (launchLocalMode === localMode) {
        return launchPromise;
      }
      // Wait for an in-flight launch for another mode, then replace it.
      const other = await launchPromise.catch(() => null);
      if (other && (browser as PoolBrowser | null) === other) {
        browser = null;
        browserLocalMode = null;
        if (other.isConnected()) {
          await other.close().catch(() => undefined);
        }
      }
    }

    const launchGen = generation;
    launchLocalMode = localMode;
    const pending = opts
      .launch(localMode)
      .then(async (launched) => {
        if (launchPromise === pending) {
          launchPromise = null;
          launchLocalMode = null;
        }
        if (generation !== launchGen) {
          await launched.close().catch(() => undefined);
          throw new Error("Capture browser pool was closed during launch.");
        }
        browser = launched;
        browserLocalMode = localMode;
        attachDisconnectListener(launched);
        return launched;
      })
      .catch((err) => {
        if (launchPromise === pending) {
          launchPromise = null;
          launchLocalMode = null;
        }
        throw err;
      });
    launchPromise = pending;
    return pending;
  }

  async function close(): Promise<void> {
    generation++;
    clearIdleTimer();
    const toClose = browser;
    const inFlight = launchPromise;
    browser = null;
    browserLocalMode = null;
    launchPromise = null;
    launchLocalMode = null;
    if (toClose) {
      await toClose.close().catch(() => undefined);
    }
    if (inFlight) {
      await inFlight.then(
        (b) => b.close().catch(() => undefined),
        () => undefined,
      );
    }
  }

  async function withContext<T>(
    localMode: boolean,
    contextOptions: Record<string, unknown>,
    fn: (context: PoolBrowserContext) => Promise<T>,
  ): Promise<T> {
    clearIdleTimer();
    activeContexts++;
    let context: PoolBrowserContext | null = null;
    try {
      let b = await acquireBrowser(localMode);
      try {
        context = await b.newContext(contextOptions);
      } catch (err) {
        if (!b.isConnected()) {
          if (browser === b) {
            browser = null;
            browserLocalMode = null;
          }
          b = await acquireBrowser(localMode);
          context = await b.newContext(contextOptions);
        } else {
          throw err;
        }
      }
      return await fn(context);
    } finally {
      if (context) await context.close().catch(() => undefined);
      activeContexts = Math.max(0, activeContexts - 1);
      if (activeContexts === 0) scheduleIdleClose();
    }
  }

  return { withContext, close };
}

async function launchPlaywrightBrowser(localMode: boolean): Promise<PoolBrowser> {
  // Optional dependency, loaded lazily so the worker still boots (and the
  // pasted-HTML path still works) on an image without Playwright/Chromium. A
  // non-literal specifier keeps this out of the type-checker's module graph.
  const spec = "playwright";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pw: any;
  try {
    pw = await import(/* @vite-ignore */ spec);
  } catch {
    throw new CaptureError(noBrowserMessage(localMode), "no_chromium");
  }
  try {
    return (await pw.chromium.launch(browserLaunchOptions(localMode))) as PoolBrowser;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isMissingBrowserError(msg)) {
      throw new CaptureError(noBrowserMessage(localMode), "no_chromium");
    }
    throw err;
  }
}

const defaultBrowserPool = createCaptureBrowserPool({
  launch: launchPlaywrightBrowser,
  idleTimeoutMs: BROWSER_IDLE_TIMEOUT_MS,
});

/** Close the shared headless capture browser if one is currently warm. */
export async function closeCaptureBrowser(): Promise<void> {
  await defaultBrowserPool.close();
}

async function captureUrl(rawUrl: string): Promise<CaptureResult> {
  const pre = checkUrlForSsrf(rawUrl, SSRF_OPTS);
  if (!pre.ok) throw new CaptureError(pre.message ?? "URL rejected.", "ssrf");

  // Fail fast before spinning up a browser: resolve the initial host and
  // reject if it points anywhere private/internal (a hostname with a private
  // A-record slips past the string-only `checkUrlForSsrf`).
  const initialHost = new URL(rawUrl).hostname;
  if (await hostResolvesPrivate(initialHost)) {
    throw new CaptureError(
      `Refusing to capture: ${initialHost} resolves to a private / internal address.`,
      "ssrf",
    );
  }

  const localMode = isLocalSingleUser();
  const contextOptions = {
    viewport: VIEWPORT,
    // A normal desktop UA so sites don't serve a bot/blank shell.
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/125.0 Safari/537.36 StatecraftTrace/1.0",
  };

  return defaultBrowserPool.withContext(localMode, contextOptions, async (context) => {
    // `inPageDigest` is serialized and re-evaluated inside the page, so it must
    // reference nothing from module scope. It doesn't in the source, but the
    // worker runs under tsx, whose esbuild pass has `keepNames` on, and that
    // rewrites every named function/arrow to `__name(fn, 'fn')`. `__name` is a
    // module-scope helper, so the serialized body carries an invisible closure
    // ref that throws `ReferenceError: __name is not defined` in the page.
    // Define an identity shim before any page script runs (init scripts survive
    // navigations and redirects, unlike a one-off evaluate).
    await context.addInitScript(() => {
      const g = globalThis as unknown as { __name?: (fn: unknown) => unknown };
      if (typeof g.__name !== "function") g.__name = (fn: unknown) => fn;
    });

    const page = await context.newPage();

    // Block non-http(s) and private/internal destinations on every request
    // (top-level, redirects, and page-initiated subresources like fetch/XHR/img).
    // Residual: Node and Chromium resolve DNS separately, leaving a narrow
    // rebinding window; production relies on worker egress restrictions (trace.md).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.route("**/*", async (route: any) => {
      try {
        const reqUrl = new URL(route.request().url());
        if (reqUrl.protocol !== "http:" && reqUrl.protocol !== "https:") {
          return await route.abort("blockedbyclient");
        }
        if (await hostResolvesPrivate(reqUrl.hostname)) {
          return await route.abort("blockedbyclient");
        }
        return await route.continue();
      } catch {
        return await route.abort("blockedbyclient");
      }
    });

    // Backstop: after navigation, re-check the final host string too.
    let response;
    try {
      response = await page.goto(rawUrl, {
        waitUntil: "networkidle",
        timeout: NAV_TIMEOUT_MS,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new CaptureError(
        /timeout/i.test(msg)
          ? `Navigation timed out after ${NAV_TIMEOUT_MS}ms.`
          : `Navigation failed: ${msg}`,
        /timeout/i.test(msg) ? "timeout" : "nav_failed",
      );
    }

    // Fetch-time SSRF re-check on the final url (redirects resolved). The
    // route hook already blocked private hops at the socket, but re-check the
    // resolved final host as defense-in-depth.
    const finalUrl = page.url();
    let finalHost: string;
    try {
      finalHost = new URL(finalUrl).hostname.toLowerCase();
    } catch {
      throw new CaptureError(
        `Could not parse final URL: ${finalUrl}`,
        "nav_failed",
      );
    }
    if (await hostResolvesPrivate(finalHost)) {
      throw new CaptureError(
        `Refusing to capture: the URL resolved/redirected to a private host (${finalHost}).`,
        "ssrf",
      );
    }

    if (response && response.status() >= 400) {
      throw new CaptureError(
        `Page returned HTTP ${response.status()} ${response.statusText()}.`,
        "nav_failed",
      );
    }

    // Give client-rendered content a beat to settle beyond networkidle.
    await page.waitForTimeout(600).catch(() => undefined);

    const { digest, title } = (await page.evaluate(inPageDigest, {
      maxNodes: 1400,
      maxChars: MAX_DIGEST_CHARS,
    })) as { digest: string; title: string };

    if (!digest || !digest.trim()) {
      throw new CaptureError(
        "The page produced an empty digest (blank or bot-blocked?).",
        "empty",
      );
    }

    const buffer: Buffer = await page.screenshot({
      type: "png",
      fullPage: false,
    });
    const base64 = buffer.toString("base64");

    return {
      digest: clip(digest),
      title: title?.trim() || undefined,
      screenshot: { mediaType: "image/png", base64, buffer },
      mode: "headless",
    };
  });
}

// Serialized and run inside the page by Playwright. Must be self-contained
// (no closure refs). Walks the rendered DOM, reads getComputedStyle for
// structurally-significant nodes, and emits a bounded outline the extract agent
// can reconstruct from. Returns { digest, title }.
function inPageDigest(opts: { maxNodes: number; maxChars: number }): {
  digest: string;
  title: string;
} {
  const SKIP = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEMPLATE",
    "LINK",
    "META",
    "HEAD",
    "SVG",
    "PATH",
  ]);
  const lines: string[] = [];
  let count = 0;

  const short = (s: string, n = 160) => {
    const flat = (s || "").replace(/\s+/g, " ").trim();
    return flat.length > n ? flat.slice(0, n) + "…" : flat;
  };
  const isVisible = (el: Element): boolean => {
    const cs = window.getComputedStyle(el);
    if (
      cs.display === "none" ||
      cs.visibility === "hidden" ||
      Number(cs.opacity) === 0
    )
      return false;
    const r = (el as HTMLElement).getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  // Omit per-node color literals so the model translates into the target design
  // system's tokens instead of cloning source colors. Emit only relative layout
  // and hierarchy signals per node, and summarize the palette qualitatively.
  const palette = {
    bg: new Map<string, number>(),
    fg: new Map<string, number>(),
  };
  const bump = (m: Map<string, number>, k: string) =>
    m.set(k, (m.get(k) ?? 0) + 1);

  const styleBitsOf = (el: Element): string => {
    const cs = window.getComputedStyle(el);
    const bits: string[] = [];
    const bg = cs.backgroundColor;
    if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent")
      bump(palette.bg, bg);
    if (cs.color) bump(palette.fg, cs.color);

    // Type as hierarchy, not px. Buckets are relative to a 16px root.
    const fs = parseFloat(cs.fontSize);
    if (fs >= 30) bits.push("type:display");
    else if (fs >= 22) bits.push("type:heading");
    else if (fs >= 18) bits.push("type:subheading");
    else if (fs && fs < 13) bits.push("type:fine");

    const fw = parseFloat(cs.fontWeight);
    if (fw >= 600) bits.push("emphasis:strong");

    if (cs.display && ["flex", "grid", "inline-flex"].includes(cs.display))
      bits.push(`display:${cs.display}`);
    if (cs.borderRadius && cs.borderRadius !== "0px") bits.push("rounded");
    return bits.join(" ");
  };

  // Describe the palette qualitatively (light/dark surface and saturated accent
  // presence) rather than listing color values, so the model maps onto the
  // target design system's tokens instead of copying source hex codes.
  const renderPalette = (): string => {
    const parse = (c: string) =>
      (c.match(/\d+/g) ?? []).slice(0, 3).map(Number);
    const luma = (c: string) => {
      const [r, g, b] = parse(c);
      return r === undefined ? null : (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    };
    const sat = (c: string) => {
      const [r, g, b] = parse(c);
      if (r === undefined) return 0;
      const mx = Math.max(r, g, b);
      const mn = Math.min(r, g, b);
      return mx === 0 ? 0 : (mx - mn) / mx;
    };
    let domBg: string | null = null;
    let domCount = -1;
    for (const [c, n] of palette.bg) {
      if (n > domCount) {
        domCount = n;
        domBg = c;
      }
    }
    const bgLuma = domBg ? luma(domBg) : null;
    const accented = Array.from(palette.bg.entries()).some(
      ([c, n]) => n >= 3 && sat(c) > 0.5,
    );

    const notes = [
      bgLuma === null
        ? null
        : bgLuma < 0.5
          ? "The source renders on a DARK surface."
          : "The source renders on a LIGHT surface.",
      accented ? "It leans on a saturated brand accent for emphasis." : null,
    ].filter(Boolean);
    if (!notes.length) return "";

    return [
      "# The source's look, described (no values given, by design)",
      ...notes,
      "Reproduce the light/dark INTENT using the design system's own tokens — pick the",
      "token that plays each role. The source's actual color values are deliberately",
      "not provided: they belong to another brand, and this is a translation.",
      "",
      "# Structure",
      "",
    ].join("\n");
  };

  const walk = (el: Element, depth: number) => {
    if (count >= opts.maxNodes || depth > 26) return;
    const tag = el.tagName.toUpperCase();
    if (SKIP.has(tag)) return;
    if (!isVisible(el)) return;
    count++;
    const indent = "  ".repeat(Math.min(depth, 18));
    const attrs: string[] = [];
    const id = el.getAttribute("id");
    const cls = el.getAttribute("class");
    const role = el.getAttribute("role");
    const href = el.getAttribute("href");
    const src = (el as HTMLImageElement).currentSrc || el.getAttribute("src");
    const alt = el.getAttribute("alt");
    const type = el.getAttribute("type");
    const placeholder = el.getAttribute("placeholder");
    if (id) attrs.push(`#${id}`);
    if (cls && typeof cls === "string")
      attrs.push(`.${cls.trim().split(/\s+/).slice(0, 8).join(".")}`);
    if (role) attrs.push(`role=${role}`);
    if (type) attrs.push(`type=${type}`);
    if (placeholder) attrs.push(`ph=${JSON.stringify(short(placeholder, 60))}`);
    if (href) attrs.push(`href=${JSON.stringify(short(href, 80))}`);
    if (src) attrs.push(`src=${JSON.stringify(short(src, 100))}`);
    if (alt) attrs.push(`alt=${JSON.stringify(short(alt, 80))}`);
    const styleBits = styleBitsOf(el);
    if (styleBits) attrs.push(`{${styleBits}}`);

    const directText = Array.from(el.childNodes)
      .filter((n) => n.nodeType === 3)
      .map((n) => (n.textContent || "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join(" ");
    const textPart = directText ? `  "${short(directText)}"` : "";

    lines.push(
      `${indent}<${tag.toLowerCase()}${attrs.length ? " " + attrs.join(" ") : ""}>${textPart}`,
    );
    const children = Array.from(el.children);
    for (const child of children) walk(child, depth + 1);
  };

  if (document.body) walk(document.body, 0);
  let digest = renderPalette() + lines.join("\n");
  if (digest.length > opts.maxChars)
    digest = digest.slice(0, opts.maxChars) + "\n…(digest truncated)";
  return { digest, title: document.title || "" };
}

function clip(s: string): string {
  return s.length > MAX_DIGEST_CHARS
    ? s.slice(0, MAX_DIGEST_CHARS) + "\n…(truncated)"
    : s;
}
function clipShort(s: string, n = 100): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > n ? flat.slice(0, n) + "…" : flat;
}

// Re-exported so callers can size-gate the model-fed image consistently.
export { MAX_MODEL_IMAGE_BASE64 };
