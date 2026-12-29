import { resolve } from 'path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BuildAction } from '../../actions/build.action.js';
import { Configuration } from '../../lib/configuration/index.js';
import { RspackCompiler } from '../../lib/compiler/rspack-compiler.js';
import { WebpackCompiler } from '../../lib/compiler/webpack-compiler.js';
import { getRspackConfigPath } from '../../lib/compiler/helpers/get-rspack-config-path.js';
import { deleteOutDirIfEnabled } from '../../lib/compiler/helpers/delete-out-dir.js';

vi.mock('../../lib/compiler/rspack-compiler.js', () => ({
  RspackCompiler: vi.fn().mockImplementation(function () {
    return { run: vi.fn() };
  }),
}));

vi.mock('../../lib/compiler/helpers/get-rspack-config-path.js', () => ({
  getRspackConfigPath: vi.fn(),
}));

vi.mock('../../lib/utils/resolve-module-path.js', () => ({
  resolveModulePath: vi.fn().mockReturnValue(undefined),
}));

vi.mock('../../lib/compiler/webpack-compiler.js', () => ({
  WebpackCompiler: vi.fn().mockImplementation(function () {
    return { run: vi.fn() };
  }),
}));

vi.mock('../../lib/compiler/helpers/get-webpack-config-path.js', () => ({
  getWebpackConfigPath: vi.fn(),
}));

vi.mock('../../lib/compiler/helpers/delete-out-dir.js', () => ({
  deleteOutDirIfEnabled: vi.fn().mockResolvedValue(undefined),
}));

describe('BuildAction - Rspack', () => {
  let buildAction: BuildAction;

  const makeConfiguration = (
    overrides: Partial<Configuration> = {},
  ): Required<Configuration> =>
    ({
      language: 'ts',
      sourceRoot: 'src',
      collection: '@nestjs/schematics',
      entryFile: 'main',
      exec: 'node',
      projects: {},
      monorepo: false,
      compilerOptions: {
        builder: { type: 'rspack' },
        webpack: false,
        plugins: [],
        assets: [],
        manualRestart: false,
      },
      generateOptions: {},
      ...overrides,
    }) as Required<Configuration>;

  beforeEach(() => {
    buildAction = new BuildAction();

    // Stub the loader so it returns our test configuration
    (buildAction as any).loader = {
      load: vi.fn().mockResolvedValue(makeConfiguration()),
    };

    // Stub tsconfig provider
    (buildAction as any).tsConfigProvider = {
      getByConfigFilename: vi.fn().mockReturnValue({
        options: { outDir: 'dist' },
      }),
    };

    // Stub the per-app assets manager factory
    (buildAction as any).createAssetsManager = vi.fn(() => ({
      copyAssets: vi.fn(),
      closeWatchers: vi.fn().mockResolvedValue(undefined),
    }));

    vi.clearAllMocks();
  });

  describe('getRspackConfigFactoryByPath', () => {
    it('should return identity function when config file is not available and path is default', async () => {
      // Access private method via prototype
      const proto = Object.getPrototypeOf(buildAction);
      const method =
        proto.getRspackConfigFactoryByPath ||
        (buildAction as any)['getRspackConfigFactoryByPath'];

      const result = await method.call(
        buildAction,
        'rspack.config.js',
        'rspack.config.js',
      );
      expect(typeof result).toBe('function');
      expect(result({})).toEqual({});
    });
  });

  describe('runBuild with rspack builder', () => {
    it('should dispatch to rspack compiler when builder type is rspack', async () => {
      await buildAction.runBuild(
        [undefined],
        { builder: 'rspack' },
        false,
        false,
      );

      expect(RspackCompiler).toHaveBeenCalled();
    });

    it('should forward rspackPath option to getRspackConfigPath helper', async () => {
      // Return undefined so runRspack falls back to the default config filename
      // and the (mocked) resolve-module-path short-circuits the require call.
      vi.mocked(getRspackConfigPath).mockReturnValue(undefined);

      await buildAction.runBuild(
        [undefined],
        { builder: 'rspack', rspackPath: 'custom.rspack.config.js' },
        false,
        false,
      );

      expect(getRspackConfigPath).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({ rspackPath: 'custom.rspack.config.js' }),
        undefined,
      );
    });

    it('should not use rspack compiler when builder type is webpack', async () => {
      // Reconfigure loader to return webpack builder
      (buildAction as any).loader = {
        load: vi.fn().mockResolvedValue(
          makeConfiguration({
            compilerOptions: {
              builder: { type: 'webpack' },
              webpack: false,
              plugins: [],
              assets: [],
              manualRestart: false,
            },
          }),
        ),
      };

      vi.mocked(RspackCompiler).mockClear();

      await buildAction.runBuild(
        [undefined],
        { builder: 'webpack' },
        false,
        false,
      );

      expect(WebpackCompiler).toHaveBeenCalled();
      expect(RspackCompiler).not.toHaveBeenCalled();
    });
  });

  describe('runBuild parallel concurrency', () => {
    // Each test in this suite uses three apps so the parallel branch is taken.
    // We replace `runRspack` with a fast tracker so we can assert how many
    // apps were built — and, critically, that the loop terminates instead of
    // spinning forever on a non-positive concurrency value.
    const buildAllThreeApps = async (parallel: unknown) => {
      const builtApps: Array<string | undefined> = [];
      (buildAction as any).runRspack = vi.fn(
        async (_config: unknown, appName: string | undefined) => {
          builtApps.push(appName);
        },
      );

      await buildAction.runBuild(
        ['a', 'b', 'c'],
        { builder: 'rspack', parallel },
        false,
        false,
      );

      return builtApps;
    };

    it('should build sequentially when parallel is 0 (falsy)', async () => {
      // 0 is falsy so the action takes the sequential branch — every app
      // should still build exactly once.
      const built = await buildAllThreeApps(0);

      expect(built.sort()).toEqual(['a', 'b', 'c']);
    });

    it('should not loop forever when parallel is a negative number', async () => {
      // Without the guard, `concurrency = -1` makes `i += -1` decrement
      // forever. Vitest will hit the test timeout if the regression returns.
      const built = await buildAllThreeApps(-1);

      expect(built.sort()).toEqual(['a', 'b', 'c']);
    });

    it('should not loop forever when parallel is NaN', async () => {
      // Without the guard, `i += NaN` keeps `i` at NaN and the loop never
      // exits.
      const built = await buildAllThreeApps(Number.NaN);

      expect(built.sort()).toEqual(['a', 'b', 'c']);
    });

    it('should respect a positive parallel concurrency and build every app once', async () => {
      const built = await buildAllThreeApps(2);

      expect(built.sort()).toEqual(['a', 'b', 'c']);
    });

    it('should treat `parallel: true` as unlimited and build every app once', async () => {
      const built = await buildAllThreeApps(true);

      expect(built.sort()).toEqual(['a', 'b', 'c']);
    });
  });

  describe('output directory cleanup', () => {
    it('should clean every outDir before the first app starts building', async () => {
      // Apps in a monorepo share `dist` by default, so a delete that runs
      // inside a per-app build wipes output another app already emitted.
      const events: string[] = [];
      vi.mocked(deleteOutDirIfEnabled).mockImplementation(async () => {
        events.push('delete');
      });
      (buildAction as any).runRspack = vi.fn(async () => {
        events.push('build');
      });

      await buildAction.runBuild(
        ['a', 'b', 'c'],
        { builder: 'rspack' },
        false,
        false,
      );

      expect(events).toEqual([
        'delete',
        'delete',
        'delete',
        'build',
        'build',
        'build',
      ]);
    });

    it('should clean every outDir before any app starts building in parallel mode', async () => {
      const events: string[] = [];
      vi.mocked(deleteOutDirIfEnabled).mockImplementation(async () => {
        events.push('delete');
      });
      (buildAction as any).runRspack = vi.fn(async () => {
        events.push('build');
      });

      await buildAction.runBuild(
        ['a', 'b', 'c'],
        { builder: 'rspack', parallel: true },
        false,
        false,
      );

      expect(events.indexOf('build')).toBe(3);
    });
  });

  describe('assets manager scoping', () => {
    it('should give every app its own assets manager', async () => {
      // A shared manager lets the first app to finish close the asset
      // watchers of apps that are still building under --parallel.
      (buildAction as any).runRspack = vi.fn();

      await buildAction.runBuild(
        ['a', 'b', 'c'],
        { builder: 'rspack', parallel: true },
        false,
        false,
      );

      expect((buildAction as any).createAssetsManager).toHaveBeenCalledTimes(3);
    });
  });

  describe('assets root', () => {
    // A monorepo app tsconfig, as `nest g app` writes it
    const monorepoTsConfig: Record<string, any> = {
      options: { outDir: 'dist/apps/api', rootDir: '../..' },
      fileNames: ['apps/api/src/main.ts'],
    };
    const tsConfigWithFileOutsideSrc: Record<string, any> = {
      options: { outDir: 'dist' },
      fileNames: ['src/main.ts', 'prisma.config.ts'],
    };

    const rootDirOfCopiedAssets = async (
      builder: string,
      tsConfig = monorepoTsConfig,
    ) => {
      const copyAssets = vi.fn();
      (buildAction as any).createAssetsManager = vi.fn(() => ({
        copyAssets,
        closeWatchers: vi.fn().mockResolvedValue(undefined),
      }));
      (buildAction as any).tsConfigProvider = {
        getByConfigFilename: vi.fn().mockReturnValue(tsConfig),
      };
      for (const method of ['runRspack', 'runWebpack', 'runSwc', 'runTsc']) {
        (buildAction as any)[method] = vi.fn();
      }

      await buildAction.runBuild(['api'], { builder }, false, false);
      return copyAssets.mock.calls[0][5];
    };

    it.each(['webpack', 'rspack'])(
      'should copy the assets of a %s bundle relative to the source root',
      async (builder) => {
        expect(await rootDirOfCopiedAssets(builder)).toBeUndefined();
      },
    );

    it.each(['tsc', 'swc'])(
      'should copy the assets of a %s build relative to the tsconfig rootDir',
      async (builder) => {
        expect(await rootDirOfCopiedAssets(builder)).toBeDefined();
      },
    );

    it('should copy the assets of an swc build relative to the source root that swc strips', async () => {
      expect(
        await rootDirOfCopiedAssets('swc', tsConfigWithFileOutsideSrc),
      ).toBe(resolve('src'));
    });

    it('should use the source root of the swc app being built', async () => {
      (buildAction as any).loader = {
        load: vi
          .fn()
          .mockResolvedValue(
            makeConfiguration({ projects: { api: { sourceRoot: 'api' } } }),
          ),
      };

      expect(
        await rootDirOfCopiedAssets('swc', tsConfigWithFileOutsideSrc),
      ).toBe(resolve('api'));
    });

    it('should keep the common root of the files for a tsc build', async () => {
      expect(
        await rootDirOfCopiedAssets('tsc', tsConfigWithFileOutsideSrc),
      ).toBe(resolve('.'));
    });
  });

  describe('warnOnIgnoredLibraryAssets', () => {
    const configurationWithLibrary = (includeLibraryAssets?: string[]) =>
      makeConfiguration({
        compilerOptions: {
          builder: { type: 'rspack' },
          webpack: false,
          plugins: [],
          assets: [],
          manualRestart: false,
          ...(includeLibraryAssets ? { includeLibraryAssets } : {}),
        } as any,
        projects: {
          api: { type: 'application', compilerOptions: {} },
          shared: {
            type: 'library',
            compilerOptions: { assets: ['**/*.graphql'] },
          },
        } as any,
      });

    const buildApiApp = async (includeLibraryAssets?: string[]) => {
      (buildAction as any).loader = {
        load: vi
          .fn()
          .mockResolvedValue(configurationWithLibrary(includeLibraryAssets)),
      };
      (buildAction as any).runRspack = vi.fn();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await buildAction.runBuild(['api'], { builder: 'rspack' }, false, false);

      const warnings = warn.mock.calls.map((call) => String(call[0]));
      warn.mockRestore();
      return warnings.filter((message) => message.includes('shared'));
    };

    it('should warn when a library with assets is not included', async () => {
      expect(await buildApiApp()).toHaveLength(1);
    });

    it('should not warn when the library is listed in includeLibraryAssets', async () => {
      // Those assets *are* copied, so the warning would be plainly wrong.
      expect(await buildApiApp(['shared'])).toHaveLength(0);
    });

    it('should warn only once per build rather than once per app', async () => {
      (buildAction as any).loader = {
        load: vi.fn().mockResolvedValue(configurationWithLibrary()),
      };
      (buildAction as any).runRspack = vi.fn();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await buildAction.runBuild(
        ['api', 'api2'],
        { builder: 'rspack' },
        false,
        false,
      );

      const warnings = warn.mock.calls
        .map((call) => String(call[0]))
        .filter((message) => message.includes('shared'));
      warn.mockRestore();

      expect(warnings).toHaveLength(1);
    });
  });

  describe('emitDeclarations resolution', () => {
    // getValueOrDefault returns the CLI value whenever it is not null or
    // undefined, so the command layer must leave the option undefined when the
    // flag is absent — otherwise nest-cli.json can never enable it.
    const emitDeclarationsPassedToSwc = async (
      configEmitDeclarations: boolean | undefined,
      cliEmitDeclarations: boolean | undefined,
    ) => {
      (buildAction as any).loader = {
        load: vi.fn().mockResolvedValue(
          makeConfiguration({
            compilerOptions: {
              builder: { type: 'swc' },
              webpack: false,
              plugins: [],
              assets: [],
              manualRestart: false,
              ...(configEmitDeclarations !== undefined
                ? { emitDeclarations: configEmitDeclarations }
                : {}),
            } as any,
          }),
        ),
      };
      const runSwc = vi.fn();
      (buildAction as any).runSwc = runSwc;

      await buildAction.runBuild(
        [undefined],
        { builder: 'swc', emitDeclarations: cliEmitDeclarations },
        false,
        false,
      );

      // runSwc(configuration, appName, tsconfig, watch, options, tsOptions,
      //        tsConfigExclude, emitDeclarations, onSuccess, assetsManager)
      return runSwc.mock.calls[0][7];
    };

    it('honours compilerOptions.emitDeclarations when the flag is absent', async () => {
      expect(await emitDeclarationsPassedToSwc(true, undefined)).toBe(true);
    });

    it('stays falsy when neither the config nor the flag enable it', async () => {
      expect(
        await emitDeclarationsPassedToSwc(undefined, undefined),
      ).toBeFalsy();
    });

    it('honours the CLI flag when the config says nothing', async () => {
      expect(await emitDeclarationsPassedToSwc(undefined, true)).toBe(true);
    });

    it('lets the CLI flag win over the config', async () => {
      expect(await emitDeclarationsPassedToSwc(false, true)).toBe(true);
    });

    it('warns when emitDeclarations is requested for a non-swc builder', async () => {
      (buildAction as any).runRspack = vi.fn();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await buildAction.runBuild(
        [undefined],
        { builder: 'rspack', emitDeclarations: true },
        false,
        false,
      );

      const warnings = warn.mock.calls.map((call) => String(call[0]));
      warn.mockRestore();

      expect(
        warnings.some((message) => message.includes('"emitDeclarations"')),
      ).toBe(true);
    });
  });

  describe('CLI plugins & typeCheck', () => {
    const pluginWarnings = async (builder: string, plugins: string[]) => {
      (buildAction as any).loader = {
        load: vi.fn().mockResolvedValue(
          makeConfiguration({
            compilerOptions: {
              builder: { type: builder as any },
              webpack: false,
              plugins,
              assets: [],
              manualRestart: false,
            } as any,
          }),
        ),
      };
      (buildAction as any).runRspack = vi.fn();
      (buildAction as any).runTsc = vi.fn();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await buildAction.runBuild([undefined], { builder }, false, false);

      const warnings = warn.mock.calls.map((call) => String(call[0]));
      warn.mockRestore();
      return warnings.filter((message) => message.includes('"plugins"'));
    };

    it('defers rspack CLI plugin warnings to RspackCompiler', async () => {
      expect(await pluginWarnings('rspack', ['@nestjs/swagger'])).toHaveLength(
        0,
      );
    });

    it('does not warn when no plugin is configured', async () => {
      expect(await pluginWarnings('rspack', [])).toHaveLength(0);
    });

    it('does not warn for the tsc builder', async () => {
      expect(await pluginWarnings('tsc', ['@nestjs/swagger'])).toHaveLength(0);
    });

    it('forwards typeCheck option to runRspack', async () => {
      (buildAction as any).loader = {
        load: vi.fn().mockResolvedValue(
          makeConfiguration({
            compilerOptions: {
              builder: { type: 'rspack' },
              webpack: false,
              plugins: [],
              assets: [],
              manualRestart: false,
            } as any,
          }),
        ),
      };
      const runRspack = vi.fn();
      (buildAction as any).runRspack = runRspack;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await buildAction.runBuild(
        [undefined],
        { builder: 'rspack', typeCheck: true },
        false,
        false,
      );

      const warnings = warn.mock.calls.map((call) => String(call[0]));
      warn.mockRestore();

      expect(runRspack).toHaveBeenCalledTimes(1);
      expect(runRspack.mock.calls[0][2]).toEqual(
        expect.objectContaining({ typeCheck: true }),
      );
      expect(warnings.some((message) => message.includes('"typeCheck"'))).toBe(
        false,
      );
    });

    it('warns when typeCheck is requested for a builder other than swc or rspack', async () => {
      (buildAction as any).runTsc = vi.fn();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await buildAction.runBuild(
        [undefined],
        { builder: 'tsc', typeCheck: true },
        false,
        false,
      );

      const warnings = warn.mock.calls.map((call) => String(call[0]));
      warn.mockRestore();

      expect(warnings.some((message) => message.includes('"typeCheck"'))).toBe(
        true,
      );
    });
  });

  describe('error propagation and watcher cleanup', () => {
    it('closes asset watchers and propagates compiler errors in parallel builds', async () => {
      const managers: Array<{ closeWatchers: ReturnType<typeof vi.fn> }> = [];
      (buildAction as any).createAssetsManager = vi.fn(() => {
        const manager = {
          copyAssets: vi.fn(),
          closeWatchers: vi.fn().mockResolvedValue(undefined),
        };
        managers.push(manager);
        return manager;
      });
      (buildAction as any).runRspack = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('Rspack compilation failed.'));

      await expect(
        buildAction.runBuild(
          ['a', 'b'],
          { builder: 'rspack', parallel: true },
          false,
          false,
        ),
      ).rejects.toThrow('Rspack compilation failed.');

      expect(managers).toHaveLength(2);
      expect(managers[1].closeWatchers).toHaveBeenCalledTimes(1);
    });

    it('waits for slower sibling builds in a parallel chunk to settle before rejecting', async () => {
      let resolveSlowBuild!: () => void;
      let slowBuildSettled = false;

      (buildAction as any).runRspack = vi
        .fn()
        .mockImplementationOnce(() => Promise.reject(new Error('fast fail')))
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              resolveSlowBuild = () => {
                slowBuildSettled = true;
                resolve();
              };
            }),
        );

      const buildPromise = buildAction.runBuild(
        ['a', 'b'],
        { builder: 'rspack', parallel: true },
        false,
        false,
      );

      // Flush microtasks for the fast failure; the chunk must still wait for 'b'.
      await new Promise((resolve) => setImmediate(resolve));
      let settled = false;
      void buildPromise.catch(() => {
        settled = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);

      resolveSlowBuild();
      await expect(buildPromise).rejects.toThrow('fast fail');
      expect(slowBuildSettled).toBe(true);
    });

    it('exits with code 1 in handle() when runBuild rejects', async () => {
      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => undefined) as never);
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      vi.spyOn(buildAction, 'runBuild').mockRejectedValue(
        new Error('Found 2 compilation error(s).'),
      );

      await buildAction.handle({
        apps: [],
        watch: false,
        watchAssets: false,
      });

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Found 2 compilation error(s).'),
      );
      expect(exitSpy).toHaveBeenCalledWith(1);

      exitSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    });
  });

  describe('builder validation', () => {
    it('rejects invalid builder in --all before deleting outDir or building valid apps', async () => {
      (buildAction as any).loader = {
        load: vi.fn().mockResolvedValue(
          makeConfiguration({
            projects: {
              api: {
                type: 'application',
                compilerOptions: { builder: 'rspack', deleteOutDir: true },
              },
              broken: {
                type: 'application',
                compilerOptions: { builder: 'esbuild' as any },
              },
            },
          }),
        ),
      };

      await expect(
        buildAction.runBuild([], { all: true }, false, false),
      ).rejects.toThrow(
        'Invalid builder "esbuild" for project "broken". Available builders: tsc, webpack, swc, rspack.',
      );

      expect(deleteOutDirIfEnabled).not.toHaveBeenCalled();
      expect(RspackCompiler).not.toHaveBeenCalled();
    });
  });

  describe('CLI --builder precedence over compilerOptions.webpack', () => {
    it('lets CLI --builder override root compilerOptions.webpack: true', async () => {
      (buildAction as any).loader = {
        load: vi.fn().mockResolvedValue(
          makeConfiguration({
            compilerOptions: {
              webpack: true,
              plugins: [],
              assets: [],
              manualRestart: false,
            },
          }),
        ),
      };
      const runSwc = vi.fn();
      (buildAction as any).runSwc = runSwc;

      await buildAction.runBuild([undefined], { builder: 'swc' }, false, false);

      expect(runSwc).toHaveBeenCalledTimes(1);
      expect(WebpackCompiler).not.toHaveBeenCalled();
    });

    it('lets CLI --builder override per-project compilerOptions.webpack: true', async () => {
      (buildAction as any).loader = {
        load: vi.fn().mockResolvedValue(
          makeConfiguration({
            projects: {
              api: {
                type: 'application',
                compilerOptions: { webpack: true },
              },
            },
          }),
        ),
      };
      const runSwc = vi.fn();
      (buildAction as any).runSwc = runSwc;

      await buildAction.runBuild(['api'], { builder: 'swc' }, false, false);

      expect(runSwc).toHaveBeenCalledTimes(1);
      expect(WebpackCompiler).not.toHaveBeenCalled();
    });

    it('lets a per-project builder override root compilerOptions.webpack: true', async () => {
      (buildAction as any).loader = {
        load: vi.fn().mockResolvedValue(
          makeConfiguration({
            compilerOptions: {
              webpack: true,
              plugins: [],
              assets: [],
              manualRestart: false,
            },
            projects: {
              api: {
                type: 'application',
                compilerOptions: { builder: 'swc' },
              },
            },
          }),
        ),
      };
      const runSwc = vi.fn();
      (buildAction as any).runSwc = runSwc;

      await buildAction.runBuild(['api'], {}, false, false);

      expect(runSwc).toHaveBeenCalledTimes(1);
      expect(WebpackCompiler).not.toHaveBeenCalled();
    });

    it('keeps per-project compilerOptions.webpack: true next to a per-project builder', async () => {
      (buildAction as any).loader = {
        load: vi.fn().mockResolvedValue(
          makeConfiguration({
            projects: {
              api: {
                type: 'application',
                compilerOptions: { webpack: true, builder: 'swc' },
              },
            },
          }),
        ),
      };

      await buildAction.runBuild(['api'], {}, false, false);

      expect(WebpackCompiler).toHaveBeenCalledTimes(1);
    });

    it('keeps compilerOptions.webpack: true when CLI --builder is omitted', async () => {
      (buildAction as any).loader = {
        load: vi.fn().mockResolvedValue(
          makeConfiguration({
            compilerOptions: {
              webpack: true,
              builder: { type: 'tsc' },
              plugins: [],
              assets: [],
              manualRestart: false,
            },
          }),
        ),
      };

      await buildAction.runBuild([undefined], {}, false, false);

      expect(WebpackCompiler).toHaveBeenCalledTimes(1);
    });

    it('still respects explicit CLI --webpack: false (--tsc)', async () => {
      (buildAction as any).loader = {
        load: vi.fn().mockResolvedValue(
          makeConfiguration({
            compilerOptions: {
              webpack: true,
              builder: { type: 'tsc' },
              plugins: [],
              assets: [],
              manualRestart: false,
            },
          }),
        ),
      };
      const runTsc = vi.fn();
      (buildAction as any).runTsc = runTsc;

      await buildAction.runBuild([undefined], { webpack: false }, false, false);

      expect(runTsc).toHaveBeenCalledTimes(1);
      expect(WebpackCompiler).not.toHaveBeenCalled();
    });
  });

  describe('tsc builder on TypeScript 7', () => {
    it.each([
      [
        'TypeScript 7 alone, or TypeScript 6 next to "@typescript/native"',
        true,
      ],
      ['TypeScript 6 alone', false],
    ])('%s: native compiler = %s', async (_, native) => {
      (buildAction as any).tsLoader = {
        usesNativeCompiler: vi.fn(() => native),
      };
      const runNativeTsc = vi.fn();
      (buildAction as any).runNativeTsc = runNativeTsc;
      vi.doMock('../../lib/compiler/compiler.js', () => ({
        Compiler: vi.fn(function () {
          return { run: vi.fn() };
        }),
      }));

      await (buildAction as any).runTsc(
        false,
        {},
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        undefined,
        { closeWatchers: vi.fn() },
      );

      expect(runNativeTsc).toHaveBeenCalledTimes(native ? 1 : 0);
      vi.doUnmock('../../lib/compiler/compiler.js');
    });
  });
});
