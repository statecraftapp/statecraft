import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubApiUrl, githubHost, githubWebUrl, gitlabHost, gitlabUrl } from '../providerUrls';

test('GitHub and GitLab default to their public services', () => {
  assert.equal(githubWebUrl({}), 'https://github.com');
  assert.equal(githubApiUrl({}), 'https://api.github.com');
  assert.equal(gitlabUrl({}), 'https://gitlab.com');
  assert.equal(githubHost({}), 'github.com');
  assert.equal(gitlabHost({}), 'gitlab.com');
});

test('the settings point GitHub and GitLab at servers an organisation hosts', () => {
  const env = {
    GITHUB_URL: ' https://github.example.com/ ',
    GITHUB_API_URL: 'https://github.example.com/api/v3/',
    GITLAB_URL: 'http://gitlab.internal:8080',
  };
  assert.equal(githubWebUrl(env), 'https://github.example.com');
  assert.equal(githubApiUrl(env), 'https://github.example.com/api/v3');
  assert.equal(gitlabUrl(env), 'http://gitlab.internal:8080');
  assert.equal(githubHost(env), 'github.example.com');
  assert.equal(gitlabHost(env), 'http://gitlab.internal:8080');
});

test('an empty setting falls back to the default', () => {
  assert.equal(gitlabUrl({ GITLAB_URL: '  ' }), 'https://gitlab.com');
});
