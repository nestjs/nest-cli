import * as fs from 'fs';
import { resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(),
  };
});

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
import { MultiNestCompilerPlugins } from '../../../../lib/compiler/plugins/plugins-loader.js';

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

    it('should pass baseUrl from tsconfig.json to TsconfigPathsPlugin', () => {
      const mockReadFileSync = vi.mocked(fs.readFileSync);
      mockReadFileSync.mockReturnValue(
        JSON.stringify({
          compilerOptions: {
            baseUrl: './src-custom',
          },
        }),
      );

      webpackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
      );

      const { TsconfigPathsPlugin } = (
        requireFns['tsconfig-paths-webpack-plugin'] as any
      )();
      expect(TsconfigPathsPlugin).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: resolve('src-custom'),
        }),
      );
    });

    it('should read baseUrl from a tsconfig.json with a BOM, comments and trailing commas, relative to its folder', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(`\uFEFF{
        // path aliases
        "compilerOptions": {
          "baseUrl": "../../", /* relative to this file */
        },
      }`);

      webpackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        'apps/api/tsconfig.app.json',
        emptyPlugins,
      );

      const { TsconfigPathsPlugin } = (
        requireFns['tsconfig-paths-webpack-plugin'] as any
      )();
      expect(TsconfigPathsPlugin).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: process.cwd(),
        }),
      );
    });

    it('should default baseUrl to "." if not present in tsconfig.json', () => {
      const mockReadFileSync = vi.mocked(fs.readFileSync);
      mockReadFileSync.mockReturnValue(
        JSON.stringify({
          compilerOptions: {},
        }),
      );

      webpackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
      );

      const { TsconfigPathsPlugin } = (
        requireFns['tsconfig-paths-webpack-plugin'] as any
      )();
      expect(TsconfigPathsPlugin).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: '.',
        }),
      );
    });

    it('should default baseUrl to "." if tsconfig.json is invalid JSON', () => {
      const mockReadFileSync = vi.mocked(fs.readFileSync);
      mockReadFileSync.mockReturnValue('invalid json');

      webpackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
      );

      const { TsconfigPathsPlugin } = (
        requireFns['tsconfig-paths-webpack-plugin'] as any
      )();
      expect(TsconfigPathsPlugin).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: '.',
        }),
      );
    });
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
