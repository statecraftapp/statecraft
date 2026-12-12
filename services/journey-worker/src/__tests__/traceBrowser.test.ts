import assert from 'node:assert/strict';
import test from 'node:test';
import { browserLaunchOptions, isMissingBrowserError, noBrowserMessage } from '../trace/capture';

test('Local mode launches the installed Google Chrome', () => {
  assert.deepEqual(browserLaunchOptions(true), { headless: true, channel: 'chrome' });
  assert.deepEqual(browserLaunchOptions(false), { headless: true });
});

test('a missing browser is recognised from Playwright launch errors', () => {
  assert.ok(
    isMissingBrowserError(
      "browserType.launch: Chromium distribution 'chrome' is not found at /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ),
  );
  assert.ok(
    isMissingBrowserError(
      "browserType.launch: Executable doesn't exist at /opt/ms-playwright/chromium-1140/chrome-linux/chrome",
    ),
  );
  assert.ok(!isMissingBrowserError('browserType.launch: Target page, context or browser has been closed'));
});

test('the message names the missing browser and the HTML fallback', () => {
  assert.match(noBrowserMessage(true), /Google Chrome/);
  assert.match(noBrowserMessage(false), /WITH_CHROMIUM=1/);
  for (const local of [true, false]) assert.match(noBrowserMessage(local), /Pasting the page HTML/);
});
