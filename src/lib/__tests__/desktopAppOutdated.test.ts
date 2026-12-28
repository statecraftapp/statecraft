import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { listProjectFolders, readProjectFolder } from '../desktopBridge';

const g = globalThis as unknown as { window?: unknown };

/** Stand in for the Mac app's IPC. `reply` is what `invoke` returns or throws. */
function fakeMacApp(reply: (cmd: string) => unknown) {
  g.window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string) => reply(cmd),
    },
  };
}

afterEach(() => {
  delete g.window;
});

const UPDATE = /Update the Statecraft desktop app to version 3/;

test('a version 2 Mac app without the folder commands is told to update', async () => {
  fakeMacApp((cmd) => {
    throw `Command ${cmd} not found`;
  });
  await assert.rejects(listProjectFolders(), (err: unknown) => {
    assert.match(String((err as Error).message ?? err), UPDATE);
    return true;
  });
  await assert.rejects(readProjectFolder('/x'), (err: unknown) => {
    assert.match(String((err as Error).message ?? err), UPDATE);
    return true;
  });
});

test('the app refusing a command it does not know also says to update', async () => {
  fakeMacApp((cmd) => {
    throw `${cmd} not allowed. Command not found`;
  });
  await assert.rejects(listProjectFolders(), (err: unknown) => {
    assert.match(String((err as Error).message ?? err), UPDATE);
    return true;
  });
});

test('a version 3 Mac app still lists folders and reports its own errors', async () => {
  fakeMacApp(() => []);
  assert.deepEqual(await listProjectFolders(), []);

  fakeMacApp(() => {
    throw 'The sync folder is not set.';
  });
  await assert.rejects(listProjectFolders(), (err: unknown) => {
    assert.equal(String((err as Error).message ?? err), 'The sync folder is not set.');
    return true;
  });
});
