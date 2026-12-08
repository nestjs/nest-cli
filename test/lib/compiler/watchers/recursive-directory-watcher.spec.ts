import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  supportsNativeRecursiveWatch,
  watchDirectoryRecursively,
  type RecursiveDirectoryWatcher,
} from '../../../../lib/compiler/watchers/recursive-directory-watcher.js';

/**
 * These tests wait on real filesystem events, which the OS delivers on its own
 * schedule - and the suite runs 80+ files in parallel, so that schedule can
 * slip. The timeout is generous, and larger than the "waitFor" budget below so
 * that a genuine regression fails with a real assertion rather than a bare
 * timeout; a delivery that never arrives is retried against a fresh watcher
 * instead of breaking the build.
 */
const FS_EVENT_TEST_OPTIONS = { timeout: 20_000, retry: 2 } as const;

const waitFor = async (assertion: () => void, timeout = 10_000) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      assertion();
      return;
    } catch (err) {
      if (Date.now() > deadline) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
};

describe('recursive directory watcher', () => {
  let dir: string;
  let watcher: RecursiveDirectoryWatcher | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nest-cli-watcher-'));
  });

  afterEach(async () => {
    await watcher?.close();
    watcher = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  describe('supportsNativeRecursiveWatch', () => {
    it('should use the native recursive watch where libuv implements it', () => {
      expect(supportsNativeRecursiveWatch('darwin')).toBe(true);
      expect(supportsNativeRecursiveWatch('win32')).toBe(true);
    });

    it('should fall back to chokidar on the other platforms', () => {
      expect(supportsNativeRecursiveWatch('linux')).toBe(false);
      expect(supportsNativeRecursiveWatch('aix')).toBe(false);
    });
  });

  it(
    'should report files added to a nested directory',
    FS_EVENT_TEST_OPTIONS,
    async () => {
      const onAdd = vi.fn();
      watcher = await watchDirectoryRecursively(dir, {
        extensions: ['.ts'],
        onAdd,
      });

      mkdirSync(join(dir, 'modules'));
      writeFileSync(join(dir, 'modules/foo.ts'), 'export const foo = 1;\n');

      await waitFor(() =>
        expect(onAdd).toHaveBeenCalledWith(join(dir, 'modules/foo.ts')),
      );
    },
  );

  it(
    'should not report files that already existed when the watch started',
    FS_EVENT_TEST_OPTIONS,
    async () => {
      writeFileSync(join(dir, 'existing.ts'), 'export const a = 1;\n');

      const onAdd = vi.fn();
      watcher = await watchDirectoryRecursively(dir, {
        extensions: ['.ts'],
        onAdd,
      });

      writeFileSync(join(dir, 'added.ts'), 'export const b = 1;\n');

      await waitFor(() =>
        expect(onAdd).toHaveBeenCalledWith(join(dir, 'added.ts')),
      );
      expect(onAdd).not.toHaveBeenCalledWith(join(dir, 'existing.ts'));
    },
  );

  it(
    'should report a modification of a known file as a change',
    FS_EVENT_TEST_OPTIONS,
    async () => {
      const file = join(dir, 'main.js');
      writeFileSync(file, 'console.log(1);\n');

      const onAdd = vi.fn();
      const onChange = vi.fn();
      watcher = await watchDirectoryRecursively(dir, {
        extensions: ['.js', '.mjs'],
        onAdd,
        onChange,
      });

      writeFileSync(file, 'console.log(2);\n');

      await waitFor(() => expect(onChange).toHaveBeenCalledWith(file));
      expect(onAdd).not.toHaveBeenCalled();
    },
  );

  it(
    'should not report files with a non-matching extension',
    FS_EVENT_TEST_OPTIONS,
    async () => {
      const onAdd = vi.fn();
      watcher = await watchDirectoryRecursively(dir, {
        extensions: ['.ts'],
        onAdd,
      });

      writeFileSync(join(dir, 'data.json'), '{}\n');
      writeFileSync(join(dir, 'app.ts'), 'export const a = 1;\n');

      await waitFor(() =>
        expect(onAdd).toHaveBeenCalledWith(join(dir, 'app.ts')),
      );
      expect(onAdd).not.toHaveBeenCalledWith(join(dir, 'data.json'));
    },
  );

  it('should stop reporting once closed', FS_EVENT_TEST_OPTIONS, async () => {
    const onAdd = vi.fn();
    watcher = await watchDirectoryRecursively(dir, {
      extensions: ['.ts'],
      onAdd,
    });
    await watcher.close();
    watcher = undefined;

    writeFileSync(join(dir, 'app.ts'), 'export const a = 1;\n');
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(onAdd).not.toHaveBeenCalled();
  });

  // The chokidar fallback carries the platforms without a native recursive
  // watch - Linux and therefore most CI - so it is exercised here whatever the
  // host platform is.
  describe('chokidar fallback', () => {
    const nativePlatform = process.platform;

    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'linux' });
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: nativePlatform });
    });

    it(
      'should report a file written as soon as the watch resolves',
      FS_EVENT_TEST_OPTIONS,
      async () => {
        const onAdd = vi.fn();
        // Chokidar suppresses whatever appears during its initial scan, so a
        // watcher that resolves before "ready" drops this file entirely.
        watcher = await watchDirectoryRecursively(dir, {
          extensions: ['.ts'],
          onAdd,
        });

        writeFileSync(join(dir, 'added.ts'), 'export const a = 1;\n');

        await waitFor(() =>
          expect(onAdd).toHaveBeenCalledWith(join(dir, 'added.ts')),
        );
      },
    );

    it(
      'should not report files that already existed',
      FS_EVENT_TEST_OPTIONS,
      async () => {
        writeFileSync(join(dir, 'existing.ts'), 'export const a = 1;\n');

        const onAdd = vi.fn();
        watcher = await watchDirectoryRecursively(dir, {
          extensions: ['.ts'],
          onAdd,
        });

        writeFileSync(join(dir, 'added.ts'), 'export const b = 1;\n');

        await waitFor(() =>
          expect(onAdd).toHaveBeenCalledWith(join(dir, 'added.ts')),
        );
        expect(onAdd).not.toHaveBeenCalledWith(join(dir, 'existing.ts'));
      },
    );

    it(
      'should report a removed file through onUnlink once',
      FS_EVENT_TEST_OPTIONS,
      async () => {
        const file = join(dir, 'gone.ts');
        writeFileSync(file, 'export const a = 1;\n');

        const onUnlink = vi.fn();
        watcher = await watchDirectoryRecursively(dir, {
          extensions: ['.ts'],
          onUnlink,
        });

        unlinkSync(file);

        await waitFor(() => expect(onUnlink).toHaveBeenCalledWith(file));
        expect(onUnlink).toHaveBeenCalledTimes(1);
      },
    );
  });

  it.runIf(supportsNativeRecursiveWatch())(
    'should report a known file that is missing from the next scan through onUnlink once',
    FS_EVENT_TEST_OPTIONS,
    async () => {
      const file = join(dir, 'gone.ts');
      writeFileSync(file, 'export const a = 1;\n');

      const onUnlink = vi.fn();
      watcher = await watchDirectoryRecursively(dir, {
        extensions: ['.ts'],
        onUnlink,
      });

      unlinkSync(file);

      await waitFor(() => expect(onUnlink).toHaveBeenCalledWith(file));
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(onUnlink).toHaveBeenCalledTimes(1);
    },
  );

  it.runIf(supportsNativeRecursiveWatch())(
    'should report a file that vanished while waiting to settle through onUnlink once',
    FS_EVENT_TEST_OPTIONS,
    async () => {
      const file = join(dir, 'busy.ts');
      writeFileSync(file, 'export const a = 1;\n');

      const onUnlink = vi.fn();
      const onChange = vi.fn();
      // The huge stability threshold keeps the file pending, so the 10ms poll
      // (not the 100ms rescan) is the first to notice that it is gone.
      watcher = await watchDirectoryRecursively(dir, {
        extensions: ['.ts'],
        onUnlink,
        onChange,
        stabilityThreshold: 60_000,
      });

      writeFileSync(file, 'export const a = 2;\n');
      await new Promise((resolve) => setTimeout(resolve, 400));
      unlinkSync(file);

      await waitFor(() => expect(onUnlink).toHaveBeenCalledWith(file));
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(onUnlink).toHaveBeenCalledTimes(1);
      expect(onChange).not.toHaveBeenCalled();
    },
  );

  it.runIf(supportsNativeRecursiveWatch())(
    'should re-arm after the watched directory is removed and recreated',
    async () => {
      const onAdd = vi.fn();
      watcher = await watchDirectoryRecursively(dir, {
        extensions: ['.js'],
        onAdd,
      });

      rmSync(dir, { recursive: true, force: true });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'main.js'), 'console.log(1);\n');

      await waitFor(() =>
        expect(onAdd).toHaveBeenCalledWith(join(dir, 'main.js')),
      );
    },
  );
});
