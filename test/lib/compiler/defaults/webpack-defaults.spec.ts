import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Hoisted module mocks. Each test resets the implementation of these
// functions to simulate either a successful require (mock module returned)
// or a failing require (error thrown) for the corresponding peer dep.
const { requireFns } = vi.hoisted(() => {
  return {
    requireFns: {
      webpack: vi.fn(),
      'webpack-node-externals': vi.fn(),
      'tsconfig-paths-webpack-plugin': vi.fn(),
      'fork-ts-checker-webpack-plugin': vi.fn(),
    } as Record<string, ReturnType<typeof vi.fn>>,
  };
});

vi.mock('module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('module')>();
  return {
    ...actual,
    createRequire: (url: string | URL) => {
      const realReq = actual.createRequire(url);
      const mockedReq: any = (id: string) => {
        if (Object.prototype.hasOwnProperty.call(requireFns, id)) {
          return requireFns[id](id);
        }
        return realReq(id);
      };
      mockedReq.resolve = realReq.resolve.bind(realReq);
      mockedReq.resolve.paths = realReq.resolve.paths?.bind(realReq.resolve);
      return mockedReq;
    },
  };
});

// Import AFTER vi.mock so the factory uses the mocked createRequire.
import { webpackDefaultsFactory } from '../../../../lib/compiler/defaults/webpack-defaults.js';
import { TsConfigProvider } from '../../../../lib/compiler/helpers/tsconfig-provider.js';
import { MultiNestCompilerPlugins } from '../../../../lib/compiler/plugins/plugins-loader.js';
import { TypeScriptBinaryLoader } from '../../../../lib/compiler/typescript-loader.js';

const emptyPlugins: MultiNestCompilerPlugins = {
  beforeHooks: [],
  afterHooks: [],
  afterDeclarationsHooks: [],
  readonlyVisitors: [],
};

// vi.fn() can be used with `new`; arrow functions cannot. Webpack and
// rspack both call `new IgnorePlugin(...)` and `new TsconfigPathsPlugin(...)`,
// so the mocks must be plain `vi.fn()` (which acts as a constructor).
const makeMockWebpack = () =>
  Object.assign(vi.fn(), {
    IgnorePlugin: vi.fn(),
  });

const makeMockExternals = () => vi.fn(() => () => undefined);

const makeMockTsconfigPathsPlugin = () => ({
  TsconfigPathsPlugin: vi.fn(),
});

const moduleNotFoundError = (pkg: string, message?: string) => {
  const err = new Error(message ?? `Cannot find module '${pkg}'`) as Error & {
    code: string;
  };
  err.code = 'MODULE_NOT_FOUND';
  return err;
};

describe('webpackDefaultsFactory', () => {
  beforeEach(() => {
    requireFns.webpack.mockReset();
    requireFns['webpack-node-externals'].mockReset();
    requireFns['tsconfig-paths-webpack-plugin'].mockReset();
    requireFns['fork-ts-checker-webpack-plugin'].mockReset();

    requireFns.webpack.mockReturnValue(makeMockWebpack());
    requireFns['webpack-node-externals'].mockReturnValue(makeMockExternals());
    requireFns['tsconfig-paths-webpack-plugin'].mockReturnValue(
      makeMockTsconfigPathsPlugin(),
    );
    requireFns['fork-ts-checker-webpack-plugin'].mockReturnValue(vi.fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('lazy imports', () => {
    it('should register an IgnorePlugin that matches the Nest 12 submodule specifiers', () => {
      const mock = requireFns.webpack();

      webpackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        'tsconfig.build.json',
        emptyPlugins,
      );

      const { checkResource } = mock.IgnorePlugin.mock.calls[0][0];
      expect(checkResource('@nestjs/websockets/socket-module.js')).toBe(true);
      expect(
        checkResource('@nestjs/microservices/microservices-module.js'),
      ).toBe(true);
    });
  });

  describe('happy path', () => {
    it('should produce a configuration object with expected entry filename', () => {
      const config = webpackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        'tsconfig.build.json',
        emptyPlugins,
      );

      expect(config.entry).toContain('main.ts');
      expect(config.target).toBe('node');
      expect(config.mode).toBe('none');
    });

    it('should normalize output filename to forward slashes', () => {
      const config = webpackDefaultsFactory(
        '/abs/src',
        'apps\\my-app\\src',
        'main',
        false,
        'tsconfig.build.json',
        emptyPlugins,
      );

      // Even on Windows where path.join would use backslashes, the output
      // filename must use forward slashes so webpack treats it as a single
      // path segment instead of an escape-sequence-laden literal.
      expect((config.output as any).filename).not.toMatch(/\\/);
      expect((config.output as any).filename).toContain('/');
    });

    it('should emit the entry as a CommonJS library to preserve its exports', () => {
      const config = webpackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        'tsconfig.build.json',
        emptyPlugins,
      );

      expect((config.output as any).library).toEqual({ type: 'commonjs2' });
    });

    it('should register ForkTsCheckerWebpackPlugin when no compiler plugins are provided', () => {
      const config = webpackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
      );

      expect(requireFns['fork-ts-checker-webpack-plugin']).toHaveBeenCalled();
      expect(config.plugins).toBeDefined();
      // IgnorePlugin + ForkTsCheckerWebpackPlugin
      expect((config.plugins as any[]).length).toBe(2);
    });

    it('should not register ForkTsCheckerWebpackPlugin when compiler plugins are provided', () => {
      const config = webpackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        'tsconfig.json',
        {
          beforeHooks: [vi.fn()],
          afterHooks: [],
          afterDeclarationsHooks: [],
          readonlyVisitors: [],
        },
      );

      expect(
        requireFns['fork-ts-checker-webpack-plugin'],
      ).not.toHaveBeenCalled();
      // IgnorePlugin only
      expect((config.plugins as any[]).length).toBe(1);
    });
  });

  describe('path aliases', () => {
    const paths = '"paths": { "@lib/*": ["./lib/*"] }';
    let root: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'nest-webpack-defaults-'));
      mkdirSync(join(root, 'apps', 'api'), { recursive: true });
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    it.each([
      {
        name: 'the "baseUrl" of a base config with a BOM, comments and trailing commas',
        files: {
          'tsconfig.json': `\uFEFF{
            // path aliases
            "compilerOptions": { "baseUrl": "./src", ${paths}, },
          }`,
          'tsconfig.build.json': '{ "extends": "./tsconfig.json" }',
        },
        expected: 'src',
      },
      {
        name: 'the folder of a base config without a "baseUrl"',
        files: {
          'tsconfig.json': `{ "compilerOptions": { ${paths} } }`,
          'apps/api/tsconfig.json': '{ "extends": "../../tsconfig.json" }',
        },
        expected: '.',
      },
      {
        name: 'the folder of the tsconfig itself without a "baseUrl"',
        files: {
          'apps/api/tsconfig.app.json': `{ "compilerOptions": { ${paths} } }`,
        },
        expected: 'apps/api',
      },
    ])('should be relative to $name', ({ files, expected }) => {
      for (const [file, content] of Object.entries(files)) {
        writeFileSync(join(root, file), content);
      }

      expect(getBaseUrl(Object.keys(files).at(-1)!)).toBe(
        resolve(root, expected),
      );
    });

    it('should be relative to the working directory without "paths" and "baseUrl"', () => {
      writeFileSync(join(root, 'tsconfig.json'), '{}');

      expect(getBaseUrl('tsconfig.json')).toBe(process.cwd());
    });

    function getBaseUrl(file: string) {
      const tsConfigFile = join(root, file);
      const { options } = new TsConfigProvider(
        new TypeScriptBinaryLoader(),
      ).getByConfigFilename(tsConfigFile);

      webpackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        tsConfigFile,
        emptyPlugins,
        options,
      );

      const { TsconfigPathsPlugin } =
        requireFns['tsconfig-paths-webpack-plugin']();
      return resolve(TsconfigPathsPlugin.mock.calls[0][0].baseUrl);
    }
  });

  describe('error handling for missing peer dependencies', () => {
    it('should recommend a ts-loader version compatible with the webpack compiler', () => {
      requireFns.webpack.mockImplementation(() => {
        throw moduleNotFoundError('webpack');
      });

      expect(() =>
        webpackDefaultsFactory(
          '/abs/src',
          'src',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
        ),
      ).toThrow(/npm install --save-dev .*\bts-loader@9\s/);
    });

    it('should report the missing package name when webpack itself is not installed', () => {
      requireFns.webpack.mockImplementation(() => {
        throw moduleNotFoundError('webpack');
      });

      expect(() =>
        webpackDefaultsFactory(
          '/abs/src',
          'src',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
        ),
      ).toThrow(/"webpack" package is required/);
    });

    it('should report the missing package name when webpack-node-externals is not installed', () => {
      requireFns['webpack-node-externals'].mockImplementation(() => {
        throw moduleNotFoundError('webpack-node-externals');
      });

      expect(() =>
        webpackDefaultsFactory(
          '/abs/src',
          'src',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
        ),
      ).toThrow(/"webpack-node-externals" package is required/);
    });

    it('should report the missing package name when fork-ts-checker-webpack-plugin is not installed', () => {
      // It is an optional peer dependency loaded lazily, outside the initial
      // dependency load, so an unguarded require surfaces as a bare
      // MODULE_NOT_FOUND with no hint about what to install.
      requireFns['fork-ts-checker-webpack-plugin'].mockImplementation(() => {
        throw moduleNotFoundError('fork-ts-checker-webpack-plugin');
      });

      expect(() =>
        webpackDefaultsFactory(
          '/abs/src',
          'src',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
        ),
      ).toThrow(/"fork-ts-checker-webpack-plugin" package is required/);
    });

    it('should report the missing package name from an ESM-style "Cannot find package" error', () => {
      // Node's ESM resolver formats missing-package errors with two quoted
      // segments: the missing package and the importing file. The earlier
      // greedy regex captured the importing file path, which the user is
      // told to install — clearly nonsense advice. Verify the new
      // non-greedy regex captures the package name instead.
      const err = new Error(
        "Cannot find package 'webpack-node-externals' imported from '/abs/path/to/file.mjs'",
      ) as Error & { code: string };
      err.code = 'ERR_MODULE_NOT_FOUND';
      requireFns['webpack-node-externals'].mockImplementation(() => {
        throw err;
      });

      expect(() =>
        webpackDefaultsFactory(
          '/abs/src',
          'src',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
        ),
      ).toThrow(/"webpack-node-externals" package is required/);
    });

    it('should fall back to "webpack" when the error message does not match', () => {
      const err = new Error('some unparseable error') as Error & {
        code: string;
      };
      err.code = 'MODULE_NOT_FOUND';
      requireFns.webpack.mockImplementation(() => {
        throw err;
      });

      expect(() =>
        webpackDefaultsFactory(
          '/abs/src',
          'src',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
        ),
      ).toThrow(/"webpack" package is required/);
    });

    it('should re-throw unrelated errors without wrapping them', () => {
      // If a peer dep is installed but its own initialization explodes
      // (e.g. version mismatch, syntax error), the original error must
      // surface — wrapping it in "package missing, please install" sends
      // the user on a wild goose chase.
      const original = new TypeError('webpack internal type error');
      requireFns.webpack.mockImplementation(() => {
        throw original;
      });

      expect(() =>
        webpackDefaultsFactory(
          '/abs/src',
          'src',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
        ),
      ).toThrow(original);
    });

    it('should attach the original module-not-found error as cause', () => {
      const original = moduleNotFoundError('webpack');
      requireFns.webpack.mockImplementation(() => {
        throw original;
      });

      try {
        webpackDefaultsFactory(
          '/abs/src',
          'src',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
        );
        throw new Error('expected webpackDefaultsFactory to throw');
      } catch (e) {
        expect((e as Error).cause).toBe(original);
      }
    });
  });
});
