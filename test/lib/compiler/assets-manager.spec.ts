import * as chokidar from 'chokidar';
import { EventEmitter } from 'events';
import { copyFileSync, existsSync, statSync } from 'fs';
import { globSync } from '../../../lib/compiler/helpers/glob.js';
import { join, sep } from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetsManager } from '../../../lib/compiler/assets-manager.js';
import { copyPathResolve } from '../../../lib/compiler/helpers/copy-path-resolve.js';
import { getValueOrDefault } from '../../../lib/compiler/helpers/get-value-or-default.js';

vi.mock('chokidar', () => ({
  watch: vi.fn(),
}));

vi.mock('../../../lib/compiler/helpers/glob.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../lib/compiler/helpers/glob.js')
  >()),
  globSync: vi.fn(),
  globEntriesSync: vi.fn(),
}));

vi.mock('fs', () => ({
  copyFileSync: vi.fn(),
  existsSync: vi.fn(() => true),
  mkdirSync: vi.fn(),
  rmSync: vi.fn(),
  statSync: vi.fn(() => ({ isFile: () => true, isDirectory: () => false })),
}));

vi.mock('../../../lib/compiler/helpers/copy-path-resolve.js', () => ({
  // Inside the project directory: asset destinations are confined to it unless
  // "compilerOptions.allowOutsidePaths" is enabled.
  copyPathResolve: vi.fn().mockReturnValue(`${process.cwd()}/dist/file.txt`),
}));

vi.mock('../../../lib/compiler/helpers/get-value-or-default.js', () => ({
  getValueOrDefault: vi.fn(),
}));

describe('AssetsManager', () => {
  let assetsManager: AssetsManager;

  beforeEach(() => {
    assetsManager = new AssetsManager();
    vi.clearAllMocks();
    // clearAllMocks() wipes call history but not implementations, so restore
    // the default destination for tests that override it.
    vi.mocked(copyPathResolve).mockReturnValue(
      `${process.cwd()}/dist/file.txt`,
    );
  });

  describe('closeWatchers', () => {
    it('should settle when a watcher errors instead of becoming ready', async () => {
      // Without an 'error' listener chokidar rethrows as an uncaught
      // exception, and the watcher never reaches 'ready' — leaving
      // closeWatchers() awaiting a promise that can no longer settle.
      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn().mockResolvedValue(undefined);

      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(globSync).mockReturnValue(['/src/file.hbs']);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '**/*.hbs', watchAssets: true }]) // assets
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src') // sourceRoot
        .mockReturnValueOnce(false); // compilerOptions.watchAssets

      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      expect(() =>
        mockWatcher.emit('error', new Error('EMFILE: too many open files')),
      ).not.toThrow();

      await assetsManager.closeWatchers();

      expect(mockWatcher.close).toHaveBeenCalled();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('EMFILE: too many open files'),
      );
      consoleErrorSpy.mockRestore();
    });

    it('should wait for all watchers to be ready before closing them', async () => {
      // Simulate a watcher that takes time to become ready
      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn();

      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(globSync).mockReturnValue(['/src/file.hbs']);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '**/*.hbs', watchAssets: true }]) // assets
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src') // sourceRoot
        .mockReturnValueOnce(false); // compilerOptions.watchAssets

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      // Call closeWatchers before watcher is ready
      assetsManager.closeWatchers();

      // Watcher should NOT have been closed yet
      expect(mockWatcher.close).not.toHaveBeenCalled();

      // Now emit ready event (simulating chokidar finishing initial scan)
      mockWatcher.emit('ready');

      // Allow promise microtask to resolve
      await new Promise((resolve) => setImmediate(resolve));

      // Now the watcher should be closed
      expect(mockWatcher.close).toHaveBeenCalledTimes(1);
    });

    it('should close watchers immediately if they are already ready', async () => {
      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn();

      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(globSync).mockReturnValue(['/src/file.hbs']);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '**/*.hbs', watchAssets: true }])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src')
        .mockReturnValueOnce(false);

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      // Emit ready before calling closeWatchers
      mockWatcher.emit('ready');
      await new Promise((resolve) => setImmediate(resolve));

      assetsManager.closeWatchers();
      await new Promise((resolve) => setImmediate(resolve));

      expect(mockWatcher.close).toHaveBeenCalledTimes(1);
    });

    it('should wait for multiple watchers to all be ready', async () => {
      const mockWatcher1 = new EventEmitter() as any;
      mockWatcher1.close = vi.fn();
      const mockWatcher2 = new EventEmitter() as any;
      mockWatcher2.close = vi.fn();

      vi.mocked(chokidar.watch)
        .mockReturnValueOnce(mockWatcher1)
        .mockReturnValueOnce(mockWatcher2);
      vi.mocked(globSync).mockReturnValue(['/src/file.hbs']);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([
          { include: '**/*.hbs', watchAssets: true },
          { include: '**/*.html', watchAssets: true },
        ])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src')
        .mockReturnValueOnce(false);

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      assetsManager.closeWatchers();

      // Only first watcher is ready
      mockWatcher1.emit('ready');
      await new Promise((resolve) => setImmediate(resolve));

      // Neither should be closed yet since watcher2 is not ready
      expect(mockWatcher1.close).not.toHaveBeenCalled();
      expect(mockWatcher2.close).not.toHaveBeenCalled();

      // Now second watcher is ready
      mockWatcher2.emit('ready');
      await new Promise((resolve) => setImmediate(resolve));

      // Both should now be closed
      expect(mockWatcher1.close).toHaveBeenCalledTimes(1);
      expect(mockWatcher2.close).toHaveBeenCalledTimes(1);
    });

    it('should handle no watchers gracefully (closeWatchers)', async () => {
      // closeWatchers with no watchers should not throw
      assetsManager.closeWatchers();
      await new Promise((resolve) => setImmediate(resolve));
      // No error thrown = success
    });

    it('should return a promise that resolves only after all watchers are closed', async () => {
      // Regression: callers (build.action.ts, swc-compiler.ts) `await
      // assetsManager.closeWatchers()` and expect the build to wait until
      // chokidar has fully released its file handles. If closeWatchers
      // returns a promise that resolves before `watcher.close()` settles,
      // the build process can race its own exit and leak the watcher.
      let resolveClose!: () => void;
      const closeSettled = new Promise<void>((resolve) => {
        resolveClose = resolve;
      });

      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn().mockReturnValue(closeSettled);

      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(globSync).mockReturnValue(['/src/file.hbs']);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '**/*.hbs', watchAssets: true }])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src')
        .mockReturnValueOnce(false);

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      // Emit ready so the ready-promise gate opens
      mockWatcher.emit('ready');

      let resolved = false;
      const closingPromise = assetsManager.closeWatchers().then(() => {
        resolved = true;
      });

      // Yield once so the awaited Promise.all(readyPromises) runs and
      // closeWatchers proceeds to call watcher.close(). Without the fix,
      // closingPromise would already be resolved here.
      await new Promise((resolve) => setImmediate(resolve));
      expect(mockWatcher.close).toHaveBeenCalledTimes(1);
      expect(resolved).toBe(false);

      // Settle the close promise — only now should closeWatchers resolve.
      resolveClose();
      await closingPromise;
      expect(resolved).toBe(true);
    });

    it('should reject when a watcher close fails so callers can surface the error', async () => {
      const mockWatcher = new EventEmitter() as any;
      const closeError = new Error('close failed');
      mockWatcher.close = vi.fn().mockRejectedValue(closeError);

      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(globSync).mockReturnValue(['/src/file.hbs']);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '**/*.hbs', watchAssets: true }])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src')
        .mockReturnValueOnce(false);

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      mockWatcher.emit('ready');

      await expect(assetsManager.closeWatchers()).rejects.toThrow(
        'close failed',
      );
    });
  });

  describe('onSuccess callback on asset change', () => {
    it('should call onSuccess when a watched asset changes after watcher is ready', async () => {
      vi.useFakeTimers();
      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn();
      const onSuccess = vi.fn();

      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(globSync).mockReturnValue(['/src/file.hbs']);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '**/*.hbs', watchAssets: true }])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src')
        .mockReturnValueOnce(false);

      assetsManager.copyAssets({} as any, undefined, 'dist', false, onSuccess);

      // Simulate initial add (before ready) - should NOT call onSuccess
      mockWatcher.emit('add', '/src/file.hbs');
      await vi.runAllTimersAsync();
      expect(onSuccess).not.toHaveBeenCalled();

      // Emit ready
      mockWatcher.emit('ready');

      // Simulate change after ready - should call onSuccess (after debounce)
      mockWatcher.emit('change', '/src/file.hbs');
      await vi.runAllTimersAsync();
      expect(onSuccess).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });

    it('should call onSuccess when a new asset is added after watcher is ready', async () => {
      vi.useFakeTimers();
      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn();
      const onSuccess = vi.fn();

      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(globSync).mockReturnValue(['/src/file.hbs']);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '**/*.hbs', watchAssets: true }])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src')
        .mockReturnValueOnce(false);

      assetsManager.copyAssets({} as any, undefined, 'dist', false, onSuccess);

      mockWatcher.emit('ready');

      // Simulate add after ready - should call onSuccess (after debounce)
      mockWatcher.emit('add', '/src/new-file.hbs');
      await vi.runAllTimersAsync();
      expect(onSuccess).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });

    it('should call onSuccess when an asset is deleted after watcher is ready', async () => {
      vi.useFakeTimers();
      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn();
      const onSuccess = vi.fn();

      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(globSync).mockReturnValue(['/src/file.hbs']);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '**/*.hbs', watchAssets: true }])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src')
        .mockReturnValueOnce(false);

      assetsManager.copyAssets({} as any, undefined, 'dist', false, onSuccess);

      mockWatcher.emit('add', '/src/file.hbs');
      mockWatcher.emit('ready');

      // Simulate unlink after ready - should call onSuccess (after debounce)
      mockWatcher.emit('unlink', '/src/file.hbs');
      await vi.runAllTimersAsync();
      expect(onSuccess).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });

    it('should debounce rapid onSuccess calls into a single invocation', async () => {
      vi.useFakeTimers();
      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn();
      const onSuccess = vi.fn();

      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(globSync).mockReturnValue(['/src/file.hbs']);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '**/*.hbs', watchAssets: true }])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src')
        .mockReturnValueOnce(false);

      assetsManager.copyAssets({} as any, undefined, 'dist', false, onSuccess);

      mockWatcher.emit('ready');

      // Burst of changes — should collapse into a single onSuccess call
      mockWatcher.emit('change', '/src/a.hbs');
      mockWatcher.emit('change', '/src/b.hbs');
      mockWatcher.emit('add', '/src/c.hbs');
      mockWatcher.emit('unlink', '/src/a.hbs');
      await vi.runAllTimersAsync();

      expect(onSuccess).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });

    it('should not call onSuccess if no callback is provided', async () => {
      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn();

      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(globSync).mockReturnValue(['/src/file.hbs']);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '**/*.hbs', watchAssets: true }])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src')
        .mockReturnValueOnce(false);

      // No onSuccess provided
      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      mockWatcher.emit('ready');

      // Should not throw when change occurs without onSuccess
      expect(() => mockWatcher.emit('change', '/src/file.hbs')).not.toThrow();
    });

    it('should copy but not call onSuccess when restartOnChange is false', async () => {
      vi.useFakeTimers();
      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn();
      const onSuccess = vi.fn();

      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(globSync).mockReturnValue(['/src/file.md']);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([
          { include: '**/*.md', watchAssets: true, restartOnChange: false },
        ])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src')
        .mockReturnValueOnce(false);

      assetsManager.copyAssets({} as any, undefined, 'dist', false, onSuccess);

      mockWatcher.emit('ready');
      mockWatcher.emit('change', '/src/file.md');
      mockWatcher.emit('add', '/src/new.md');
      mockWatcher.emit('unlink', '/src/file.md');
      await vi.runAllTimersAsync();

      expect(copyFileSync).toHaveBeenCalled();
      expect(onSuccess).not.toHaveBeenCalled();
      vi.useRealTimers();
    });

    it('should apply restartOnChange per asset entry', async () => {
      vi.useFakeTimers();
      const protoWatcher = new EventEmitter() as any;
      protoWatcher.close = vi.fn();
      const docsWatcher = new EventEmitter() as any;
      docsWatcher.close = vi.fn();
      const onSuccess = vi.fn();

      vi.mocked(chokidar.watch)
        .mockReturnValueOnce(protoWatcher)
        .mockReturnValueOnce(docsWatcher);
      vi.mocked(globSync)
        .mockReturnValueOnce(['/src/app.proto'])
        .mockReturnValueOnce(['/src/readme.md']);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([
          { include: '**/*.proto', watchAssets: true },
          { include: '**/*.md', watchAssets: true, restartOnChange: false },
        ])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src')
        .mockReturnValueOnce(false);

      assetsManager.copyAssets({} as any, undefined, 'dist', false, onSuccess);

      protoWatcher.emit('ready');
      docsWatcher.emit('ready');

      docsWatcher.emit('change', '/src/readme.md');
      await vi.runAllTimersAsync();
      expect(onSuccess).not.toHaveBeenCalled();

      protoWatcher.emit('change', '/src/app.proto');
      await vi.runAllTimersAsync();
      expect(onSuccess).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });

    it('should not stall when the base directory of an asset glob does not exist', async () => {
      // Chokidar never emits 'ready' for a path it cannot watch, which would
      // make closeWatchers() hang forever.
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      vi.mocked(existsSync).mockReturnValueOnce(false);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([
          { include: 'does-not-exist/**/*', watchAssets: true },
        ])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src')
        .mockReturnValueOnce(false);

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      // No watcher should have been created for the missing directory
      expect(chokidar.watch).not.toHaveBeenCalled();

      // A warning should have been logged
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('does-not-exist/**/*'),
      );

      // closeWatchers should resolve immediately since no watchers exist
      await assetsManager.closeWatchers();

      warnSpy.mockRestore();
    });

    it('should ensure all add events fire before watcher is closed', async () => {
      const addedFiles: string[] = [];
      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn();

      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(globSync).mockReturnValue([
        '/src/a.hbs',
        '/src/b.hbs',
        '/src/c.hbs',
      ]);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '**/*.hbs', watchAssets: true }])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src')
        .mockReturnValueOnce(false);

      // Track calls to copyFileSync to verify files are copied
      vi.mocked(copyFileSync).mockImplementation(() => {
        addedFiles.push('copied');
      });

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      // Request close before any add events
      assetsManager.closeWatchers();

      // Simulate chokidar emitting add events for each file
      mockWatcher.emit('add', '/src/a.hbs');
      mockWatcher.emit('add', '/src/b.hbs');
      mockWatcher.emit('add', '/src/c.hbs');

      // Watcher should still be open
      expect(mockWatcher.close).not.toHaveBeenCalled();

      // All files should have been copied
      expect(addedFiles).toHaveLength(3);

      // Now emit ready (chokidar does this after initial scan)
      mockWatcher.emit('ready');
      await new Promise((resolve) => setImmediate(resolve));

      // Now close should have been called
      expect(mockWatcher.close).toHaveBeenCalledTimes(1);
    });
  });

  describe('watch target', () => {
    const srcDir = join(process.cwd(), 'src').replace(/\\/g, '/');
    const file = { isFile: () => true } as any;
    const directory = { isFile: () => false } as any;

    const watchAssets = (asset: unknown) => {
      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn();
      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([asset])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src')
        .mockReturnValueOnce(false);

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      const [path, options] = vi.mocked(chokidar.watch).mock.calls[0];
      const ignored = (options as any).ignored as (
        path: string,
        stats?: unknown,
      ) => boolean;
      return { path, ignored };
    };

    it('should watch the base directory of the glob, not the files matched at startup', () => {
      // chokidar (v4+) does not accept globs: a list of the files matched at
      // startup would miss every file created while the watcher runs.
      const { path } = watchAssets({ include: '**/*.hbs', watchAssets: true });

      expect(path).toBe(srcDir);
      expect(globSync).not.toHaveBeenCalled();
    });

    it('should watch an asset entry that matches no file at startup', () => {
      vi.mocked(globSync).mockReturnValue([]);

      const { path } = watchAssets({
        include: 'templates/*.hbs',
        watchAssets: true,
      });

      expect(path).toBe(`${srcDir}/templates`);
    });

    it('should ignore the files that the glob does not select', () => {
      const { ignored } = watchAssets({
        include: '**/*.hbs',
        exclude: 'drafts/**',
        watchAssets: true,
      });

      expect(ignored(`${srcDir}/mail/new.hbs`, file)).toBe(false);
      expect(ignored(`${srcDir}/main.ts`, file)).toBe(true);
      expect(ignored(`${srcDir}/drafts/wip.hbs`, file)).toBe(true);
    });

    it('should never ignore a directory, or chokidar would not descend into it', () => {
      const { ignored } = watchAssets({
        include: '**/*.hbs',
        exclude: 'drafts/**',
        watchAssets: true,
      });

      expect(ignored(`${srcDir}/mail`, directory)).toBe(false);
      expect(ignored(`${srcDir}/drafts`, directory)).toBe(false);
      // chokidar first calls `ignored` without stats
      expect(ignored(`${srcDir}/main.ts`)).toBe(false);
    });

    it('should select every file inside a directory named by the asset entry', () => {
      const { path, ignored } = watchAssets({
        include: 'public',
        watchAssets: true,
      });

      expect(path).toBe(`${srcDir}/public`);
      expect(ignored(`${srcDir}/public/b.txt`, file)).toBe(false);
      expect(ignored(`${srcDir}/public/sub/c.txt`, file)).toBe(false);
    });

    it('should select dotfiles', () => {
      const { ignored } = watchAssets({
        include: 'assets/**/*',
        watchAssets: true,
      });

      expect(ignored(`${srcDir}/assets/.keep`, file)).toBe(false);
      expect(ignored(`${srcDir}/assets/img/.keep`, file)).toBe(false);
    });

    it('should copy the assets found by the initial scan in a build with "watchAssets" configured', async () => {
      // `nest build` without --watch but with "compilerOptions.watchAssets"
      // copies through the watcher, then closes it once the scan is over.
      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn().mockResolvedValue(undefined);
      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce(['**/*.hbs'])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src')
        .mockReturnValueOnce(true); // compilerOptions.watchAssets

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      expect(chokidar.watch).toHaveBeenCalledWith(srcDir, expect.anything());

      const closed = assetsManager.closeWatchers();
      mockWatcher.emit('add', `${srcDir}/a.hbs`);
      mockWatcher.emit('add', `${srcDir}/mail/b.hbs`);
      mockWatcher.emit('ready');
      await closed;

      expect(copyFileSync).toHaveBeenCalledTimes(2);
      expect(mockWatcher.close).toHaveBeenCalledTimes(1);
    });
  });

  describe('includeLibraryAssets', () => {
    it('should copy library assets when includeLibraryAssets references a library', () => {
      const configuration = {
        projects: {
          'my-lib': {
            type: 'library',
            root: 'libs/my-lib',
            sourceRoot: 'libs/my-lib/src',
            compilerOptions: {
              assets: ['**/*.graphql'],
            },
          },
        },
      } as any;

      (getValueOrDefault as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce([]) // app assets (empty)
        .mockReturnValueOnce(['my-lib']) // includeLibraryAssets
        .mockReturnValueOnce('apps/my-app/src') // sourceRoot
        .mockReturnValueOnce(false); // compilerOptions.watchAssets

      (globSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue([]);
      const statMock = statSync as ReturnType<typeof vi.fn>;
      statMock.mockReturnValue({
        isFile: () => true,
        isDirectory: () => false,
      });

      assetsManager.copyAssets(configuration, 'my-app', 'dist', false);

      // The method should not throw and should process the library assets
      // Since globSync returns empty, no files are copied, but the flow completes
      // (assets, includeLibraryAssets, sourceRoot, watchAssets, allowOutsidePaths)
      expect(getValueOrDefault).toHaveBeenCalledTimes(5);
    });

    it('should copy library assets alongside app assets', () => {
      const configuration = {
        projects: {
          'shared-lib': {
            type: 'library',
            root: 'libs/shared-lib',
            sourceRoot: 'libs/shared-lib/src',
            compilerOptions: {
              assets: ['**/*.proto'],
            },
          },
        },
      } as any;

      (getValueOrDefault as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce(['**/*.hbs']) // app assets
        .mockReturnValueOnce(['shared-lib']) // includeLibraryAssets
        .mockReturnValueOnce('apps/my-app/src') // sourceRoot
        .mockReturnValueOnce(false); // compilerOptions.watchAssets

      const matchedFiles = ['/cwd/libs/shared-lib/src/schema.proto'];
      (globSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue(
        matchedFiles,
      );
      const statMock = statSync as ReturnType<typeof vi.fn>;
      statMock.mockReturnValue({
        isFile: () => true,
        isDirectory: () => false,
      });

      assetsManager.copyAssets(configuration, 'my-app', 'dist', false);

      // copyFileSync should be called for both app and library assets
      expect(copyFileSync).toHaveBeenCalled();
    });

    it('should skip non-existent library names gracefully', () => {
      const configuration = {
        projects: {
          'existing-lib': {
            type: 'library',
            root: 'libs/existing-lib',
            sourceRoot: 'libs/existing-lib/src',
            compilerOptions: {
              assets: ['**/*.json'],
            },
          },
        },
      } as any;

      (getValueOrDefault as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce([]) // app assets (empty)
        .mockReturnValueOnce(['non-existent-lib']); // includeLibraryAssets - does not exist

      // With no assets from either app or valid library, copyAssets returns early
      // (collectLibraryAssets returns [] because lib not found)
      expect(() =>
        assetsManager.copyAssets(configuration, 'my-app', 'dist', false),
      ).not.toThrow();
    });

    it('should skip library with no assets configured', () => {
      const configuration = {
        projects: {
          'no-assets-lib': {
            type: 'library',
            root: 'libs/no-assets-lib',
            sourceRoot: 'libs/no-assets-lib/src',
            compilerOptions: {},
          },
        },
      } as any;

      (getValueOrDefault as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce([]) // app assets (empty)
        .mockReturnValueOnce(['no-assets-lib']); // includeLibraryAssets

      // Library has no assets configured, so collectLibraryAssets returns []
      // Both assets and libraryAssets are empty, so copyAssets returns early
      expect(() =>
        assetsManager.copyAssets(configuration, 'my-app', 'dist', false),
      ).not.toThrow();
    });

    it('should not include library assets when includeLibraryAssets is not set', () => {
      (getValueOrDefault as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce([]) // app assets (empty)
        .mockReturnValueOnce([]); // includeLibraryAssets (empty)

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      // Should return early without calling sourceRoot or watchAssets
      expect(getValueOrDefault).toHaveBeenCalledTimes(2);
      expect(copyFileSync).not.toHaveBeenCalled();
    });

    it('should use library sourceRoot to resolve asset paths', () => {
      const configuration = {
        projects: {
          'my-lib': {
            type: 'library',
            root: 'libs/my-lib',
            sourceRoot: 'libs/my-lib/src',
            compilerOptions: {
              assets: [
                { include: '**/*.graphql', exclude: '**/*.test.graphql' },
              ],
            },
          },
        },
      } as any;

      (getValueOrDefault as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce([]) // app assets (empty)
        .mockReturnValueOnce(['my-lib']) // includeLibraryAssets
        .mockReturnValueOnce('apps/my-app/src') // sourceRoot
        .mockReturnValueOnce(false); // compilerOptions.watchAssets

      const cwd = process.cwd();
      const expectedGlob = (cwd + '/libs/my-lib/src/**/*.graphql').replace(
        /\\/g,
        '/',
      );
      const expectedExclude = (
        cwd + '/libs/my-lib/src/**/*.test.graphql'
      ).replace(/\\/g, '/');

      (globSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue([]);

      assetsManager.copyAssets(configuration, 'my-app', 'dist', false);

      // Verify glob was called with library-resolved paths
      expect(globSync).toHaveBeenCalledWith(expectedGlob, {
        ignore: expectedExclude,
        dot: true,
      });
    });
  });

  describe('rootDir-aware path stripping (#3387)', () => {
    it('strips against the supplied tsconfig rootDir instead of sourceRoot', () => {
      (getValueOrDefault as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce([{ include: '**/*.txt' }]) // assets
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('app') // sourceRoot (legacy / wrong for this build)
        .mockReturnValueOnce(false); // compilerOptions.watchAssets

      (globSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue([
        '/abs/asset.txt',
      ]);

      const rootDir = join(process.cwd(), 'src');
      assetsManager.copyAssets(
        {} as any,
        undefined,
        'dist',
        false,
        undefined,
        rootDir,
      );

      // copyPathResolve must receive the rootDir-derived depth, not sourceRoot.
      expect(copyPathResolve).toHaveBeenCalledWith(
        '/abs/asset.txt',
        'dist',
        rootDir.split(sep).length,
      );
    });

    it('falls back to sourceRoot when rootDir is undefined', () => {
      (getValueOrDefault as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce([{ include: '**/*.txt' }]) // assets
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('app') // sourceRoot
        .mockReturnValueOnce(false); // compilerOptions.watchAssets

      (globSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue([
        '/abs/asset.txt',
      ]);

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      const expectedSourceRoot = join(process.cwd(), 'app');
      expect(copyPathResolve).toHaveBeenCalledWith(
        '/abs/asset.txt',
        'dist',
        expectedSourceRoot.split(sep).length,
      );
    });

    it('still uses each library asset _sourceRoot even when rootDir is set', () => {
      const configuration = {
        projects: {
          'my-lib': {
            type: 'library',
            root: 'libs/my-lib',
            sourceRoot: 'libs/my-lib/src',
            compilerOptions: {
              assets: [{ include: '**/*.graphql' }],
            },
          },
        },
      } as any;

      (getValueOrDefault as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce([]) // app assets (empty)
        .mockReturnValueOnce(['my-lib']) // includeLibraryAssets
        .mockReturnValueOnce('apps/my-app/src') // sourceRoot (unused for the lib path)
        .mockReturnValueOnce(false); // compilerOptions.watchAssets

      (globSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue([
        '/abs/lib/file.graphql',
      ]);

      const rootDir = join(process.cwd(), 'apps/my-app/src');
      assetsManager.copyAssets(
        configuration,
        'my-app',
        'dist',
        false,
        undefined,
        rootDir,
      );

      const expectedLibSourceRoot = join(process.cwd(), 'libs/my-lib/src');
      // Library entry must keep its own _sourceRoot, not be replaced by rootDir.
      expect(copyPathResolve).toHaveBeenCalledWith(
        '/abs/lib/file.graphql',
        'dist',
        expectedLibSourceRoot.split(sep).length,
      );
    });
  });

  describe('outDir collapse guard', () => {
    it('throws instead of overwriting outDir when stripping consumes the whole path', async () => {
      // Exercise the real path arithmetic rather than a fabricated collapse:
      // "../package.json" sits one level above "sourceRoot", so stripping
      // sourceRoot's segment count consumes the filename too and
      // copyPathResolve resolves to "dist" itself.
      const { copyPathResolve: actualCopyPathResolve } = await vi.importActual<
        typeof import('../../../lib/compiler/helpers/copy-path-resolve.js')
      >('../../../lib/compiler/helpers/copy-path-resolve.js');
      vi.mocked(copyPathResolve).mockImplementation(actualCopyPathResolve);

      vi.mocked(globSync).mockReturnValue([
        join(process.cwd(), 'package.json'),
      ]);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '../package.json' }]) // assets
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src') // sourceRoot
        .mockReturnValueOnce(false) // compilerOptions.watchAssets
        .mockReturnValueOnce(undefined); // compilerOptions.allowOutsidePaths

      expect(() =>
        assetsManager.copyAssets({} as any, undefined, 'dist', false),
      ).toThrow(/would overwrite the "dist" directory itself/);

      expect(copyFileSync).not.toHaveBeenCalled();
    });

    it('still copies assets that survive stripping', () => {
      vi.mocked(globSync).mockReturnValue([
        join(process.cwd(), 'src', 'file.txt'),
      ]);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '*.txt' }]) // assets
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src') // sourceRoot
        .mockReturnValueOnce(false) // compilerOptions.watchAssets
        .mockReturnValueOnce(undefined); // compilerOptions.allowOutsidePaths

      expect(() =>
        assetsManager.copyAssets({} as any, undefined, 'dist', false),
      ).not.toThrow();

      expect(copyFileSync).toHaveBeenCalled();
    });
  });

  describe('path confinement', () => {
    it('should reject an asset outDir outside the project before watching', () => {
      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn();
      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(globSync).mockReturnValue(['/src/file.hbs']);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '**/*.hbs', outDir: '../../etc' }]) // assets
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src') // sourceRoot
        .mockReturnValueOnce(true) // compilerOptions.watchAssets
        .mockReturnValueOnce(undefined); // compilerOptions.allowOutsidePaths

      expect(() =>
        assetsManager.copyAssets({} as any, undefined, 'dist', true),
      ).toThrow(/outside of or equal to the project directory/);

      // The configured destination is checked up front, so no watcher is
      // registered and no file is copied
      expect(chokidar.watch).not.toHaveBeenCalled();
      expect(copyFileSync).not.toHaveBeenCalled();
    });

    it('should allow an asset outDir outside the project when opted in', () => {
      vi.mocked(globSync).mockReturnValue(['/src/file.hbs']);
      vi.mocked(statSync).mockReturnValue({
        isFile: () => true,
        isDirectory: () => false,
      } as any);
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '**/*.hbs', outDir: '../outside' }]) // assets
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src') // sourceRoot
        .mockReturnValueOnce(false) // compilerOptions.watchAssets
        .mockReturnValueOnce(true); // compilerOptions.allowOutsidePaths

      expect(() =>
        assetsManager.copyAssets({} as any, undefined, 'dist', false),
      ).not.toThrow();
      expect(copyFileSync).toHaveBeenCalled();
    });

    it('should not tear down the watch session when a watched write is refused', () => {
      // chokidar emits synchronously, so a throw from the asset handler would
      // surface as an uncaught exception and kill `nest start --watch`
      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn();
      vi.mocked(chokidar.watch).mockReturnValue(mockWatcher);
      vi.mocked(globSync).mockReturnValue(['/src/file.hbs']);
      vi.mocked(copyPathResolve).mockReturnValue('/outside/file.txt');
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include: '**/*.hbs', watchAssets: true }]) // assets
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src') // sourceRoot
        .mockReturnValueOnce(true) // compilerOptions.watchAssets
        .mockReturnValueOnce(undefined); // compilerOptions.allowOutsidePaths

      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      assetsManager.copyAssets({} as any, undefined, 'dist', true);

      expect(() => mockWatcher.emit('add', '/src/file.hbs')).not.toThrow();
      expect(copyFileSync).not.toHaveBeenCalled();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('outside of or equal to the project directory'),
      );

      consoleErrorSpy.mockRestore();
      vi.mocked(copyPathResolve).mockReturnValue(
        `${process.cwd()}/dist/file.txt`,
      );
    });
  });
  describe('directory asset without a wildcard (#3522)', () => {
    // A bare directory entry (e.g. "assets": ["config"]) takes the
    // expansion branch: the outer glob resolves the directory itself, then a
    // second glob walks it. Both must honour `dot`, otherwise a plain
    // `nest build` silently drops dotfiles that `--watchAssets` copies.
    const sourceRoot = join(process.cwd(), 'src').replace(/\\/g, '/');
    const configDir = `${sourceRoot}/config`;
    const dotfile = `${configDir}/envs/.development`;
    const plainFile = `${configDir}/envs/prod.env`;

    const arrangeDirectoryAsset = (exclude?: string) => {
      vi.mocked(statSync).mockImplementation(
        ((path: string) =>
          ({
            isFile: () => path !== configDir,
            isDirectory: () => path === configDir,
          }) as any) as any,
      );

      vi.mocked(globSync)
        .mockReturnValueOnce([configDir]) // the asset entry resolves to a directory
        .mockReturnValueOnce([dotfile, plainFile]); // its expansion

      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([
          exclude ? { include: 'config', exclude } : 'config',
        ] as any) // assets
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src') // sourceRoot
        .mockReturnValueOnce(false) // compilerOptions.watchAssets
        .mockReturnValueOnce(undefined); // compilerOptions.allowOutsidePaths
    };

    it('should expand the directory with dot enabled', () => {
      arrangeDirectoryAsset();

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      expect(globSync).toHaveBeenNthCalledWith(2, `${configDir}/**/*`, {
        ignore: undefined,
        dot: true,
      });
    });

    it('should copy a dotfile nested in the directory, like watch mode does', () => {
      arrangeDirectoryAsset();

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      expect(copyFileSync).toHaveBeenCalledWith(dotfile, expect.any(String));
      expect(copyFileSync).toHaveBeenCalledWith(plainFile, expect.any(String));
    });

    it('should still forward the exclude pattern when expanding', () => {
      const exclude = 'config/**/*.env';
      arrangeDirectoryAsset(exclude);

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      expect(globSync).toHaveBeenNthCalledWith(2, `${configDir}/**/*`, {
        ignore: `${sourceRoot}/config/**/*.env`,
        dot: true,
      });
    });
  });

  describe('watch mode trailing wildcard globs', () => {
    const sourceRootPosix = join(process.cwd(), 'src').replace(/\\/g, '/');

    const setupWatchPattern = (include: string) => {
      const mockWatcher = new EventEmitter() as any;
      mockWatcher.close = vi.fn().mockResolvedValue(undefined);
      let ignoredFn: ((path: string, stats?: any) => boolean) | undefined;

      vi.mocked(chokidar.watch).mockImplementation((_base, opts: any) => {
        ignoredFn = opts?.ignored;
        return mockWatcher;
      });
      vi.mocked(getValueOrDefault)
        .mockReturnValueOnce([{ include, watchAssets: true }])
        .mockReturnValueOnce([]) // includeLibraryAssets
        .mockReturnValueOnce('src') // sourceRoot
        .mockReturnValueOnce(false) // compilerOptions.watchAssets
        .mockReturnValueOnce(undefined); // compilerOptions.allowOutsidePaths

      assetsManager.copyAssets({} as any, undefined, 'dist', false);

      const emitWatchedFile = (filePath: string) => {
        const stats = { isFile: () => true } as any;
        if (!ignoredFn?.(filePath, stats)) {
          mockWatcher.emit('add', filePath);
        }
      };

      return { ignoredFn: ignoredFn!, emitWatchedFile };
    };

    it('matches only direct children for "assets/*" and ignores nested files', () => {
      const { ignoredFn, emitWatchedFile } = setupWatchPattern('assets/*');
      const directFile = `${sourceRootPosix}/assets/a.txt`;
      const nestedFile = `${sourceRootPosix}/assets/sub/b.txt`;

      expect(ignoredFn(directFile, { isFile: () => true })).toBe(false);
      expect(ignoredFn(nestedFile, { isFile: () => true })).toBe(true);

      emitWatchedFile(directFile);
      emitWatchedFile(nestedFile);
      expect(copyFileSync).toHaveBeenCalledTimes(1);
      expect(copyFileSync).toHaveBeenCalledWith(directFile, expect.any(String));
    });

    it('matches only top-level files for "*" and does not copy nested .ts files', () => {
      const { ignoredFn, emitWatchedFile } = setupWatchPattern('*');
      const topLevelFile = `${sourceRootPosix}/readme.txt`;
      const nestedTsFile = `${sourceRootPosix}/users/users.service.ts`;

      expect(ignoredFn(topLevelFile, { isFile: () => true })).toBe(false);
      expect(ignoredFn(nestedTsFile, { isFile: () => true })).toBe(true);

      emitWatchedFile(topLevelFile);
      emitWatchedFile(nestedTsFile);
      expect(copyFileSync).toHaveBeenCalledTimes(1);
      expect(copyFileSync).toHaveBeenCalledWith(
        topLevelFile,
        expect.any(String),
      );
    });

    it('still watches nested files for a bare directory entry "assets"', () => {
      const { ignoredFn, emitWatchedFile } = setupWatchPattern('assets');
      const nestedFile = `${sourceRootPosix}/assets/sub/b.txt`;

      expect(ignoredFn(nestedFile, { isFile: () => true })).toBe(false);
      emitWatchedFile(nestedFile);
      expect(copyFileSync).toHaveBeenCalledWith(nestedFile, expect.any(String));
    });

    it('still watches nested files for "assets/**"', () => {
      const { ignoredFn, emitWatchedFile } = setupWatchPattern('assets/**');
      const nestedFile = `${sourceRootPosix}/assets/sub/b.txt`;

      expect(ignoredFn(nestedFile, { isFile: () => true })).toBe(false);
      emitWatchedFile(nestedFile);
      expect(copyFileSync).toHaveBeenCalledWith(nestedFile, expect.any(String));
    });
  });
});
