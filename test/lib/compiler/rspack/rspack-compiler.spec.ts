import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import { PluginsLoader } from '../../../../lib/compiler/plugins/plugins-loader.js';
import { RspackCompiler } from '../../../../lib/compiler/rspack-compiler.js';
import { TypeScriptBinaryLoader } from '../../../../lib/compiler/typescript-loader.js';

import { existsSync } from 'fs';
import { resolve } from 'path';
import { rspackDefaultsFactory } from '../../../../lib/compiler/defaults/rspack-defaults.js';
import { getValueOrDefault } from '../../../../lib/compiler/helpers/get-value-or-default.js';
import * as esmProjectUtil from '../../../../lib/utils/is-esm-project.js';

// Hoist rspack mock so it can be used in createRequire mock
const { mockRspackModule, mockCompiler, missingPackages } = vi.hoisted(() => {
  const mockWatchRunTapAsync = vi.fn();
  const mockWatch = vi.fn();
  const mockRun = vi.fn();
  const mockCompiler = {
    hooks: { watchRun: { tapAsync: mockWatchRunTapAsync } },
    watch: mockWatch,
    run: mockRun,
  };
  return {
    mockRspackModule: {
      rspack: vi.fn().mockReturnValue(mockCompiler),
      IgnorePlugin: vi.fn(),
    },
    mockCompiler,
    missingPackages: new Set<string>(),
  };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, existsSync: vi.fn().mockReturnValue(true) };
});

// Mock createRequire to intercept require('@rspack/core')
vi.mock('module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('module')>();
  return {
    ...actual,
    createRequire: (url: string | URL) => {
      const realReq = actual.createRequire(url);
      const mockedReq: any = (id: string) => {
        if (id === '@rspack/core') return mockRspackModule;
        return realReq(id);
      };
      mockedReq.resolve = (id: string) => {
        if (missingPackages.has(id)) throw new Error(`Cannot find '${id}'`);
        return realReq.resolve(id);
      };
      mockedReq.resolve.paths = realReq.resolve.paths?.bind(realReq.resolve);
      return mockedReq;
    },
  };
});

vi.mock('../../../../lib/compiler/defaults/rspack-defaults.js', () => ({
  rspackDefaultsFactory: vi.fn().mockReturnValue({
    mode: 'none',
    entry: 'src/main.ts',
  }),
}));

vi.mock('../../../../lib/compiler/helpers/get-value-or-default.js', () => ({
  getValueOrDefault: vi.fn().mockReturnValue(''),
}));

vi.mock('../../../../lib/utils/is-esm-project.js');

describe('Rspack Compiler', () => {
  const absoluteTsconfigPath = resolve(process.cwd(), 'tsconfig.json');
  let compiler: RspackCompiler;

  // Access mock functions from the hoisted rspack mock
  const mockCompilerInstance = mockRspackModule.rspack() as any;
  const mockWatchRunTapAsync = mockCompilerInstance.hooks.watchRun.tapAsync;
  const mockWatch = mockCompilerInstance.watch;
  const mockRun = mockCompilerInstance.run;

  beforeEach(() => {
    vi.clearAllMocks();
    mockRun.mockReset();
    mockWatch.mockReset();

    // Re-set mock return values after clearAllMocks
    mockRspackModule.rspack.mockReturnValue(mockCompiler);
    vi.mocked(esmProjectUtil.isEsmProject).mockReturnValue(false);

    const PluginsLoaderStub = {
      load: () => ({
        beforeHooks: [],
        afterHooks: [],
        afterDeclarationsHooks: [],
        readonlyVisitors: [],
      }),
      resolvePluginReferences: () => vi.fn(),
    } as unknown as PluginsLoader;

    compiler = new RspackCompiler(PluginsLoaderStub);

    vi.mocked(rspackDefaultsFactory).mockReturnValue({
      mode: 'none',
      entry: 'src/main.ts',
    } as any);
    vi.mocked(getValueOrDefault).mockReturnValue('');

    vi.mocked(existsSync).mockReturnValue(true);
    vi.spyOn(compiler as any, 'loadPlugins').mockReturnValue({
      beforeHooks: [],
      afterHooks: [],
      afterDeclarationsHooks: [],
      readonlyVisitors: [],
    });
    vi.spyOn(compiler as any, 'getPathToSource').mockReturnValue('src');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const makeExtras = (overrides: Record<string, any> = {}) => ({
    options: {},
    assetsManager: {
      closeWatchers: vi.fn().mockResolvedValue(undefined),
    } as any,
    rspackConfigFactoryOrConfig: {},
    debug: false,
    watchMode: false,
    ...overrides,
  });

  const makeConfiguration = () =>
    ({
      language: 'ts',
      sourceRoot: 'src',
      collection: '@nestjs/schematics',
      entryFile: 'main',
      exec: 'node',
      projects: {},
      monorepo: false,
      compilerOptions: {},
      generateOptions: {},
    }) as any;

  describe('run', () => {
    it('should throw if tsconfig file does not exist', () => {
      vi.mocked(existsSync).mockReturnValue(false);

      expect(() =>
        compiler.run(
          makeConfiguration(),
          'tsconfig.json',
          undefined,
          makeExtras(),
        ),
      ).toThrow('Could not find TypeScript configuration file');
    });

    it('should pass an absolute tsconfig path to Rspack', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main') // entryFile
        .mockReturnValueOnce(''); // entryFileRoot

      // require('@rspack/core') will be called inside run()
      // We need to mock it at module level

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras(),
      );

      expect(vi.mocked(rspackDefaultsFactory)).toHaveBeenCalledWith(
        'src',
        '',
        'main',
        false,
        absoluteTsconfigPath,
        expect.objectContaining({
          beforeHooks: [],
          afterHooks: [],
          afterDeclarationsHooks: [],
          readonlyVisitors: [],
        }),
        false,
        undefined,
        false,
        false,
      );
    });

    it('should call rspackDefaultsFactory with isEsm=true for ESM projects', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(esmProjectUtil.isEsmProject).mockReturnValue(true);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras(),
      );

      expect(vi.mocked(rspackDefaultsFactory)).toHaveBeenCalledWith(
        'src',
        '',
        'main',
        false,
        absoluteTsconfigPath,
        expect.anything(),
        true,
        undefined,
        false,
        false,
      );
    });

    it('should call rspackDefaultsFactory with debug=true when debug is enabled', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras({ debug: true }),
      );

      expect(vi.mocked(rspackDefaultsFactory)).toHaveBeenCalledWith(
        'src',
        '',
        'main',
        true,
        absoluteTsconfigPath,
        expect.anything(),
        false,
        undefined,
        false,
        false,
      );
    });

    it('should pass tsconfig compiler options to rspackDefaultsFactory', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      const tsOptions = { sourceMap: true };

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras({ tsOptions }),
      );

      expect(vi.mocked(rspackDefaultsFactory)).toHaveBeenCalledWith(
        'src',
        '',
        'main',
        false,
        absoluteTsconfigPath,
        expect.anything(),
        false,
        tsOptions,
        false,
        false,
      );
    });

    it.each([
      ['config true', true, undefined, true],
      [
        'config exclude',
        { exclude: ['typeorm'] },
        undefined,
        { exclude: ['typeorm'] },
      ],
      [
        'flag over config exclude',
        { exclude: ['typeorm'] },
        true,
        { exclude: ['typeorm'] },
      ],
      ['flag without config', undefined, true, true],
      ['negated flag over config', true, false, false],
    ])(
      'should resolve bundleDependencies: %s',
      (_, configured, flag, expected) => {
        vi.mocked(existsSync).mockReturnValue(true);
        vi.mocked(getValueOrDefault)
          .mockReturnValueOnce('main')
          .mockReturnValueOnce('')
          .mockReturnValueOnce(configured);

        compiler.run(
          makeConfiguration(),
          'tsconfig.json',
          undefined,
          makeExtras({ options: { bundleDependencies: flag } }),
        );

        expect(vi.mocked(rspackDefaultsFactory).mock.calls[0][8]).toEqual(
          expected,
        );
      },
    );

    it('should use config factory function when provided', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      const configFactory = vi.fn().mockReturnValue({ entry: 'custom.ts' });

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras({ rspackConfigFactoryOrConfig: configFactory }),
      );

      expect(configFactory).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'none', entry: 'src/main.ts' }),
        mockRspackModule,
      );
    });

    it('should merge plain config object when provided', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      const plainConfig = { entry: 'custom.ts' };

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras({ rspackConfigFactoryOrConfig: plainConfig }),
      );

      // rspack.rspack should be called with merged config
      expect(mockRspackModule.rspack).toHaveBeenCalledWith(
        expect.objectContaining({ entry: 'custom.ts' }),
      );
    });

    it('should handle array of configurations (multi-compiler)', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      const configs = [{ entry: 'first.ts' }, { entry: 'second.ts' }];

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras({ rspackConfigFactoryOrConfig: configs }),
      );

      expect(mockRspackModule.rspack).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ entry: 'first.ts' }),
          expect.objectContaining({ entry: 'second.ts' }),
        ]),
      );
    });

    it('should set mode to development in watch mode', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras({ watchMode: true }),
      );

      expect(mockRspackModule.rspack).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'development' }),
      );
    });

    it('should call compiler.watch when watchMode is true', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras({ watchMode: true }),
      );

      expect(mockWatchRunTapAsync).toHaveBeenCalledWith(
        'Rebuild info',
        expect.any(Function),
      );
      expect(mockWatch).toHaveBeenCalled();
      expect(mockRun).not.toHaveBeenCalled();
    });

    it('should invalidate a pending restart when a watch rebuild starts or fails', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const onBuildInvalidated = vi.fn();

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        { ...makeExtras({ watchMode: true }), onBuildInvalidated },
        vi.fn(),
      );
      const watchRun = mockWatchRunTapAsync.mock.calls[0][1];
      watchRun({}, vi.fn());
      expect(onBuildInvalidated).toHaveBeenCalledTimes(1);

      const afterCallback = mockWatch.mock.calls[0][1];
      afterCallback(null, {
        hasErrors: () => true,
        toString: () => 'errors found',
      });
      expect(onBuildInvalidated).toHaveBeenCalledTimes(2);

      logSpy.mockRestore();
    });

    it('should call compiler.run when watchMode is false', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras({ watchMode: false }),
      );

      expect(mockRun).toHaveBeenCalled();
      expect(mockWatch).not.toHaveBeenCalled();
    });

    it('should resolve non-watch run() only after rspack finishes and closes watchers', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      const assetsManager = {
        closeWatchers: vi.fn().mockResolvedValue(undefined),
      };
      let finish!: (err: Error | null, stats: unknown) => void;
      mockRun.mockImplementationOnce((cb) => {
        finish = cb;
      });
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation();

      let settled = false;
      const running = Promise.resolve(
        compiler.run(
          makeConfiguration(),
          'tsconfig.json',
          undefined,
          makeExtras({
            watchMode: false,
            assetsManager: assetsManager as any,
          }),
        ),
      ).then(() => {
        settled = true;
      });

      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);

      finish(null, {
        hasErrors: () => false,
        toString: () => 'compiled successfully',
      });
      await running;

      expect(settled).toBe(true);
      expect(assetsManager.closeWatchers).toHaveBeenCalledTimes(1);
      consoleSpy.mockRestore();
    });

    it('should reject non-watch run() and close watchers when stats has errors', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      const mockExit = vi
        .spyOn(process, 'exit')
        .mockImplementation(() => undefined as never);
      const assetsManager = {
        closeWatchers: vi.fn().mockResolvedValue(undefined),
      };
      mockRun.mockImplementationOnce((cb) => {
        cb(null, {
          hasErrors: () => true,
          toString: () => 'errors found',
        });
      });
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation();

      await expect(
        compiler.run(
          makeConfiguration(),
          'tsconfig.json',
          undefined,
          makeExtras({
            watchMode: false,
            assetsManager: assetsManager as any,
          }),
        ),
      ).rejects.toThrow('Rspack compilation failed.');

      expect(assetsManager.closeWatchers).toHaveBeenCalledTimes(1);
      expect(mockExit).not.toHaveBeenCalled();
      mockExit.mockRestore();
      consoleSpy.mockRestore();
    });

    it.each([
      ['config true', true, undefined, true],
      ['config false', false, undefined, false],
      ['flag true without config', undefined, true, true],
      ['negated flag over config', true, false, false],
    ])(
      'should resolve typeCheck and invoke runTypeChecker in non-watch mode: %s',
      async (_, configured, flag, expected) => {
        vi.mocked(existsSync).mockReturnValue(true);
        const runTypeCheckerSpy = vi
          .spyOn(compiler as any, 'runTypeChecker')
          .mockResolvedValue(undefined);
        mockRun.mockImplementationOnce((cb) => {
          cb(null, {
            hasErrors: () => false,
            toString: () => 'compiled successfully',
          });
        });
        const consoleSpy = vi.spyOn(console, 'log').mockImplementation();
        const defaultGet = vi
          .mocked(getValueOrDefault)
          .mockImplementation((_, propertyPath) => {
            if (propertyPath === 'entryFile') return 'main';
            if (propertyPath === 'compilerOptions.typeCheck') {
              return configured;
            }
            return '';
          });

        await compiler.run(
          makeConfiguration(),
          'tsconfig.json',
          undefined,
          makeExtras({ options: { typeCheck: flag } }),
        );

        if (expected) {
          expect(runTypeCheckerSpy).toHaveBeenCalledWith(
            expect.anything(),
            'tsconfig.json',
            undefined,
            {
              watch: false,
              typeCheck: true,
              silent: false,
              generateMetadata: true,
            },
          );
        } else {
          expect(runTypeCheckerSpy).not.toHaveBeenCalled();
        }
        // The CLI's own type check replaces ForkTsChecker in the defaults
        expect(vi.mocked(rspackDefaultsFactory).mock.lastCall?.[9]).toBe(
          expected,
        );
        expect(mockRun).toHaveBeenCalledTimes(1);
        defaultGet.mockReturnValue('');
        consoleSpy.mockRestore();
      },
    );

    it('should type-check through the CLI on TypeScript 7 alone, where fork-ts-checker cannot run', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.spyOn(
        TypeScriptBinaryLoader.prototype,
        'isNativeApiRequired',
      ).mockReturnValue(true);
      const runTypeCheckerSpy = vi
        .spyOn(compiler as any, 'runTypeChecker')
        .mockResolvedValue(undefined);
      mockRun.mockImplementationOnce((cb) => {
        cb(null, {
          hasErrors: () => false,
          toString: () => 'compiled successfully',
        });
      });
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation();
      const defaultGet = vi
        .mocked(getValueOrDefault)
        .mockImplementation((_, propertyPath) =>
          propertyPath === 'entryFile' ? 'main' : undefined,
        );

      await compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras(),
      );

      expect(runTypeCheckerSpy).toHaveBeenCalledWith(
        expect.anything(),
        'tsconfig.json',
        undefined,
        {
          watch: false,
          typeCheck: true,
          silent: false,
          generateMetadata: false,
        },
      );
      expect(vi.mocked(rspackDefaultsFactory).mock.lastCall?.[9]).toBe(true);
      defaultGet.mockReturnValue('');
      consoleSpy.mockRestore();
      vi.mocked(
        TypeScriptBinaryLoader.prototype.isNativeApiRequired,
      ).mockRestore();
    });

    it('should invoke runTypeChecker in watch mode when typeCheck is enabled', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const runTypeCheckerSpy = vi
        .spyOn(compiler as any, 'runTypeChecker')
        .mockReturnValue(undefined);

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras({ watchMode: true, options: { typeCheck: true } }),
      );

      expect(runTypeCheckerSpy).toHaveBeenCalledWith(
        expect.anything(),
        'tsconfig.json',
        undefined,
        { watch: true, typeCheck: true, silent: false, generateMetadata: true },
      );
      expect(mockWatch).toHaveBeenCalledTimes(1);
    });

    it('should forward silent=true to runTypeChecker and suppress watchRun rebuild logs when --silent is enabled', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const runTypeCheckerSpy = vi
        .spyOn(compiler as any, 'runTypeChecker')
        .mockResolvedValue(undefined);
      mockRun.mockImplementationOnce((cb) => {
        cb(null, {
          hasErrors: () => false,
          toString: () => 'compiled successfully',
        });
      });
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      try {
        await compiler.run(
          makeConfiguration(),
          'tsconfig.json',
          undefined,
          makeExtras({ options: { typeCheck: true, silent: true } }),
        );

        expect(runTypeCheckerSpy).toHaveBeenLastCalledWith(
          expect.anything(),
          'tsconfig.json',
          undefined,
          {
            watch: false,
            typeCheck: true,
            silent: true,
            generateMetadata: true,
          },
        );

        compiler.run(
          makeConfiguration(),
          'tsconfig.json',
          undefined,
          makeExtras({
            watchMode: true,
            options: { typeCheck: true, silent: true },
          }),
        );

        expect(runTypeCheckerSpy).toHaveBeenLastCalledWith(
          expect.anything(),
          'tsconfig.json',
          undefined,
          {
            watch: true,
            typeCheck: true,
            silent: true,
            generateMetadata: true,
          },
        );

        logSpy.mockClear();
        const watchRunHandler = mockWatchRunTapAsync.mock.calls.at(-1)?.[1];
        const cb = vi.fn();
        watchRunHandler?.({}, cb);
        expect(cb).toHaveBeenCalledTimes(1);
        expect(logSpy).not.toHaveBeenCalled();
      } finally {
        logSpy.mockRestore();
      }
    });

    it('should honor npm_config_loglevel=silent for plugin capability warnings and runTypeChecker', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const runTypeCheckerSpy = vi
        .spyOn(compiler as any, 'runTypeChecker')
        .mockResolvedValue(undefined);
      mockRun.mockImplementationOnce((cb) => {
        cb(null, {
          hasErrors: () => false,
          toString: () => 'compiled successfully',
        });
      });
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(compiler as any, 'loadPlugins').mockReturnValue({
        beforeHooks: [],
        afterHooks: [],
        afterDeclarationsHooks: [],
        readonlyVisitors: [
          {
            key: '@nestjs/swagger',
            typeImports: {},
            visit: vi.fn(),
            collect: vi.fn().mockReturnValue({}),
          },
        ],
      });
      vi.mocked(getValueOrDefault).mockImplementation((_, propertyPath) => {
        if (propertyPath === 'entryFile') return 'main';
        if (propertyPath === 'compilerOptions.plugins') {
          return ['@nestjs/swagger'];
        }
        return '';
      });

      vi.stubEnv('npm_config_loglevel', 'silent');
      try {
        await compiler.run(
          makeConfiguration(),
          'tsconfig.json',
          undefined,
          makeExtras({ options: { typeCheck: true } }),
        );
      } finally {
        vi.unstubAllEnvs();
        logSpy.mockRestore();
      }

      expect(warnSpy).not.toHaveBeenCalled();
      expect(runTypeCheckerSpy).toHaveBeenCalledWith(
        expect.anything(),
        'tsconfig.json',
        undefined,
        { watch: false, typeCheck: true, silent: true, generateMetadata: true },
      );
      warnSpy.mockRestore();
    });

    it('should reject and close watchers when runTypeChecker fails in non-watch mode', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.spyOn(compiler as any, 'runTypeChecker').mockRejectedValue(
        new Error('Type check failed'),
      );
      const assetsManager = {
        closeWatchers: vi.fn().mockResolvedValue(undefined),
      };

      await expect(
        compiler.run(
          makeConfiguration(),
          'tsconfig.json',
          undefined,
          makeExtras({
            watchMode: false,
            options: { typeCheck: true },
            assetsManager: assetsManager as any,
          }),
        ),
      ).rejects.toThrow('Type check failed');

      expect(assetsManager.closeWatchers).toHaveBeenCalledTimes(1);
      expect(mockRun).not.toHaveBeenCalled();
    });

    describe('missing type checker', () => {
      class TsCheckerRspackPlugin {}

      const runWithTypeCheck = (
        typeCheck: boolean | undefined,
        extras: Record<string, any> = {},
      ) => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(compiler as any, 'runTypeChecker').mockResolvedValue(
          undefined,
        );
        vi.mocked(getValueOrDefault).mockImplementation((_, propertyPath) =>
          propertyPath === 'compilerOptions.typeCheck' ? typeCheck : '',
        );

        compiler.run(
          makeConfiguration(),
          'tsconfig.json',
          undefined,
          makeExtras(extras),
        );

        return warnSpy.mock.calls.map((c) => String(c[0]));
      };

      beforeEach(() => {
        missingPackages.add('fork-ts-checker-webpack-plugin');
      });

      afterEach(() => {
        missingPackages.clear();
      });

      it.each([
        ['a single configuration', {}],
        ['several configurations', [{}, {}]],
      ])('should report it once with %s', (_, rspackConfigFactoryOrConfig) => {
        const warnings = runWithTypeCheck(undefined, {
          rspackConfigFactoryOrConfig,
        });

        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(
          '"fork-ts-checker-webpack-plugin" is not installed',
        );
        expect(warnings[0]).toContain('--type-check');
      });

      it('should not report it when the package is installed', () => {
        missingPackages.clear();

        expect(runWithTypeCheck(undefined)).toEqual([]);
      });

      it('should not report it on TypeScript 7 alone, where the CLI type-checks', () => {
        vi.spyOn(
          TypeScriptBinaryLoader.prototype,
          'isNativeApiRequired',
        ).mockReturnValue(true);

        expect(runWithTypeCheck(undefined)).toEqual([]);
      });

      it('should not report it when the project adds its own type checker', () => {
        const rspackConfigFactoryOrConfig = [
          {},
          { plugins: [new TsCheckerRspackPlugin()] },
        ];

        expect(
          runWithTypeCheck(undefined, { rspackConfigFactoryOrConfig }),
        ).toEqual([]);
        expect(
          runWithTypeCheck(undefined, {
            rspackConfigFactoryOrConfig: () => rspackConfigFactoryOrConfig[1],
          }),
        ).toEqual([]);
      });

      it.each([true, false])(
        'should not report it when typeCheck is set to %s',
        (typeCheck) => {
          expect(runWithTypeCheck(typeCheck)).toEqual([]);
          expect(
            runWithTypeCheck(undefined, { options: { typeCheck } }),
          ).toEqual([]);
        },
      );

      it('should not report it when --silent is enabled', () => {
        expect(
          runWithTypeCheck(undefined, { options: { silent: true } }),
        ).toEqual([]);
      });
    });

    describe('plugin capability diagnostics', () => {
      const runWithPlugins = (
        configuredPlugins: Array<string | { name: string }>,
        visitorKeys: string[],
        typeCheck: boolean,
        silent = false,
      ) => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(compiler as any, 'runTypeChecker').mockResolvedValue(
          undefined,
        );
        vi.spyOn(compiler as any, 'loadPlugins').mockReturnValue({
          beforeHooks: [],
          afterHooks: [],
          afterDeclarationsHooks: [],
          readonlyVisitors: visitorKeys.map((key) => ({
            key,
            typeImports: {},
            visit: vi.fn(),
            collect: vi.fn().mockReturnValue({}),
          })),
        });
        vi.mocked(getValueOrDefault).mockImplementation((_, propertyPath) => {
          if (propertyPath === 'entryFile') return 'main';
          if (propertyPath === 'compilerOptions.plugins') {
            return configuredPlugins;
          }
          if (propertyPath === 'compilerOptions.typeCheck') {
            return typeCheck;
          }
          return '';
        });

        compiler.run(
          makeConfiguration(),
          'tsconfig.json',
          undefined,
          makeExtras({ options: { silent } }),
        );

        const warnings = warnSpy.mock.calls.map((c) => String(c[0]));
        warnSpy.mockRestore();
        return warnings;
      };

      it('prints an opt-in hint when ReadonlyVisitor plugins are configured and typeCheck is false', () => {
        const warnings = runWithPlugins(
          ['@nestjs/swagger'],
          ['@nestjs/swagger'],
          false,
        );
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('--type-check');
        expect(warnings[0]).toContain('@nestjs/swagger');
      });

      it('warns on transformer-only plugins when typeCheck is false', () => {
        const warnings = runWithPlugins(['my-ast-plugin'], [], false);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('builtin:swc-loader');
        expect(warnings[0]).toContain('my-ast-plugin');
      });

      it('warns when typeCheck is true but no ReadonlyVisitor plugins are active', () => {
        const warnings = runWithPlugins(['my-ast-plugin'], [], true);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('ReadonlyVisitor');
        expect(warnings[0]).toContain('Skipping metadata generation');
      });

      it('does not warn when typeCheck is true and no plugins are configured', () => {
        const warnings = runWithPlugins([], [], true);
        expect(warnings).toHaveLength(0);
      });

      it('warns on mixed transformer-only plugins even when ReadonlyVisitor plugins are active', () => {
        const warnings = runWithPlugins(
          ['@nestjs/swagger', 'custom-ast-plugin'],
          ['@nestjs/swagger'],
          true,
        );
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('custom-ast-plugin');
        expect(warnings[0]).toContain('@nestjs/swagger');
      });

      it('suppresses plugin capability warnings when --silent is enabled', () => {
        const warnings = runWithPlugins(
          ['@nestjs/swagger'],
          ['@nestjs/swagger'],
          false,
          true,
        );
        expect(warnings).toHaveLength(0);
      });
    });
  });

  describe('createAfterCallback', () => {
    it('should call onSuccess when compilation succeeds', () => {
      const onSuccess = vi.fn();
      const assetsManager = {
        closeWatchers: vi.fn().mockResolvedValue(undefined),
      };

      const callback = (compiler as any).createAfterCallback(
        onSuccess,
        assetsManager,
        false,
        false,
      );

      const mockStats = {
        hasErrors: () => false,
        toString: () => 'compiled successfully',
      };

      callback(null, mockStats);

      expect(onSuccess).toHaveBeenCalled();
      expect(assetsManager.closeWatchers).not.toHaveBeenCalled();
    });

    it('should close watchers when onSuccess is not defined', () => {
      const assetsManager = {
        closeWatchers: vi.fn().mockResolvedValue(undefined),
      };

      const callback = (compiler as any).createAfterCallback(
        undefined,
        assetsManager,
        false,
        false,
      );

      const mockStats = {
        hasErrors: () => false,
        toString: () => 'compiled successfully',
      };

      callback(null, mockStats);

      expect(assetsManager.closeWatchers).toHaveBeenCalled();
    });

    it('should keep watchers open in watch mode when there is no onSuccess hook', () => {
      const assetsManager = {
        closeWatchers: vi.fn().mockResolvedValue(undefined),
      };
      const mockStats = {
        hasErrors: () => false,
        toString: () => 'compiled successfully',
      };

      for (const [watchMode, watch] of [
        [true, false],
        [false, true],
      ]) {
        const callback = (compiler as any).createAfterCallback(
          undefined,
          assetsManager,
          watchMode,
          watch,
        );
        callback(null, mockStats);
      }

      expect(assetsManager.closeWatchers).not.toHaveBeenCalled();
    });

    it('should report a closeWatchers rejection instead of leaving it unhandled', async () => {
      // rspack ignores this callback's return value, so the close cannot be
      // awaited; an unhandled rejection here would terminate the CLI after a
      // compilation that actually succeeded.
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const assetsManager = {
        closeWatchers: vi.fn().mockRejectedValue(new Error('close failed')),
      };

      const callback = (compiler as any).createAfterCallback(
        undefined,
        assetsManager,
        false,
        false,
      );

      const mockStats = {
        hasErrors: () => false,
        toString: () => 'compiled successfully',
      };

      expect(() => callback(null, mockStats)).not.toThrow();
      await new Promise((resolve) => setImmediate(resolve));

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('close failed'),
      );
      consoleErrorSpy.mockRestore();
    });

    it('should reject via onComplete and close watchers when err is set and stats is undefined', async () => {
      const mockExit = vi
        .spyOn(process, 'exit')
        .mockImplementation(() => undefined as never);
      const assetsManager = {
        closeWatchers: vi.fn().mockResolvedValue(undefined),
      };
      const onComplete = {
        resolve: vi.fn(),
        reject: vi.fn(),
      };

      const callback = (compiler as any).createAfterCallback(
        undefined,
        assetsManager,
        false,
        false,
        onComplete,
      );

      const logSpy = vi.spyOn(console, 'log').mockImplementation();
      const compileError = new Error('compile error');
      callback(compileError, undefined);
      await new Promise((resolve) => setImmediate(resolve));

      expect(assetsManager.closeWatchers).toHaveBeenCalledTimes(1);
      expect(onComplete.reject).toHaveBeenCalledWith(compileError);
      expect(logSpy).toHaveBeenCalledWith(compileError);
      expect(mockExit).not.toHaveBeenCalled();

      mockExit.mockRestore();
      logSpy.mockRestore();
    });

    it('should exit with code 1 on fatal error when err is set and stats is undefined in watch mode', () => {
      const mockExit = vi
        .spyOn(process, 'exit')
        .mockImplementation(() => undefined as never);
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation();

      const callback = (compiler as any).createAfterCallback(
        undefined,
        { closeWatchers: vi.fn().mockResolvedValue(undefined) },
        true,
        false,
      );

      callback(new Error('fatal watch error'), undefined);

      expect(mockExit).toHaveBeenCalledWith(1);

      mockExit.mockRestore();
      consoleSpy.mockRestore();
    });

    it('should reject via onComplete and close watchers on errors in non-watch mode', async () => {
      const mockExit = vi
        .spyOn(process, 'exit')
        .mockImplementation(() => undefined as never);
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation();
      const assetsManager = {
        closeWatchers: vi.fn().mockResolvedValue(undefined),
      };
      const onComplete = {
        resolve: vi.fn(),
        reject: vi.fn(),
      };

      const callback = (compiler as any).createAfterCallback(
        undefined,
        assetsManager,
        false,
        false,
        onComplete,
      );

      const mockStats = {
        hasErrors: () => true,
        toString: () => 'errors found',
      };

      callback(null, mockStats);
      await new Promise((resolve) => setImmediate(resolve));

      expect(assetsManager.closeWatchers).toHaveBeenCalledTimes(1);
      expect(onComplete.reject).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Rspack compilation failed.' }),
      );
      expect(mockExit).not.toHaveBeenCalled();

      mockExit.mockRestore();
      consoleSpy.mockRestore();
    });

    it('should not exit on errors in watch mode', () => {
      const mockExit = vi
        .spyOn(process, 'exit')
        .mockImplementation(() => undefined as never);
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation();

      const callback = (compiler as any).createAfterCallback(
        undefined,
        { closeWatchers: vi.fn().mockResolvedValue(undefined) },
        true,
        false,
      );

      const mockStats = {
        hasErrors: () => true,
        toString: () => 'errors found',
      };

      callback(null, mockStats);

      expect(mockExit).not.toHaveBeenCalled();

      mockExit.mockRestore();
      consoleSpy.mockRestore();
    });
  });
});
