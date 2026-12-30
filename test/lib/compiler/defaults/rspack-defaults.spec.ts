import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { requireFns } = vi.hoisted(() => {
  return {
    requireFns: {
      '@rspack/core': vi.fn(),
      'webpack-node-externals': vi.fn(),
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

import { rspackDefaultsFactory } from '../../../../lib/compiler/defaults/rspack-defaults.js';
import { MultiNestCompilerPlugins } from '../../../../lib/compiler/plugins/plugins-loader.js';

const emptyPlugins: MultiNestCompilerPlugins = {
  beforeHooks: [],
  afterHooks: [],
  afterDeclarationsHooks: [],
};

// vi.fn() can be used with `new`; arrow functions cannot. The factory
// invokes `new IgnorePlugin(...)`, so the mock must be a plain `vi.fn()`
// (which acts as a constructor).
const makeMockRspack = () => ({
  IgnorePlugin: vi.fn(),
});

const makeMockExternals = () => vi.fn(() => () => undefined);

const moduleNotFoundError = (pkg: string, message?: string) => {
  const err = new Error(message ?? `Cannot find module '${pkg}'`) as Error & {
    code: string;
  };
  err.code = 'MODULE_NOT_FOUND';
  return err;
};

describe('rspackDefaultsFactory', () => {
  beforeEach(() => {
    requireFns['@rspack/core'].mockReset();
    requireFns['webpack-node-externals'].mockReset();
    requireFns['fork-ts-checker-webpack-plugin'].mockReset();

    requireFns['@rspack/core'].mockReturnValue(makeMockRspack());
    requireFns['webpack-node-externals'].mockReturnValue(makeMockExternals());
    requireFns['fork-ts-checker-webpack-plugin'].mockReturnValue(vi.fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('lazy imports', () => {
    it('should register an IgnorePlugin that matches the Nest 12 submodule specifiers', () => {
      const mock = requireFns['@rspack/core']();

      rspackDefaultsFactory(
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

  describe('bundleDependencies', () => {
    const build = (bundleDependencies: boolean, isEsm = true) =>
      rspackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        isEsm,
        undefined,
        bundleDependencies,
      );

    it('should keep node-externals by default', () => {
      const nodeExternals = makeMockExternals();
      requireFns['webpack-node-externals'].mockReturnValue(nodeExternals);

      const config = build(false);

      expect(nodeExternals).toHaveBeenCalled();
      expect(config.externals).toHaveLength(3);
      expect(
        config.plugins.some(
          (plugin: object) =>
            plugin.constructor.name === 'BundleDependenciesPlugin',
        ),
      ).toBe(false);
    });

    it('should replace node-externals with builtin and native externals', () => {
      const nodeExternals = makeMockExternals();
      requireFns['webpack-node-externals'].mockReturnValue(nodeExternals);

      const config = build(true);

      expect(nodeExternals).not.toHaveBeenCalled();
      expect(config.externals).toHaveLength(2);
      expect(config.externalsPresets).toEqual({ node: false });
      expect(
        config.plugins.some(
          (plugin: object) =>
            plugin.constructor.name === 'BundleDependenciesPlugin',
        ),
      ).toBe(true);
    });

    it('should parse createRequire calls only when dependencies are bundled', () => {
      expect(build(false).module.parser).toBeUndefined();
      expect(build(true).module.parser).toEqual({
        javascript: { createRequire: true },
      });
    });

    it('should ignore optional packages only when they are not installed', () => {
      const mock = requireFns['@rspack/core']();

      build(true);

      const { checkResource } = mock.IgnorePlugin.mock.calls[0][0];
      expect(checkResource('kafkajs')).toBe(true);
      expect(checkResource('@nestjs/websockets/socket-module.js')).toBe(true);
      expect(checkResource('rxjs')).toBe(false);
    });

    describe('with a pnpm layout', () => {
      let projectDir: string;

      beforeEach(() => {
        projectDir = mkdtempSync(join(tmpdir(), 'nest-cli-rspack-'));
        vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
      });

      afterEach(() => {
        rmSync(projectDir, { recursive: true, force: true });
      });

      it('should look for optional packages from the importing directory', () => {
        // pnpm links `file-type` next to `@nestjs/common`, not into the project
        const store = join(
          projectDir,
          'node_modules/.pnpm/@nestjs+common@12.0.0/node_modules',
        );
        mkdirSync(join(store, 'file-type'), { recursive: true });
        writeFileSync(join(store, 'file-type/package.json'), '{}');
        const mock = requireFns['@rspack/core']();

        build(true);

        const { checkResource } = mock.IgnorePlugin.mock.calls[0][0];
        expect(
          checkResource('file-type', join(store, '@nestjs/common/pipes/file')),
        ).toBe(false);
        expect(checkResource('file-type', join(projectDir, 'src'))).toBe(true);
      });
    });
  });

  describe('happy path', () => {
    it('should produce a configuration object with expected entry filename', () => {
      const config = rspackDefaultsFactory(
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
      const config = rspackDefaultsFactory(
        '/abs/src',
        'apps\\my-app\\src',
        'main',
        false,
        'tsconfig.build.json',
        emptyPlugins,
      );

      expect(config.output.filename).not.toMatch(/\\/);
      expect(config.output.filename).toContain('/');
    });

    it('should configure ESM output when isEsm is true', () => {
      const config = rspackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        true,
      );

      expect(config.experiments?.outputModule).toBe(true);
      expect(config.output.module).toBe(true);
      expect(config.externalsPresets).toEqual({ node: false });
    });

    it('should configure CJS output when isEsm is false', () => {
      const config = rspackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        false,
      );

      expect(config.experiments).toBeUndefined();
      expect(config.output.module).toBeUndefined();
      expect(config.output.library).toEqual({ type: 'commonjs2' });
      expect(config.externalsPresets).toEqual({ node: true });
    });

    it('should configure separate source maps from tsconfig sourceMap', () => {
      const config = rspackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        false,
        { sourceMap: true },
      );

      expect(config.devtool).toBe('source-map');
      expect(config.module.rules[0].use[0].options.sourceMaps).toBe(true);
    });

    it('should configure inline source maps from tsconfig inlineSourceMap', () => {
      const config = rspackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        false,
        { inlineSourceMap: true },
      );

      expect(config.devtool).toBe('inline-source-map');
      expect(config.module.rules[0].use[0].options.sourceMaps).toBe('inline');
    });

    it('should use Rspack native tsConfig option for path resolution', () => {
      const config = rspackDefaultsFactory(
        '/abs/src',
        'src',
        'main',
        false,
        'tsconfig.build.json',
        emptyPlugins,
      );

      expect(config.resolve.tsConfig).toBe('tsconfig.build.json');
      expect(config.resolve.plugins).toBeUndefined();
    });
  });

  describe('error handling for missing peer dependencies', () => {
    it('should report the missing package name when @rspack/core is not installed', () => {
      requireFns['@rspack/core'].mockImplementation(() => {
        throw moduleNotFoundError('@rspack/core');
      });

      expect(() =>
        rspackDefaultsFactory(
          '/abs/src',
          'src',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
        ),
      ).toThrow(/"@rspack\/core" package is required/);
    });

    it('should report the missing package name when webpack-node-externals is not installed', () => {
      requireFns['webpack-node-externals'].mockImplementation(() => {
        throw moduleNotFoundError('webpack-node-externals');
      });

      expect(() =>
        rspackDefaultsFactory(
          '/abs/src',
          'src',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
        ),
      ).toThrow(/"webpack-node-externals" package is required/);
    });

    it('should report the missing package name from an ESM-style "Cannot find package" error', () => {
      const err = new Error(
        "Cannot find package '@rspack/core' imported from '/abs/path/to/file.mjs'",
      ) as Error & { code: string };
      err.code = 'ERR_MODULE_NOT_FOUND';
      requireFns['@rspack/core'].mockImplementation(() => {
        throw err;
      });

      expect(() =>
        rspackDefaultsFactory(
          '/abs/src',
          'src',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
        ),
      ).toThrow(/"@rspack\/core" package is required/);
    });

    it('should recommend the type checker together with the required packages', () => {
      requireFns['@rspack/core'].mockImplementation(() => {
        throw moduleNotFoundError('@rspack/core');
      });

      expect(() =>
        rspackDefaultsFactory(
          '/abs/src',
          'src',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
        ),
      ).toThrow(
        'npm install --save-dev @rspack/core webpack-node-externals fork-ts-checker-webpack-plugin',
      );
    });

    it('should re-throw unrelated errors without wrapping them', () => {
      const original = new TypeError('rspack internal type error');
      requireFns['@rspack/core'].mockImplementation(() => {
        throw original;
      });

      expect(() =>
        rspackDefaultsFactory(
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
      const original = moduleNotFoundError('@rspack/core');
      requireFns['@rspack/core'].mockImplementation(() => {
        throw original;
      });

      try {
        rspackDefaultsFactory(
          '/abs/src',
          'src',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
        );
        throw new Error('expected rspackDefaultsFactory to throw');
      } catch (e) {
        expect((e as Error).cause).toBe(original);
      }
    });
  });
});
