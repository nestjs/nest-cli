import * as childProcess from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { stat } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { swcDefaultsFactory } from '../../../../lib/compiler/defaults/swc-defaults.js';
import { getValueOrDefault } from '../../../../lib/compiler/helpers/get-value-or-default.js';
import { PluginsLoader } from '../../../../lib/compiler/plugins/plugins-loader.js';
import { SwcCompiler } from '../../../../lib/compiler/swc/swc-compiler.js';
import { watchDirectoryRecursively } from '../../../../lib/compiler/watchers/recursive-directory-watcher.js';

vi.mock('../../../../lib/compiler/defaults/swc-defaults.js', () => ({
  swcDefaultsFactory: vi.fn(),
}));

vi.mock('../../../../lib/compiler/helpers/get-value-or-default.js', () => ({
  getValueOrDefault: vi.fn(),
}));

vi.mock(
  '../../../../lib/compiler/watchers/recursive-directory-watcher.js',
  () => ({
    watchDirectoryRecursively: vi.fn(async () => ({ close: vi.fn() })),
  }),
);
vi.mock('child_process', async () => ({
  ...(await vi.importActual('child_process')),
  spawnSync: vi.fn(),
  fork: vi.fn(),
}));
vi.mock('fs/promises', () => ({
  stat: vi.fn(),
}));

describe('SWC Compiler', () => {
  let compiler: SwcCompiler;
  let debounceMock = vi.fn();
  const swcOptionsFixture = {
    swcOptions: {},
    cliOptions: {},
  } as ReturnType<typeof swcDefaultsFactory>;

  const callRunCompiler = async ({
    configuration,
    tsconfig,
    appName,
    extras,
    onSuccess,
  }: any) => {
    return await compiler.run(
      configuration || {},
      tsconfig || '',
      appName || '',
      extras || {},
      onSuccess ?? vi.fn(),
    );
  };

  beforeEach(() => {
    const PluginsLoaderStub = {
      load: () => vi.fn(),
      resolvePluginReferences: () => vi.fn(),
    } as unknown as PluginsLoader;

    compiler = new SwcCompiler(PluginsLoaderStub);

    compiler['runSwc'] = vi.fn();
    compiler['runTypeChecker'] = vi.fn();
    compiler['debounce'] = debounceMock;
    compiler['watchFilesInOutDir'] = vi.fn();

    vi.clearAllMocks();
  });

  describe('run', () => {
    it('should call swcDefaultsFactory with tsOptions and configuration', async () => {
      const fixture = {
        extras: {
          tsOptions: {
            _tsOptionsTest: {},
          },
        },
        configuration: {
          _configurationTest: {},
        },
      };

      await callRunCompiler({
        configuration: fixture.configuration,
        extras: fixture.extras,
      });
      expect(vi.mocked(swcDefaultsFactory)).toHaveBeenCalledWith(
        fixture.extras.tsOptions,
        fixture.configuration,
        undefined,
        '',
      );
    });

    it('should pass the application name to swcDefaultsFactory', async () => {
      // In a monorepo the factory needs the application name to resolve that
      // application's own "sourceRoot".
      const fixture = {
        extras: {
          tsOptions: {
            _tsOptionsTest: {},
          },
        },
        configuration: {
          _configurationTest: {},
        },
        appName: 'appNameTest',
      };

      await callRunCompiler(fixture);

      expect(vi.mocked(swcDefaultsFactory)).toHaveBeenCalledWith(
        fixture.extras.tsOptions,
        fixture.configuration,
        undefined,
        fixture.appName,
      );
    });

    it('should call getValueOrDefault with configuration, swcrcPath and appName', async () => {
      const fixture = {
        configuration: '_configurationTest',
        appName: 'appNameTest',
      };

      await callRunCompiler({
        configuration: fixture.configuration,
        appName: fixture.appName,
      });

      expect(vi.mocked(getValueOrDefault)).toHaveBeenCalledWith(
        fixture.configuration,
        'compilerOptions.builder.options.swcrcPath',
        fixture.appName,
      );
    });

    it('should not call runTypeChecker when extras.typeCheck is false', async () => {
      const fixture = {
        extras: {
          watch: false,
          typeCheck: false,
          tsOptions: null,
        },
      };

      fixture.extras.watch = true;
      await callRunCompiler({
        extras: fixture.extras,
      });

      fixture.extras.watch = false;
      await callRunCompiler({
        extras: fixture.extras,
      });

      expect(compiler['runTypeChecker']).not.toHaveBeenCalled();
    });

    it('should call runTypeChecker when extras.typeCheck is true', async () => {
      const fixture = {
        configuration: '_configurationTest',
        tsConfigPath: 'tsConfigPathTest',
        appName: 'appNameTest',
        extras: {
          watch: false,
          typeCheck: true,
          tsOptions: null,
        },
      };

      fixture.extras.watch = true;
      await callRunCompiler({
        configuration: fixture.configuration,
        extras: fixture.extras,
        appName: fixture.appName,
        tsconfig: fixture.tsConfigPath,
      });

      fixture.extras.watch = false;
      await callRunCompiler({
        configuration: fixture.configuration,
        extras: fixture.extras,
        appName: fixture.appName,
        tsconfig: fixture.tsConfigPath,
      });

      expect(compiler['runTypeChecker']).toHaveBeenCalledTimes(2);
      expect(compiler['runTypeChecker']).toHaveBeenCalledWith(
        fixture.configuration,
        fixture.tsConfigPath,
        fixture.appName,
        fixture.extras,
      );
    });

    it('should call runSwc', async () => {
      vi.mocked(swcDefaultsFactory).mockReturnValueOnce(swcOptionsFixture);
      vi.mocked(getValueOrDefault).mockReturnValueOnce('swcrcPathTest');

      const fixture = {
        extras: {
          watch: false,
        },
      };

      fixture.extras.watch = true;
      await callRunCompiler({
        extras: fixture.extras,
      });

      expect(compiler['runSwc']).toHaveBeenCalledWith(
        swcOptionsFixture,
        fixture.extras,
        'swcrcPathTest',
      );

      fixture.extras.watch = false;
      await callRunCompiler({
        extras: fixture.extras,
      });

      expect(compiler['runSwc']).toHaveBeenCalledWith(
        swcOptionsFixture,
        fixture.extras,
        'swcrcPathTest',
      );
    });

    it('should not call onSuccess method when is not defined', async () => {
      expect(async () => {
        await callRunCompiler({});
      }).not.toThrow();
    });

    it('should call onSuccess method when is defined', async () => {
      const onSuccessMock = vi.fn();
      await callRunCompiler({
        onSuccess: onSuccessMock,
        extras: {
          watch: false,
        },
      });

      await callRunCompiler({
        onSuccess: onSuccessMock,
        extras: {
          watch: true,
        },
      });

      expect(onSuccessMock).toHaveBeenCalledTimes(2);
    });

    it('should not call watchFilesInOutDir or debounce method when extras.watch is false', async () => {
      await callRunCompiler({
        extras: {
          watch: false,
        },
      });

      expect(compiler['watchFilesInOutDir']).not.toHaveBeenCalled();
      expect(compiler['debounce']).not.toHaveBeenCalled();
    });

    it('should not call watchFilesInOutDir or debounce method when extras.watch is true but onSuccess is not defined', async () => {
      await callRunCompiler({
        extras: {
          watch: true,
        },
        onSuccess: false,
      });

      expect(compiler['watchFilesInOutDir']).not.toHaveBeenCalled();
      expect(compiler['debounce']).not.toHaveBeenCalled();
    });

    it('should call debounce method with debounceTime and onSuccess method and when extras.watch is true', async () => {
      const fixture = {
        onSuccess: vi.fn(),
      };

      await callRunCompiler({
        onSuccess: fixture.onSuccess,
        extras: {
          watch: true,
        },
      });

      expect(compiler['debounce']).toHaveBeenCalledWith(fixture.onSuccess, 150);
    });

    it('should call watchFilesInOutDir method with swcOptions and callback when extras.watch is true', async () => {
      vi.mocked(swcDefaultsFactory).mockReturnValueOnce(swcOptionsFixture);
      debounceMock.mockReturnValueOnce('debounceTest');

      await callRunCompiler({
        extras: {
          watch: true,
        },
      });

      expect(compiler['watchFilesInOutDir']).toHaveBeenCalledWith(
        swcOptionsFixture,
        'debounceTest',
      );
    });

    it('should not call closeWatchers method when extras.watch is true', async () => {
      const closeWatchersMock = vi.fn();
      const fixture = {
        extras: {
          watch: true,
          assetsManager: {
            closeWatchers: closeWatchersMock,
          },
        },
      };

      await callRunCompiler({
        extras: fixture.extras,
      });

      await callRunCompiler({
        extras: fixture.extras,
        onSuccess: false,
      });

      expect(closeWatchersMock).not.toHaveBeenCalled();
    });

    it('should call closeWatchers method when extras.watch is false', async () => {
      const closeWatchersMock = vi.fn();
      const fixture = {
        extras: {
          watch: false,
          assetsManager: {
            closeWatchers: closeWatchersMock,
          },
        },
      };

      await callRunCompiler({
        extras: fixture.extras,
        onSuccess: false,
      });

      await callRunCompiler({
        extras: fixture.extras,
      });

      expect(closeWatchersMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('runTypeChecker', () => {
    it('should fork the type checker with the built application source root', async () => {
      // Resolve for real, so the assertion covers the lookup and not only that
      // something was passed through.
      const { getValueOrDefault: resolve } = await vi.importActual<
        typeof import('../../../../lib/compiler/helpers/get-value-or-default.js')
      >('../../../../lib/compiler/helpers/get-value-or-default.js');
      vi.mocked(getValueOrDefault).mockImplementation(resolve);

      // `compiler` has runTypeChecker stubbed out for the `run` tests.
      const uncheckedCompiler = new SwcCompiler({
        load: () => vi.fn(),
        resolvePluginReferences: () => vi.fn(),
      } as unknown as PluginsLoader);

      vi.mocked(childProcess.fork).mockReturnValue({
        pid: 1234,
      } as unknown as childProcess.ChildProcess);

      uncheckedCompiler['runTypeChecker'](
        {
          // The root "sourceRoot" and "plugins" belong to the default
          // application.
          sourceRoot: 'apps/main-app/src',
          compilerOptions: { plugins: [] },
          projects: {
            api: {
              sourceRoot: 'apps/api/src',
              compilerOptions: { plugins: ['@nestjs/swagger'] },
            },
          },
        } as any,
        'apps/api/tsconfig.app.json',
        'api',
        { watch: true } as any,
      );

      expect(vi.mocked(childProcess.fork)).toHaveBeenCalledWith(
        expect.stringContaining('forked-type-checker.js'),
        [
          'apps/api/tsconfig.app.json',
          'api',
          'apps/api/src',
          JSON.stringify(['@nestjs/swagger']),
          'false',
        ],
        { cwd: process.cwd() },
      );
    });

    it('should tell the forked type checker to stay silent in silent mode', () => {
      vi.mocked(getValueOrDefault).mockReturnValue(undefined);
      const uncheckedCompiler = new SwcCompiler({
        load: () => vi.fn(),
        resolvePluginReferences: () => vi.fn(),
      } as unknown as PluginsLoader);
      vi.mocked(childProcess.fork).mockReturnValue({
        pid: 1234,
      } as unknown as childProcess.ChildProcess);

      uncheckedCompiler['runTypeChecker']({} as any, 'tsconfig.json', '', {
        watch: true,
        silent: true,
      });

      expect(vi.mocked(childProcess.fork)).toHaveBeenCalledWith(
        expect.stringContaining('forked-type-checker.js'),
        expect.arrayContaining(['true']),
        { cwd: process.cwd() },
      );
    });

    it('should not log the type check result in silent mode', async () => {
      const uncheckedCompiler = new SwcCompiler({
        load: () => vi.fn(),
        resolvePluginReferences: () => vi.fn(),
      } as unknown as PluginsLoader);
      uncheckedCompiler['loadPlugins'] = vi.fn(() => ({
        readonlyVisitors: [],
      })) as any;
      uncheckedCompiler['getPathToSource'] = vi.fn(() => 'src');
      const hostRun = vi.fn((_path: string, options: any) =>
        options.onTypeCheck({}),
      );
      (uncheckedCompiler as any).typeCheckerHost = { run: hostRun };
      const consoleLogSpy = vi
        .spyOn(console, 'log')
        .mockImplementation(() => {});

      await uncheckedCompiler['runTypeChecker'](
        {} as any,
        'tsconfig.json',
        '',
        {
          watch: false,
          silent: true,
        },
      );
      await new Promise((resolve) => process.nextTick(resolve));

      expect(hostRun).toHaveBeenCalledWith(
        'tsconfig.json',
        expect.objectContaining({ silent: true }),
      );
      expect(consoleLogSpy).not.toHaveBeenCalled();

      consoleLogSpy.mockRestore();
    });
  });

  describe('emitDeclarations', () => {
    it('should call emitDeclarations when extras.emitDeclarations is true and watch is false', async () => {
      compiler['emitDeclarations'] = vi.fn().mockReturnValue(true);

      await callRunCompiler({
        configuration: '_configurationTest',
        tsconfig: 'tsconfig.json',
        appName: 'appNameTest',
        extras: {
          watch: false,
          typeCheck: false,
          emitDeclarations: true,
          tsOptions: null,
        },
      });

      expect(compiler['emitDeclarations']).toHaveBeenCalledWith(
        'tsconfig.json',
        false,
      );
    });

    it('should call emitDeclarations when extras.emitDeclarations is true and watch is true', async () => {
      compiler['emitDeclarations'] = vi.fn().mockReturnValue(true);

      await callRunCompiler({
        configuration: '_configurationTest',
        tsconfig: 'tsconfig.json',
        appName: 'appNameTest',
        extras: {
          watch: true,
          typeCheck: false,
          emitDeclarations: true,
          tsOptions: null,
        },
      });

      expect(compiler['emitDeclarations']).toHaveBeenCalledWith(
        'tsconfig.json',
        false,
      );
    });

    it('should not call emitDeclarations when extras.emitDeclarations is false', async () => {
      compiler['emitDeclarations'] = vi.fn();

      await callRunCompiler({
        configuration: '_configurationTest',
        tsconfig: 'tsconfig.json',
        appName: 'appNameTest',
        extras: {
          watch: false,
          typeCheck: false,
          emitDeclarations: false,
          tsOptions: null,
        },
      });

      expect(compiler['emitDeclarations']).not.toHaveBeenCalled();
    });

    it('should fail a one-shot build when declaration emission fails', async () => {
      compiler['emitDeclarations'] = vi.fn().mockReturnValue(false);
      const onSuccess = vi.fn();

      await expect(
        callRunCompiler({
          tsconfig: 'tsconfig.json',
          extras: { watch: false, typeCheck: false, emitDeclarations: true },
          onSuccess,
        }),
      ).rejects.toThrow('Failed to emit declaration files');
      expect(onSuccess).not.toHaveBeenCalled();
    });

    it('should spawn tsc without a shell and with --emitDeclarationOnly flag', async () => {
      const originalEmitDeclarations =
        SwcCompiler.prototype['emitDeclarations'];
      compiler['emitDeclarations'] = originalEmitDeclarations.bind(compiler);

      (childProcess.spawnSync as ReturnType<typeof vi.fn>).mockReturnValue({
        status: 0,
      });

      compiler['emitDeclarations']('tsconfig.json');

      // Flush process.nextTick to avoid "Cannot log after tests are done" warning
      await new Promise((resolve) => process.nextTick(resolve));

      expect(childProcess.spawnSync).toHaveBeenCalledWith(
        process.execPath,
        [
          expect.stringMatching(/typescript[\\/]bin[\\/]tsc$/),
          '--emitDeclarationOnly',
          '-p',
          'tsconfig.json',
        ],
        { cwd: process.cwd(), stdio: 'inherit' },
      );
    });

    it('should pass silent mode to emitDeclarations', async () => {
      compiler['emitDeclarations'] = vi.fn().mockReturnValue(true);

      await callRunCompiler({
        configuration: '_configurationTest',
        tsconfig: 'tsconfig.json',
        appName: 'appNameTest',
        extras: {
          watch: false,
          typeCheck: false,
          emitDeclarations: true,
          tsOptions: null,
          silent: true,
        },
      });

      expect(compiler['emitDeclarations']).toHaveBeenCalledWith(
        'tsconfig.json',
        true,
      );
    });

    it('should not log "Emitting declaration files..." in silent mode', async () => {
      const originalEmitDeclarations =
        SwcCompiler.prototype['emitDeclarations'];
      compiler['emitDeclarations'] = originalEmitDeclarations.bind(compiler);

      (childProcess.spawnSync as ReturnType<typeof vi.fn>).mockReturnValue({
        status: 0,
      });
      const consoleLogSpy = vi
        .spyOn(console, 'log')
        .mockImplementation(() => {});

      compiler['emitDeclarations']('tsconfig.json', true);

      await new Promise((resolve) => process.nextTick(resolve));

      expect(consoleLogSpy).not.toHaveBeenCalled();

      consoleLogSpy.mockRestore();
    });

    it('should complete a one-shot build when tsc reports diagnostics but emits declarations', async () => {
      compiler['emitDeclarations'] =
        SwcCompiler.prototype['emitDeclarations'].bind(compiler);
      (childProcess.spawnSync as ReturnType<typeof vi.fn>).mockReturnValue({
        status: 2,
      });
      const onSuccess = vi.fn();

      await callRunCompiler({
        tsconfig: 'tsconfig.json',
        extras: {
          watch: false,
          typeCheck: false,
          emitDeclarations: true,
          silent: true,
        },
        onSuccess,
      });

      expect(onSuccess).toHaveBeenCalledOnce();
    });

    it('should log the declaration error and keep watching when tsc fails', async () => {
      const originalEmitDeclarations =
        SwcCompiler.prototype['emitDeclarations'];
      compiler['emitDeclarations'] = originalEmitDeclarations.bind(compiler);

      (childProcess.spawnSync as ReturnType<typeof vi.fn>).mockReturnValue({
        status: 1,
      });
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      const onSuccess = vi.fn();
      try {
        await callRunCompiler({
          tsconfig: 'tsconfig.json',
          extras: { watch: true, typeCheck: false, emitDeclarations: true },
          onSuccess,
        });

        // Flush process.nextTick to avoid "Cannot log after tests are done" warning
        await new Promise((resolve) => process.nextTick(resolve));

        expect(consoleErrorSpy).toHaveBeenCalledWith(
          expect.stringContaining('Failed to emit declaration files'),
        );
        expect(onSuccess).toHaveBeenCalledOnce();
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });
  });

  describe('watchFilesInOutDir', () => {
    let originalWatchFilesInOutDir: Function;

    beforeEach(() => {
      // Restore the real implementation that was mocked in the outer beforeEach
      originalWatchFilesInOutDir = SwcCompiler.prototype['watchFilesInOutDir'];
      compiler['watchFilesInOutDir'] =
        originalWatchFilesInOutDir.bind(compiler);
    });

    it('should watch the output directory recursively for emitted files', async () => {
      const onChange = vi.fn();
      const options = {
        cliOptions: {
          outDir: '/tmp/test-out',
        },
      };

      await compiler['watchFilesInOutDir'](options as any, onChange);

      expect(watchDirectoryRecursively).toHaveBeenCalledTimes(1);
      const [dir, watchOptions] = vi.mocked(watchDirectoryRecursively).mock
        .calls[0];
      expect(dir).toBe('/tmp/test-out');
      expect(watchOptions.extensions).toEqual(['.js', '.mjs']);
    });

    it('should trigger onChange for both added and changed files', async () => {
      const onChange = vi.fn();
      const options = {
        cliOptions: {
          outDir: '/tmp/test-out',
        },
      };

      await compiler['watchFilesInOutDir'](options as any, onChange);

      const watchOptions = vi.mocked(watchDirectoryRecursively).mock
        .calls[0][1];
      watchOptions.onAdd!('/tmp/test-out/main.js');
      watchOptions.onChange!('/tmp/test-out/main.js');

      expect(onChange).toHaveBeenCalledTimes(2);
    });

    it('should resolve a relative output directory against the current working directory', async () => {
      const onChange = vi.fn();
      const options = {
        cliOptions: {
          outDir: 'dist',
        },
      };

      await compiler['watchFilesInOutDir'](options as any, onChange);

      expect(vi.mocked(watchDirectoryRecursively).mock.calls[0][0]).toBe(
        join(process.cwd(), 'dist'),
      );
    });
  });

  describe('runSwc', () => {
    let swcCliMock: ReturnType<typeof vi.fn>;
    let onFileAdded: (file: string) => Promise<unknown>;

    beforeEach(() => {
      // Restore the real implementation that was mocked in the outer beforeEach
      compiler['runSwc'] = SwcCompiler.prototype['runSwc'].bind(compiler);

      swcCliMock = vi.fn().mockResolvedValue(undefined);
      onFileAdded = async () => undefined;

      compiler['loadSwcCliBinary'] = vi.fn(() => ({
        default: swcCliMock,
      })) as any;
      compiler['getSwcRcFileContentIfExists'] = vi.fn().mockReturnValue({});
      compiler['watchFilesInSrcDir'] = vi.fn(
        async (_options: any, callback: (file: string) => Promise<unknown>) => {
          onFileAdded = callback;
        },
      ) as any;
    });

    const runInWatchMode = () =>
      compiler['runSwc'](
        {
          swcOptions: {},
          cliOptions: {
            filenames: ['src'],
            sync: false,
            watch: false,
          },
        } as any,
        { watch: true } as any,
      );

    it('should transpile newly added files without inheriting watch mode', async () => {
      await runInWatchMode();

      // The main invocation keeps watch mode enabled
      expect(swcCliMock).toHaveBeenCalledWith(
        expect.objectContaining({
          cliOptions: expect.objectContaining({ watch: true }),
        }),
      );

      await onFileAdded('src/added.ts');

      // The added-file invocation must be one-shot: inheriting watch would
      // register a permanent extra watcher (and leak a worker pool) per added file
      expect(swcCliMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          cliOptions: expect.objectContaining({
            filenames: ['src/added.ts'],
            watch: false,
            sync: true,
          }),
        }),
      );
    });

    it('should run @swc/cli in quiet mode in silent mode', async () => {
      await compiler['runSwc'](
        {
          swcOptions: {},
          cliOptions: { filenames: ['src'], quiet: false, watch: false },
        } as any,
        { watch: false, silent: true } as any,
      );

      expect(swcCliMock).toHaveBeenCalledWith(
        expect.objectContaining({
          cliOptions: expect.objectContaining({ quiet: true }),
        }),
      );
    });

    it('should keep @swc/cli quiet option when not in silent mode', async () => {
      await compiler['runSwc'](
        {
          swcOptions: {},
          cliOptions: { filenames: ['src'], quiet: false, watch: false },
        } as any,
        { watch: false, silent: false } as any,
      );

      expect(swcCliMock).toHaveBeenCalledWith(
        expect.objectContaining({
          cliOptions: expect.objectContaining({ quiet: false }),
        }),
      );
    });

    it('should not reject when a newly added file fails to compile', async () => {
      await runInWatchMode();

      // Outside of watch mode "@swc/cli" rejects on a compilation failure.
      // The rejection would surface in the chokidar "add" handler and take
      // the whole watch process down with it.
      swcCliMock.mockRejectedValueOnce(new Error('Failed to compile:\nfoo.ts'));

      await expect(onFileAdded('src/added.ts')).resolves.toBeUndefined();
    });

    it('should let a .swcrc jsc.baseUrl override the tsconfig directory fallback', async () => {
      compiler['getSwcRcFileContentIfExists'] = vi
        .fn()
        .mockReturnValue({ jsc: { baseUrl: '/custom' } });

      await compiler['runSwc'](
        {
          swcOptions: {
            jsc: {
              baseUrl: '/repo',
              paths: { '@shared/*': ['./src/shared/*'] },
            },
          },
          cliOptions: { filenames: ['src'], sync: false, watch: false },
        } as any,
        { watch: false } as any,
      );

      expect(swcCliMock).toHaveBeenCalledWith(
        expect.objectContaining({
          swcOptions: expect.objectContaining({
            jsc: {
              baseUrl: '/custom',
              paths: { '@shared/*': ['./src/shared/*'] },
            },
          }),
        }),
      );
    });
  });

  describe('watchFilesInSrcDir', () => {
    let originalWatchFilesInSrcDir: Function;

    beforeEach(() => {
      originalWatchFilesInSrcDir = SwcCompiler.prototype['watchFilesInSrcDir'];
      compiler['watchFilesInSrcDir'] =
        originalWatchFilesInSrcDir.bind(compiler);

      vi.mocked(stat).mockResolvedValue({ isDirectory: () => true } as any);
    });

    it('should forward the configured extensions to the watcher', async () => {
      const onFileAdded = vi.fn();
      const options = {
        cliOptions: {
          filenames: ['src'],
          extensions: ['js', 'ts'],
        },
      };

      await compiler['watchFilesInSrcDir'](options as any, onFileAdded);

      const [dir, watchOptions] = vi.mocked(watchDirectoryRecursively).mock
        .calls[0];
      expect(dir).toBe('src');
      expect(watchOptions.extensions).toEqual(['js', 'ts']);
    });

    it('should not call onFileAdded for files matching swc ignore patterns', async () => {
      const onFileAdded = vi.fn();
      const options = {
        cliOptions: {
          filenames: ['src'],
          extensions: ['ts'],
          ignore: ['src/generated/**'],
        },
      };

      await compiler['watchFilesInSrcDir'](options as any, onFileAdded);

      const addHandler = vi.mocked(watchDirectoryRecursively).mock.calls[0][1]
        .onAdd!;

      await addHandler('src/generated/foo.ts');

      expect(onFileAdded).not.toHaveBeenCalled();
    });

    it('should call onFileAdded for non-ignored files', async () => {
      const onFileAdded = vi.fn();
      const options = {
        cliOptions: {
          filenames: ['src'],
          extensions: ['ts'],
          ignore: ['src/generated/**'],
        },
      };

      await compiler['watchFilesInSrcDir'](options as any, onFileAdded);

      const addHandler = vi.mocked(watchDirectoryRecursively).mock.calls[0][1]
        .onAdd!;

      await addHandler('src/modules/foo.ts');

      expect(onFileAdded).toHaveBeenCalledWith('src/modules/foo.ts');
    });

    it('should match ignored absolute file paths relative to the current working directory', () => {
      const cwd = mkdtempSync(join(tmpdir(), 'swc-ignore-'));

      try {
        mkdirSync(join(cwd, 'src/generated'), { recursive: true });
        mkdirSync(join(cwd, 'src/modules'), { recursive: true });
        writeFileSync(join(cwd, 'src/generated/foo.ts'), '');
        writeFileSync(join(cwd, 'src/modules/foo.ts'), '');

        expect(
          compiler['isIgnoredBySwc'](
            join(cwd, 'src/generated/foo.ts'),
            ['src/generated/**'],
            cwd,
          ),
        ).toBe(true);
        expect(
          compiler['isIgnoredBySwc'](
            join(cwd, 'src/modules/foo.ts'),
            ['src/generated/**'],
            cwd,
          ),
        ).toBe(false);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });

    it('should match ignored files under plain directory paths', () => {
      const cwd = mkdtempSync(join(tmpdir(), 'swc-ignore-'));

      try {
        mkdirSync(join(cwd, 'src/generated'), { recursive: true });
        mkdirSync(join(cwd, 'src/generated-other'), { recursive: true });
        writeFileSync(join(cwd, 'src/generated/foo.ts'), '');
        writeFileSync(join(cwd, 'src/generated-other/foo.ts'), '');

        expect(
          compiler['isIgnoredBySwc'](
            join(cwd, 'src/generated/foo.ts'),
            ['src/generated'],
            cwd,
          ),
        ).toBe(true);
        expect(
          compiler['isIgnoredBySwc'](
            join(cwd, 'src/generated-other/foo.ts'),
            ['src/generated'],
            cwd,
          ),
        ).toBe(false);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });

    it('should match ignored exact file paths', () => {
      const cwd = mkdtempSync(join(tmpdir(), 'swc-ignore-'));

      try {
        mkdirSync(join(cwd, 'src/generated'), { recursive: true });
        writeFileSync(join(cwd, 'src/generated/foo.ts'), '');
        writeFileSync(join(cwd, 'src/generated/bar.ts'), '');

        expect(
          compiler['isIgnoredBySwc'](
            join(cwd, 'src/generated/foo.ts'),
            ['src/generated/foo.ts'],
            cwd,
          ),
        ).toBe(true);
        expect(
          compiler['isIgnoredBySwc'](
            join(cwd, 'src/generated/bar.ts'),
            ['src/generated/foo.ts'],
            cwd,
          ),
        ).toBe(false);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });

    it('should match DOS-style relative file paths against posix ignore patterns', () => {
      expect(
        compiler['isIgnoredBySwc']('src\\generated\\foo.ts', [
          'src/generated/**',
        ]),
      ).toBe(true);
      expect(
        compiler['isIgnoredBySwc']('src\\modules\\foo.ts', [
          'src/generated/**',
        ]),
      ).toBe(false);
    });

    it('should match posix file paths against DOS-style ignore patterns', () => {
      expect(
        compiler['isIgnoredBySwc']('src/generated/foo.ts', [
          'src\\generated\\**',
        ]),
      ).toBe(true);
      expect(
        compiler['isIgnoredBySwc']('src/modules/foo.ts', [
          'src\\generated\\**',
        ]),
      ).toBe(false);
    });

    it('should ignore trailing slashes and backslashes in ignore patterns', () => {
      expect(
        compiler['isIgnoredBySwc']('src/generated/foo.ts', ['src/generated/']),
      ).toBe(true);
      expect(
        compiler['isIgnoredBySwc']('src/generated/foo.ts', [
          'src\\generated\\',
        ]),
      ).toBe(true);
      expect(
        compiler['isIgnoredBySwc']('src/generated-other/foo.ts', [
          'src/generated/',
        ]),
      ).toBe(false);
    });

    it('should ignore leading dot-slash prefixes in files and ignore patterns', () => {
      expect(
        compiler['isIgnoredBySwc']('./src/generated/foo.ts', [
          'src/generated/**',
        ]),
      ).toBe(true);
      expect(
        compiler['isIgnoredBySwc']('src/generated/foo.ts', [
          './src/generated/**',
        ]),
      ).toBe(true);
      expect(
        compiler['isIgnoredBySwc']('./src/modules/foo.ts', [
          './src/generated/**',
        ]),
      ).toBe(false);
    });

    it('should treat glob metacharacters in file paths literally', () => {
      const cwd = mkdtempSync(join(tmpdir(), 'swc-ignore-'));

      try {
        mkdirSync(join(cwd, 'src/[generated]'), { recursive: true });
        mkdirSync(join(cwd, 'src/generated'), { recursive: true });
        writeFileSync(join(cwd, 'src/[generated]/foo.ts'), '');
        writeFileSync(join(cwd, 'src/generated/foo.ts'), '');

        expect(
          compiler['isIgnoredBySwc'](
            join(cwd, 'src/[generated]/foo.ts'),
            ['src/generated/**'],
            cwd,
          ),
        ).toBe(false);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });

    it('should skip watching if source directory does not exist', async () => {
      vi.mocked(stat).mockRejectedValue(new Error('ENOENT'));

      const onFileAdded = vi.fn();
      const options = {
        cliOptions: {
          filenames: ['src'],
          extensions: ['ts'],
        },
      };

      await compiler['watchFilesInSrcDir'](options as any, onFileAdded);

      expect(watchDirectoryRecursively).not.toHaveBeenCalled();
    });

    it('should skip watching if filenames is empty', async () => {
      const onFileAdded = vi.fn();
      const options = {
        cliOptions: {
          filenames: [],
          extensions: ['ts'],
        },
      };

      await compiler['watchFilesInSrcDir'](options as any, onFileAdded);

      expect(watchDirectoryRecursively).not.toHaveBeenCalled();
    });
  });

  describe('shouldLogSwcStatus', () => {
    const originalLogLevel = process.env.npm_config_loglevel;

    afterEach(() => {
      process.env.npm_config_loglevel = originalLogLevel;
    });

    it('should return false when extras.silent is true', () => {
      const result = compiler['shouldLogSwcStatus']({
        silent: true,
      } as any);
      expect(result).toBe(false);
    });

    it('should return false when npm log level is silent', () => {
      process.env.npm_config_loglevel = 'silent';

      const result = compiler['shouldLogSwcStatus']({
        silent: false,
      } as any);
      expect(result).toBe(false);
    });

    it('should return true when silent mode is not enabled', () => {
      process.env.npm_config_loglevel = 'warn';

      const result = compiler['shouldLogSwcStatus']({
        silent: false,
      } as any);
      expect(result).toBe(true);
    });
  });

  describe('getSwcRcFileContentIfExists', () => {
    let tmpDir: string;
    let exitSpy: ReturnType<typeof vi.spyOn>;
    let errorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), 'nest-swcrc-'));
      vi.spyOn(process, 'cwd').mockReturnValue(tmpDir);
      exitSpy = vi.spyOn(process, 'exit').mockImplementation(((
        code?: number,
      ) => {
        throw new Error(`process.exit(${code})`);
      }) as never);
      errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
      exitSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it('should return {} when the default .swcrc does not exist', () => {
      const result = compiler['getSwcRcFileContentIfExists']();
      expect(result).toEqual({});
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('should parse a valid .swcrc', () => {
      writeFileSync(
        join(tmpDir, '.swcrc'),
        '{ "module": { "type": "commonjs" } }',
      );
      const result = compiler['getSwcRcFileContentIfExists']();
      expect(result).toEqual({ module: { type: 'commonjs' } });
    });

    it('should parse a .swcrc with `//` line comments (matches SWC)', () => {
      writeFileSync(
        join(tmpDir, '.swcrc'),
        '// Keep in sync with tsconfig\n{ "module": { "type": "es6" } }',
      );
      const result = compiler['getSwcRcFileContentIfExists']();
      expect(result).toEqual({ module: { type: 'es6' } });
    });

    it('should parse a .swcrc with `/* */` block comments (matches SWC)', () => {
      writeFileSync(
        join(tmpDir, '.swcrc'),
        '{ /* block */ "module": { "type": "nodenext" } }',
      );
      const result = compiler['getSwcRcFileContentIfExists']();
      expect(result).toEqual({ module: { type: 'nodenext' } });
    });

    it('should parse a .swcrc with a trailing comma (matches SWC)', () => {
      writeFileSync(
        join(tmpDir, '.swcrc'),
        '{ "module": { "type": "es6", }, }',
      );
      const result = compiler['getSwcRcFileContentIfExists']();
      expect(result).toEqual({ module: { type: 'es6' } });
    });

    it('should parse a .swcrc that starts with a UTF-8 BOM (matches SWC)', () => {
      writeFileSync(join(tmpDir, '.swcrc'), '﻿{ "module": { "type": "es6" } }');
      const result = compiler['getSwcRcFileContentIfExists']();
      expect(result).toEqual({ module: { type: 'es6' } });
    });

    it('should exit loudly when the default .swcrc exists but is invalid', () => {
      writeFileSync(join(tmpDir, '.swcrc'), '{ not valid json');
      expect(() => compiler['getSwcRcFileContentIfExists']()).toThrow(
        /process\.exit/,
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to parse ".swcrc"'),
      );
    });

    it('should exit loudly when the default .swcrc path is a directory', () => {
      mkdirSync(join(tmpDir, '.swcrc'));
      expect(() => compiler['getSwcRcFileContentIfExists']()).toThrow(
        /process\.exit/,
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load ".swcrc"'),
      );
    });

    it('should exit loudly when a user-specified swcrcPath is missing', () => {
      expect(() =>
        compiler['getSwcRcFileContentIfExists']('missing.swcrc'),
      ).toThrow(/process\.exit/);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load "missing.swcrc"'),
      );
    });

    it('should exit loudly when a user-specified swcrcPath is invalid', () => {
      writeFileSync(join(tmpDir, 'custom.swcrc'), '{ broken');
      expect(() =>
        compiler['getSwcRcFileContentIfExists']('custom.swcrc'),
      ).toThrow(/process\.exit/);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to parse "custom.swcrc"'),
      );
    });
  });
});
