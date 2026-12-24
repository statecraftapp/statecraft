// Play in Local mode must run its frame on the canvas origin, never on the
// editor's origin (issue #311). These tests cover the editor side of that
// split and the frame messages the canvas side reads.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const EDITOR = 'http://editor.localhost:6310';
const CANVAS = 'http://canvas.localhost:6311';

// `runtimeConfig()` reads the launcher's injected config from `window`.
(globalThis as unknown as { window: unknown }).window = {
  __STATECRAFT_CONFIG__: { editorOrigin: EDITOR, canvasOrigin: CANVAS, localMode: true },
};

const { acceptSurfaceReady, buildCanvasSurfaceUrl, SURFACE_READY } = await import(
  '../../bridge/surfaceBridge'
);
const { readFrameMessage } = await import('../../components/frameHost/useFrameMountStatus');
const { listenToPlaySurface, sendPlayRender, INITIAL_PLAY_STATUS } = await import(
  '../playSurfaceHost'
);

const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');

// A stand-in for a frame's `Window`. The checks compare identity only.
const fakeWindow = () => ({}) as unknown as Window;

const ready = { type: SURFACE_READY, surface: 'play', instanceId: 'abc' };

test('in-app Play renders through the canvas-origin host', () => {
  const src = read('play/InAppPlay.tsx');
  assert.match(src, /<CanvasSurfaceFrame\s+surface="play"/);
  assert.doesNotMatch(src, /IframeStateFrame'/);
  assert.equal(buildCanvasSurfaceUrl('play'), `${CANVAS}/?surface=play`);
});

test('only canvas-origin code and the public Play viewer mount IframeStateFrame', () => {
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__') walk(abs);
        continue;
      }
      if (!/\.tsx?$/.test(entry.name)) continue;
      const rel = path.relative(srcRoot, abs).split(path.sep).join('/');
      if (rel.startsWith('canvas/')) continue;
      // The public Play viewer is served on the canvas origin on a team
      // server and on `play.localhost` on one machine.
      if (rel === 'play/PublicPlayRoute.tsx') continue;
      const src = fs.readFileSync(abs, 'utf8');
      const valueImport = /import\s+\{[^}]*\bIframeStateFrame\b[^}]*\}\s+from\s+['"][^'"]*IframeStateFrame['"]/;
      if (valueImport.test(src)) offenders.push(rel);
    }
  };
  walk(srcRoot);
  assert.deepEqual(offenders, []);
});

test('accepts the ready message from the Play frame on the canvas origin', () => {
  const frameWindow = fakeWindow();
  const got = acceptSurfaceReady(
    { origin: CANVAS, source: frameWindow, data: ready },
    { frameWindow, canvasOrigin: CANVAS, editorOrigin: EDITOR, surface: 'play' },
  );
  assert.deepEqual(got, ready);
});

test('ignores a ready message from another window', () => {
  const got = acceptSurfaceReady(
    { origin: CANVAS, source: fakeWindow(), data: ready },
    { frameWindow: fakeWindow(), canvasOrigin: CANVAS, editorOrigin: EDITOR, surface: 'play' },
  );
  assert.equal(got, null);
});

test('ignores a ready message from the editor origin or any other origin', () => {
  const frameWindow = fakeWindow();
  const expected = { frameWindow, canvasOrigin: CANVAS, editorOrigin: EDITOR, surface: 'play' as const };
  assert.equal(acceptSurfaceReady({ origin: EDITOR, source: frameWindow, data: ready }, expected), null);
  assert.equal(acceptSurfaceReady({ origin: 'null', source: frameWindow, data: ready }, expected), null);
  assert.equal(
    acceptSurfaceReady({ origin: 'http://evil.localhost', source: frameWindow, data: ready }, expected),
    null,
  );
});

test('ignores the editor origin even when the canvas origin is set to the same value', () => {
  const frameWindow = fakeWindow();
  const got = acceptSurfaceReady(
    { origin: EDITOR, source: frameWindow, data: ready },
    { frameWindow, canvasOrigin: EDITOR, editorOrigin: EDITOR, surface: 'play' },
  );
  assert.equal(got, null);
});

test('ignores a ready message for another surface or with no frame window', () => {
  const frameWindow = fakeWindow();
  const tile = { ...ready, surface: 'tile' };
  assert.equal(
    acceptSurfaceReady(
      { origin: CANVAS, source: frameWindow, data: tile },
      { frameWindow, canvasOrigin: CANVAS, editorOrigin: EDITOR, surface: 'play' },
    ),
    null,
  );
  assert.equal(
    acceptSurfaceReady(
      { origin: CANVAS, source: null, data: ready },
      { frameWindow: null, canvasOrigin: CANVAS, editorOrigin: EDITOR, surface: 'play' },
    ),
    null,
  );
});

test('receives Vue ready and mounted messages from the state frame', () => {
  const inner = fakeWindow();
  assert.deepEqual(readFrameMessage({ source: inner, data: { type: 'sc:vue-ready' } }, inner), {
    stage: 'rendering',
  });
  assert.deepEqual(readFrameMessage({ source: inner, data: { type: 'sc:vue-mounted' } }, inner), {
    stage: 'mounted',
  });
  assert.deepEqual(
    readFrameMessage({ source: inner, data: { type: 'sc:vue-error', message: 'Boom' } }, inner),
    { error: 'Boom' },
  );
});

test('a Vue render error stays shown after the frame reports mounted', () => {
  const inner = fakeWindow();
  let error: string | null = null;
  for (const data of [
    { type: 'sc:vue-ready' },
    { type: 'sc:vue-error', message: "Cannot read properties of undefined (reading 'forced')" },
    { type: 'sc:vue-mounted' },
  ]) {
    const update = readFrameMessage({ source: inner, data }, inner);
    if (update && update.error !== undefined) error = update.error;
  }
  assert.equal(error, "Cannot read properties of undefined (reading 'forced')");
});

test('a clean React render still clears an earlier React error', () => {
  const inner = fakeWindow();
  assert.deepEqual(readFrameMessage({ source: inner, data: { type: 'sc:react-render', error: null } }, inner), {
    error: null,
  });
});

test('ignores state-frame messages from another source', () => {
  const inner = fakeWindow();
  assert.equal(readFrameMessage({ source: fakeWindow(), data: { type: 'sc:vue-mounted' } }, inner), null);
  assert.equal(
    readFrameMessage({ source: fakeWindow(), data: { type: 'sc:vue-error', message: 'x' } }, inner),
    null,
  );
});

test('relays status and transitions from the Play surface port', async () => {
  const channel = new MessageChannel();
  const statuses: unknown[] = [];
  const navigations: string[] = [];
  const stop = listenToPlaySurface(channel.port1, {
    onStatus: (s) => statuses.push(s),
    onNavigate: (id) => navigations.push(id),
  });
  const mounted = { ...INITIAL_PLAY_STATUS, frameReady: true, stage: 'mounted', fontsReady: true };
  channel.port2.postMessage({ kind: 'play:status', ...mounted });
  channel.port2.postMessage({ kind: 'play:navigate', toStateId: 'state-2' });
  channel.port2.postMessage({ kind: 'play:unknown' });
  await new Promise((r) => setTimeout(r, 20));
  stop();
  channel.port1.close();
  channel.port2.close();
  assert.deepEqual(statuses, [mounted]);
  assert.deepEqual(navigations, ['state-2']);
});

test('passes on Escape from the Play surface port', async () => {
  const channel = new MessageChannel();
  let escapes = 0;
  const stop = listenToPlaySurface(channel.port1, {
    onStatus: () => undefined,
    onNavigate: () => undefined,
    onEscape: () => {
      escapes++;
    },
  });
  channel.port2.postMessage({ kind: 'play:escape' });
  await new Promise((r) => setTimeout(r, 20));
  stop();
  channel.port1.close();
  channel.port2.close();
  assert.equal(escapes, 1);
});

test('sends the state to render over the port', async () => {
  const channel = new MessageChannel();
  const got = new Promise((resolve) => {
    channel.port2.onmessage = (e) => resolve(e.data);
  });
  sendPlayRender(channel.port1, {
    stateId: 's1',
    codeToRender: '<Button />',
    framework: 'vue',
    themeMode: 'light',
    transitions: [],
  });
  const msg = await got;
  channel.port1.close();
  channel.port2.close();
  assert.deepEqual(msg, {
    kind: 'play:render',
    stateId: 's1',
    codeToRender: '<Button />',
    framework: 'vue',
    themeMode: 'light',
    transitions: [],
  });
});
