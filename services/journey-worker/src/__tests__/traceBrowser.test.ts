import assert from 'node:assert/strict';
import test from 'node:test';
import { browserLaunchOptions, isMissingBrowserError, noBrowserMessage, runsInDockerImage } from '../trace/capture';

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
  for (const local of [true, false]) assert.match(noBrowserMessage(local), /Pasting the page HTML/);
});

test('Local mode says to install Chrome, in or out of Docker', () => {
  for (const docker of [true, false]) {
    const msg = noBrowserMessage(true, docker);
    assert.match(msg, /Install Chrome/);
    assert.doesNotMatch(msg, /WITH_CHROMIUM|server admin/);
  }
});

test('a team server in the Docker image names the WITH_CHROMIUM build argument', () => {
  const msg = noBrowserMessage(false, true);
  assert.match(msg, /rebuild the image with WITH_CHROMIUM=1/);
  assert.doesNotMatch(msg, /playwright install/);
});

test('a team server outside Docker says to install Chromium for Playwright', () => {
  const msg = noBrowserMessage(false, false);
  assert.match(msg, /install Chromium for Playwright/);
  assert.doesNotMatch(msg, /WITH_CHROMIUM|image/);
});

test('only the Docker image variable marks the worker as running in the image', () => {
  assert.equal(runsInDockerImage({ STATECRAFT_DOCKER_IMAGE: '1' }), true);
  assert.equal(runsInDockerImage({}), false);
  assert.equal(runsInDockerImage({ STATECRAFT_DOCKER_IMAGE: '0' }), false);
});
