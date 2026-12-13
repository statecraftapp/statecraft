import assert from 'node:assert/strict';
import test from 'node:test';
import { baseEnv, localUserEnv, LOCAL_USER_ENV } from '../lib/childEnv.mjs';

const launcher = {
  PATH: '/usr/bin',
  HOME: '/Users/sam',
  GH_TOKEN: 'gho_example',
  GH_HOST: 'github.example.com',
  GH_ENTERPRISE_TOKEN: 'ghe_example',
  GH_CONFIG_DIR: '/Users/sam/.config/gh',
  GLAB_CONFIG_DIR: '/Users/sam/.config/glab-cli',
  GITLAB_TOKEN: 'glpat-example',
  XDG_CONFIG_HOME: '/Users/sam/.config',
  SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
  GIT_SSH_COMMAND: 'ssh -i ~/.ssh/work',
  GIT_CONFIG_GLOBAL: '/Users/sam/.gitconfig-work',
  STATECRAFT_CLAUDE_BIN: '/opt/claude/bin/claude',
  GITHUB_APP_PRIVATE_KEY: 'operator secret',
  AUTH_GITHUB_SECRET: 'operator secret',
};

test('Local mode passes the user sign-ins and tools to agent runs and the local API', () => {
  const env = { ...baseEnv(launcher), ...localUserEnv({ server: false }, launcher) };
  for (const k of LOCAL_USER_ENV) assert.equal(env[k], launcher[k], k);
  assert.equal(env.PATH, '/usr/bin');
});

test('a team server keeps the fixed list and passes none of the user variables', () => {
  const env = { ...baseEnv(launcher), ...localUserEnv({ server: true }, launcher) };
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH']);
});

test('no mode passes the operator secrets', () => {
  for (const server of [true, false]) {
    const env = { ...baseEnv(launcher), ...localUserEnv({ server }, launcher) };
    assert.equal(env.GITHUB_APP_PRIVATE_KEY, undefined);
    assert.equal(env.AUTH_GITHUB_SECRET, undefined);
  }
});

test('Local mode leaves out user variables that are unset or empty', () => {
  assert.deepEqual(localUserEnv({ server: false }, { GH_TOKEN: '', PATH: '/usr/bin' }), {});
});
