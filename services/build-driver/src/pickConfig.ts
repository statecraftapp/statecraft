// Pick one configuration when a config file exports a list of them. Rollup
// configs often do: one for the JavaScript and one for type declarations.
// Some tools export an object of configurations instead, such as
// electron-vite's `{ main, preload, renderer }`. Statecraft does not guess
// which one builds the components: `build.bundlerConfigIndex` names it, as a
// number counting from 0, as a key of the object, or as the `name` of a
// configuration in a list (Rsbuild environments, webpack multi-configs).

import { DriverError, type DriverInput } from './types';

export function pickConfig<T>(value: T | T[], input: DriverInput, describe: (c: T, i: number) => string): T {
  if (typeof input.configIndex === 'string') return pickConfigKey(value, input.configIndex) as T;
  if (!Array.isArray(value)) {
    if (input.configIndex !== undefined && input.configIndex !== 0) {
      throw new DriverError(
        'No configuration at that index',
        `\`build.bundlerConfigIndex\` is ${input.configIndex}, but the config has only one configuration.`,
        'Remove `build.bundlerConfigIndex` from statecraft.yaml.',
      );
    }
    return value;
  }
  if (value.length === 1 && input.configIndex === undefined) return value[0];
  const list = value.map((c, i) => `${i}: ${describe(c, i)}`).join('\n');
  if (input.configIndex === undefined) {
    throw new DriverError(
      'More than one configuration',
      `The config has ${value.length} configurations. Statecraft builds with one:\n${list}`,
      'Set `build.bundlerConfigIndex` in statecraft.yaml to the number of the one that builds your components for the browser.',
    );
  }
  if (input.configIndex >= value.length) {
    throw new DriverError(
      'No configuration at that index',
      `\`build.bundlerConfigIndex\` is ${input.configIndex}, but the config has ${value.length} configurations:\n${list}`,
    );
  }
  return value[input.configIndex];
}

/** The configuration under `key` of an object export. */
export function pickConfigKey(value: unknown, key: string): unknown {
  if (Array.isArray(value)) {
    const found = value.find((c) => c && typeof c === 'object' && (c as { name?: unknown }).name === key);
    if (found) return found;
    const names = value.map((c) => (c && typeof c === 'object' ? (c as { name?: unknown }).name : undefined)).filter((n) => typeof n === 'string');
    throw new DriverError(
      'No configuration with that name',
      names.length
        ? `\`build.bundlerConfigIndex\` is \`${key}\`, but no configuration in the list has that \`name\`. The names are: ${names.join(', ')}.`
        : `\`build.bundlerConfigIndex\` is \`${key}\`, but the configurations in the list have no \`name\`.`,
      names.length ? undefined : 'Use a number for `build.bundlerConfigIndex`, counting from 0.',
    );
  }
  if (!value || typeof value !== 'object') {
    throw new DriverError(
      'No configuration with that name',
      `\`build.bundlerConfigIndex\` is \`${key}\`, but the config exports one configuration.`,
      'Remove `build.bundlerConfigIndex` from statecraft.yaml.',
    );
  }
  const found = (value as Record<string, unknown>)[key];
  if (!found || typeof found !== 'object') {
    const keys = Object.keys(value).join(', ') || 'none';
    throw new DriverError(
      'No configuration with that name',
      `\`build.bundlerConfigIndex\` is \`${key}\`, but the exported object has no key by that name. Its keys are: ${keys}.`,
      'If the config exports a single configuration, remove `build.bundlerConfigIndex` from statecraft.yaml.',
    );
  }
  return found;
}
