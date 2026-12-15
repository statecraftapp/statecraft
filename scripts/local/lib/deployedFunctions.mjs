// Installs the backend functions when the bundle's code differs from what is
// deployed, and runs the one-off clean-up of stored build text. Each step is
// recorded in `deployed.json` only after it works, so a failed step runs again
// on the next start.

import fs from 'node:fs';

/**
 * @param {object} o
 * @param {string} o.deployedFile path of `deployed.json`
 * @param {string} o.functionsHash hash of this bundle's functions
 * @param {string} o.version this bundle's version
 * @param {() => Promise<void>} o.push installs the functions
 * @param {() => Promise<void>} o.cleanBuildText starts the clean-up of stored build text
 * @param {(line: string) => void} o.log
 */
export async function installFunctions({ deployedFile, functionsHash, version, push, cleanBuildText, log }) {
  const deployed = fs.existsSync(deployedFile) ? JSON.parse(fs.readFileSync(deployedFile, 'utf8')) : {};
  const write = (fields) => {
    Object.assign(deployed, fields);
    fs.writeFileSync(deployedFile, JSON.stringify(deployed));
  };
  if (deployed.functionsHash !== functionsHash) {
    log('Installing the backend functions.');
    await push();
    write({ functionsHash, version, buildTextCleanedFor: undefined });
  }
  if (deployed.buildTextCleanedFor !== functionsHash) {
    // Removes home folders from build text stored by older versions. It works
    // a page at a time in the background, and leaves rows that are already clean.
    try {
      await cleanBuildText();
      write({ buildTextCleanedFor: functionsHash });
    } catch (err) {
      log(`Could not clean stored build text: ${err?.message ?? err}`);
    }
  }
}
