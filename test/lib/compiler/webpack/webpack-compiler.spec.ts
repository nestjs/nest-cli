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
import { TypeScriptBinaryLoader } from '../../../../lib/compiler/typescript-loader.js';
import { WebpackCompiler } from '../../../../lib/compiler/webpack-compiler.js';

import { existsSync } from 'fs';
import { webpackDefaultsFactory } from '../../../../lib/compiler/defaults/webpack-defaults.js';
import { getValueOrDefault } from '../../../../lib/compiler/helpers/get-value-or-default.js';
import * as esmProjectUtil from '../../../../lib/utils/is-esm-project.js';
import { resolve } from 'path';

// Hoist webpack mock
const { mockWebpackModule, mockCompiler, tsLoader } = vi.hoisted(() => {
  const mockWatchRunTapAsync = vi.fn();
  const mockWatch = vi.fn();
  const mockRun = vi.fn();
  const mockCompiler = {
    hooks: { watchRun: { tapAsync: mockWatchRunTapAsync } },
    watch: mockWatch,
    run: mockRun,
  };
  const mockWebpack = Object.assign(vi.fn().mockReturnValue(mockCompiler), {
    IgnorePlugin: vi.fn(),
  });
  const tsLoader = { version: '9.6.2' };
  return { mockWebpackModule: mockWebpack, mockCompiler, tsLoader };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, existsSync: vi.fn().mockReturnValue(true) };
});

vi.mock('module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('module')>();
  return {
    ...actual,
    createRequire: (url: string | URL) => {
      const realReq = actual.createRequire(url);
      const mockedReq: any = (id: string) => {
        if (id === 'webpack') return mockWebpackModule;
        if (/ts-loader.package\.json$/.test(id)) return tsLoader;
        return realReq(id);
      };
      mockedReq.resolve = realReq.resolve.bind(realReq);
      mockedReq.resolve.paths = realReq.resolve.paths?.bind(realReq.resolve);
      return mockedReq;
    },
  };
});

vi.mock('../../../../lib/compiler/defaults/webpack-defaults.js', () => ({
  webpackDefaultsFactory: vi.fn().mockReturnValue({
    mode: 'none',
    entry: 'src/main.ts',
  }),
}));

vi.mock('../../../../lib/compiler/helpers/get-value-or-default.js', () => ({
  getValueOrDefault: vi.fn().mockReturnValue(''),
}));

vi.mock('../../../../lib/utils/is-esm-project.js');

describe('Webpack Compiler', () => {
  let compiler: WebpackCompiler;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  const mockCompilerInstance = mockWebpackModule() as any;
  const mockRun = mockCompilerInstance.run;

  beforeEach(() => {
    vi.clearAllMocks();

    mockWebpackModule.mockReturnValue(mockCompiler);
    vi.mocked(esmProjectUtil.isEsmProject).mockReturnValue(false);

    const PluginsLoaderStub = {
      load: () => ({
        beforeHooks: [],
        afterHooks: [],
        afterDeclarationsHooks: [],
      }),
      resolvePluginReferences: () => vi.fn(),
    } as unknown as PluginsLoader;

    compiler = new WebpackCompiler(PluginsLoaderStub);

    vi.mocked(webpackDefaultsFactory).mockReturnValue({
      mode: 'none',
      entry: 'src/main.ts',
    } as any);
    vi.mocked(getValueOrDefault).mockReturnValue('');

    vi.mocked(existsSync).mockReturnValue(true);
    vi.spyOn(compiler as any, 'loadPlugins').mockReturnValue({
      beforeHooks: [],
      afterHooks: [],
      afterDeclarationsHooks: [],
    });
    vi.spyOn(compiler as any, 'getPathToSource').mockReturnValue('src');

    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const makeExtras = (overrides: Record<string, any> = {}) => ({
    options: {},
    assetsManager: {
      closeWatchers: vi.fn().mockResolvedValue(undefined),
    } as any,
    webpackConfigFactoryOrConfig: {},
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

  it('should fail before webpack starts when only TypeScript 7 is installed', () => {
    vi.spyOn(TypeScriptBinaryLoader.prototype, 'load').mockImplementation(
      () => {
        throw new Error('needs the classic API');
      },
    );

    expect(() =>
      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras(),
      ),
    ).toThrow('needs the classic API');
    expect(webpackDefaultsFactory).not.toHaveBeenCalled();
  });

  describe('ESM project rejection', () => {
    it('should throw an error when the project is ESM', () => {
      vi.mocked(esmProjectUtil.isEsmProject).mockReturnValue(true);

      expect(() =>
        compiler.run(
          makeConfiguration(),
          'tsconfig.json',
          undefined,
          makeExtras(),
        ),
      ).toThrow('The webpack compiler does not support ESM projects');
    });

    it('should suggest using rspack in the error message', () => {
      vi.mocked(esmProjectUtil.isEsmProject).mockReturnValue(true);

      expect(() =>
        compiler.run(
          makeConfiguration(),
          'tsconfig.json',
          undefined,
          makeExtras(),
        ),
      ).toThrow(/rspack/);
    });
  });

  describe('deprecation warning', () => {
    it('should emit a deprecation warning for CJS projects', () => {
      vi.mocked(esmProjectUtil.isEsmProject).mockReturnValue(false);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras(),
      );

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('webpack compiler is deprecated'),
      );
    });

    it('should suggest rspack in the deprecation warning', () => {
      vi.mocked(esmProjectUtil.isEsmProject).mockReturnValue(false);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras(),
      );

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('rspack'));
    });
  });

  describe('run (CJS)', () => {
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

    it('should call webpackDefaultsFactory with correct arguments (no isEsm)', () => {
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      const tsOptions = { baseUrl: '/repo/src' };

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras({ tsOptions }),
      );

      expect(vi.mocked(webpackDefaultsFactory)).toHaveBeenCalledWith(
        'src',
        '',
        'main',
        false,
        resolve(process.cwd(), 'tsconfig.json'),
        expect.objectContaining({
          beforeHooks: [],
          afterHooks: [],
          afterDeclarationsHooks: [],
        }),
        tsOptions,
        undefined,
      );
    });

    it('should pass an absolute tsconfig path through unchanged', () => {
      // `join` would turn "/abs/tsconfig.json" into "<cwd>/abs/tsconfig.json";
      // the rspack compiler already resolves it, webpack must match.
      const absoluteTsconfigPath = resolve('/abs', 'tsconfig.build.json');
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      compiler.run(
        makeConfiguration(),
        absoluteTsconfigPath,
        undefined,
        makeExtras(),
      );

      expect(vi.mocked(existsSync)).toHaveBeenCalledWith(absoluteTsconfigPath);
      expect(vi.mocked(webpackDefaultsFactory)).toHaveBeenCalledWith(
        'src',
        '',
        'main',
        false,
        absoluteTsconfigPath,
        expect.anything(),
        undefined,
        undefined,
      );
    });

    it.each([
      { native: true, installed: '9.6.2', wanted: 10 },
      { native: false, installed: '10.0.0', wanted: 9 },
    ])(
      'should ask for ts-loader $wanted instead of $installed',
      ({ native, installed, wanted }) => {
        vi.mocked(esmProjectUtil.isEsmProject).mockReturnValue(false);
        vi.spyOn(
          TypeScriptBinaryLoader.prototype,
          'isNativeApiRequired',
        ).mockReturnValueOnce(native);
        tsLoader.version = installed;

        try {
          expect(() =>
            compiler.run({} as any, 'tsconfig.json', undefined, {
              options: {},
              assetsManager: {} as any,
              webpackConfigFactoryOrConfig: {},
            }),
          ).toThrow(`npm install --save-dev ts-loader@${wanted}`);
        } finally {
          tsLoader.version = '9.6.2';
        }
      },
    );

    it('should call compiler.run for non-watch mode', () => {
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
    });

    it('should resolve non-watch run() only after webpack finishes and closes watchers', async () => {
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      const assetsManager = {
        closeWatchers: vi.fn().mockResolvedValue(undefined),
      };
      let finish!: (err: Error | null, stats: unknown) => void;
      mockRun.mockImplementation((cb) => {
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
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce('main')
        .mockReturnValueOnce('');

      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation(() => undefined as never);
      const assetsManager = {
        closeWatchers: vi.fn().mockResolvedValue(undefined),
      };
      mockRun.mockImplementation((cb) => {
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
      ).rejects.toThrow('Webpack compilation failed.');

      expect(assetsManager.closeWatchers).toHaveBeenCalledTimes(1);
      expect(exitSpy).not.toHaveBeenCalled();
      exitSpy.mockRestore();
      consoleSpy.mockRestore();
    });
  });

  describe('run (watch)', () => {
    it('should invalidate a pending restart when a watch rebuild starts or fails', () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const onBuildInvalidated = vi.fn();

      compiler.run(
        makeConfiguration(),
        'tsconfig.json',
        undefined,
        makeExtras({ watchMode: true, onBuildInvalidated }),
        vi.fn(),
      );
      const watchRun = mockCompiler.hooks.watchRun.tapAsync.mock.calls[0][1];
      watchRun({}, vi.fn());
      expect(onBuildInvalidated).toHaveBeenCalledTimes(1);

      const afterCallback = mockCompiler.watch.mock.calls[0][1];
      afterCallback(null, {
        hasErrors: () => true,
        toString: () => 'errors found',
      });
      expect(onBuildInvalidated).toHaveBeenCalledTimes(2);

      logSpy.mockRestore();
    });
  });

  describe('createAfterCallback', () => {
    const makeStats = (hasErrors: boolean) => ({
      hasErrors: () => hasErrors,
      toString: () => (hasErrors ? 'errors found' : 'compiled successfully'),
    });

    const makeAssetsManager = () => ({
      closeWatchers: vi.fn().mockResolvedValue(undefined),
    });

    it('should call onSuccess and leave watchers open when compilation succeeds', () => {
      const onSuccess = vi.fn();
      const assetsManager = makeAssetsManager();
      const callback = (compiler as any).createAfterCallback(
        onSuccess,
        assetsManager,
        false,
        false,
      );

      callback(null, makeStats(false));

      expect(onSuccess).toHaveBeenCalled();
      expect(assetsManager.closeWatchers).not.toHaveBeenCalled();
    });

    it('should close watchers when there is no onSuccess hook', () => {
      const assetsManager = makeAssetsManager();
      const callback = (compiler as any).createAfterCallback(
        undefined,
        assetsManager,
        false,
        false,
      );

      callback(null, makeStats(false));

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
      // webpack ignores this callback's return value, so the close cannot be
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

      expect(() => callback(null, makeStats(false))).not.toThrow();
      await new Promise((resolve) => setImmediate(resolve));

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('close failed'),
      );
      consoleErrorSpy.mockRestore();
    });

    it('should reject via onComplete and close watchers when err is set and stats is undefined', async () => {
      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation(() => undefined as never);
      const assetsManager = makeAssetsManager();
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
      expect(exitSpy).not.toHaveBeenCalled();

      exitSpy.mockRestore();
      logSpy.mockRestore();
    });

    it('should exit with code 1 on fatal error when err is set and stats is undefined in watch mode', () => {
      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation(() => undefined as never);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const callback = (compiler as any).createAfterCallback(
        undefined,
        makeAssetsManager(),
        true,
        false,
      );

      callback(new Error('fatal watch error'), undefined);

      expect(exitSpy).toHaveBeenCalledWith(1);

      exitSpy.mockRestore();
      logSpy.mockRestore();
    });

    it('should reject via onComplete and close watchers when the build has errors in non-watch mode', async () => {
      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation(() => undefined as never);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const assetsManager = makeAssetsManager();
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

      callback(null, makeStats(true));
      await new Promise((resolve) => setImmediate(resolve));

      expect(assetsManager.closeWatchers).toHaveBeenCalledTimes(1);
      expect(onComplete.reject).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Webpack compilation failed.' }),
      );
      expect(exitSpy).not.toHaveBeenCalled();

      exitSpy.mockRestore();
      logSpy.mockRestore();
    });

    it('should call onBuildInvalidated when a watch rebuild fails', () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const onSuccess = vi.fn();
      const onBuildInvalidated = vi.fn();
      const callback = (compiler as any).createAfterCallback(
        onSuccess,
        makeAssetsManager(),
        true,
        false,
        undefined,
        onBuildInvalidated,
      );

      callback(null, makeStats(true));
      expect(onBuildInvalidated).toHaveBeenCalledTimes(1);
      expect(onSuccess).not.toHaveBeenCalled();

      callback(null, makeStats(false));
      expect(onBuildInvalidated).toHaveBeenCalledTimes(1);
      expect(onSuccess).toHaveBeenCalledTimes(1);

      logSpy.mockRestore();
    });

    it('should keep the process alive on errors in watch mode', () => {
      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation(() => undefined as never);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const callback = (compiler as any).createAfterCallback(
        undefined,
        makeAssetsManager(),
        true,
        false,
      );

      callback(null, makeStats(true));

      expect(exitSpy).not.toHaveBeenCalled();

      exitSpy.mockRestore();
      logSpy.mockRestore();
    });
  });
});
