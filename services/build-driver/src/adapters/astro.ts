// Astro: build and serve with the Vite config Astro gives its own tools.
//
// An Astro app keeps its Vite settings in `astro.config`, under `vite`, and
// its integrations (such as `@astrojs/react`) add Vite plugins of their own.
// Astro's `getViteConfig` returns that whole config. It exists so that Vitest
// runs with the same settings as the app, and Statecraft uses it the same way.

import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ServeInput } from '../serve';
import { serveWithVite } from '../serve';
import { DriverError, type DriverInput, type DriverSuccess } from '../types';
import { buildWithVite, type PreloadedViteConfig } from './vite';

async function loadAstroVite(input: DriverInput, dev: boolean): Promise<PreloadedViteConfig> {
  const fromRepo = createRequire(path.join(input.configRoot, 'package.json'));
  let configEntry: string;
  let version: string;
  try {
    configEntry = fromRepo.resolve('astro/config');
    version = String(fromRepo('astro/package.json').version ?? '');
  } catch {
    throw new DriverError(
      'Astro is not installed',
      `Could not find the \`astro\` package from \`${input.configRoot}\`.`,
      'Install your dependencies, or check `build.bundlerRoot` in statecraft.yaml.',
    );
  }
  const astroRequire = createRequire(configEntry);
  const vite = await import(pathToFileURL(astroRequire.resolve('vite')).href);
  const { getViteConfig } = await import(pathToFileURL(configEntry).href);
  if (typeof getViteConfig !== 'function') {
    throw new DriverError(
      'This Astro version is not supported',
      `Astro ${version} has no \`getViteConfig\` in \`astro/config\`.`,
      'Statecraft supports Astro 3 or later.',
    );
  }

  // Astro reads `astro.config` from the current folder.
  process.chdir(input.configRoot);
  process.env.NODE_ENV = dev ? 'development' : 'production';
  const command = dev ? 'serve' : 'build';
  const config = await getViteConfig({})({ command, mode: dev ? 'development' : 'production' });
  // Astro builds pages into `_astro`. A design-system bundle uses Statecraft's
  // own output settings.
  delete config.build;
  delete config.environments;
  delete config.configFile;

  return {
    vite,
    version,
    config,
    file: null,
    label: 'Astro',
    bundler: 'astro',
    notes: ["Built with your Astro config's Vite settings and integrations."],
  };
}

export async function buildWithAstro(input: DriverInput): Promise<DriverSuccess> {
  return buildWithVite(input, await loadAstroVite(input, false));
}

export async function serveWithAstro(input: ServeInput): Promise<void> {
  await serveWithVite(input, await loadAstroVite(input, true));
}
