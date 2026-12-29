import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { getSwcRootDir } from '../../../../lib/compiler/helpers/get-swc-root-dir.js';
import { Configuration } from '../../../../lib/configuration/index.js';

describe('getSwcRootDir', () => {
  const rootDirOf = (
    sourceRoot: string | undefined,
    options: Record<string, any> = {},
    configuration: Configuration = {},
    appName?: string,
    rootDir?: string,
  ) =>
    getSwcRootDir(
      { rootDir },
      {
        sourceRoot,
        compilerOptions: { builder: { type: 'swc', options } },
        ...configuration,
      } as Required<Configuration>,
      appName,
    );

  it.each(['src', './src', 'src/'])(
    'returns the source root that swc strips ("%s")',
    (sourceRoot) => {
      expect(rootDirOf(sourceRoot)).toBe(resolve('src'));
    },
  );

  it('falls back to "src" like the swc defaults', () => {
    expect(rootDirOf(undefined)).toBe(resolve('src'));
  });

  it('returns undefined when stripLeadingPaths is off', () => {
    expect(rootDirOf('src', { stripLeadingPaths: false })).toBeUndefined();
  });

  it.each([undefined, true])(
    'returns undefined for a nested source root (stripLeadingPaths: %s)',
    (stripLeadingPaths) => {
      expect(
        rootDirOf(
          'apps/api/src',
          stripLeadingPaths ? { stripLeadingPaths } : {},
        ),
      ).toBeUndefined();
    },
  );

  it('follows the rootDir unless stripLeadingPaths is set', () => {
    const rootDir = resolve('.');
    const options = { stripLeadingPaths: true };

    expect(rootDirOf('src', {}, {}, undefined, rootDir)).toBeUndefined();
    expect(rootDirOf('src', options, {}, undefined, rootDir)).toBe(
      resolve('src'),
    );
  });

  it.each(['.', '..'])(
    'returns undefined when the source root is not inside the working directory ("%s")',
    (sourceRoot) => {
      expect(rootDirOf(sourceRoot)).toBeUndefined();
    },
  );

  it('resolves the configuration of the app being built', () => {
    const projects = {
      api: { sourceRoot: 'api' },
      admin: {
        sourceRoot: 'admin',
        compilerOptions: {
          builder: { type: 'swc', options: { stripLeadingPaths: false } },
        },
      },
    } as Configuration['projects'];

    expect(rootDirOf('src', {}, { projects }, 'api')).toBe(resolve('api'));
    expect(rootDirOf('src', {}, { projects }, 'admin')).toBeUndefined();
  });
});
