import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parseBuildResourceLimits,
  wrapWithPrlimit,
} from '../buildHost/process.js';

describe('build resource limits', () => {
  it('parses positive integer env vars and ignores invalid or empty values', () => {
    const limits = parseBuildResourceLimits({
      STATECRAFT_BUILD_MAX_MEMORY_MB: '2048',
      STATECRAFT_BUILD_MAX_CPU_SECONDS: '300',
      STATECRAFT_BUILD_MAX_FILE_MB: '0',
      STATECRAFT_BUILD_MAX_PROCS: 'abc',
    });
    assert.deepEqual(limits, {
      maxMemoryMb: 2048,
      maxCpuSeconds: 300,
      maxFileSizeMb: undefined,
      maxProcesses: undefined,
    });
  });

  it('wraps commands with prlimit flags on Linux when limits are set', () => {
    const wrapped = wrapWithPrlimit(
      '/usr/local/bin/statecraft',
      ['design-system', 'build'],
      {
        maxMemoryMb: 2048,
        maxCpuSeconds: 300,
        maxFileSizeMb: 512,
        maxProcesses: 128,
      },
      'linux',
    );
    assert.equal(wrapped.bin, 'prlimit');
    assert.deepEqual(wrapped.args, [
      `--as=${2048 * 1024 * 1024}`,
      '--cpu=300',
      `--fsize=${512 * 1024 * 1024}`,
      '--nproc=128',
      '--',
      '/usr/local/bin/statecraft',
      'design-system',
      'build',
    ]);
  });

  it('leaves commands unwrapped on non-Linux platforms or when no limits are configured', () => {
    const mac = wrapWithPrlimit('node', ['build.js'], { maxMemoryMb: 1024 }, 'darwin');
    assert.equal(mac.bin, 'node');
    assert.deepEqual(mac.args, ['build.js']);

    const empty = wrapWithPrlimit('node', ['build.js'], {}, 'linux');
    assert.equal(empty.bin, 'node');
    assert.deepEqual(empty.args, ['build.js']);
  });
});
