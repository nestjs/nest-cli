import * as chokidar from 'chokidar';
import { watch as watchFs, type FSWatcher } from 'fs';
import { readdir, stat } from 'fs/promises';
import { join } from 'path';

export interface RecursiveDirectoryWatcherOptions {
  /**
   * File suffixes to report events for, e.g. `['.ts']`. Matched with
   * `String#endsWith`, so both `ts` and `.ts` are accepted.
   */
  extensions: string[];
  /**
   * Called with the path of a file that appeared after the initial scan.
   */
  onAdd?: (file: string) => unknown;
  /**
   * Called with the path of a file that was modified after the initial scan.
   */
  onChange?: (file: string) => unknown;
  /**
   * Called with the path of a file that was removed after the initial scan.
   */
  onUnlink?: (file: string) => unknown;
  /**
   * Equivalent of chokidar's "awaitWriteFinish": an event is only reported
   * once the file size stopped changing for that many milliseconds.
   */
  stabilityThreshold?: number;
  pollInterval?: number;
}

export interface RecursiveDirectoryWatcher {
  close(): Promise<void>;
}

const DEFAULT_STABILITY_THRESHOLD = 50;
const DEFAULT_POLL_INTERVAL = 10;
const RESCAN_DEBOUNCE = 100;
/**
 * A recursive "fs.watch" only starts delivering once its underlying stream is
 * running, which happens some time after "fs.watch" returns - measurably later
 * on a loaded machine. Anything written in that window produces no event at
 * all, so the tree is diffed a few times while the stream warms up; without
 * this a file added moments after the watch started is never compiled.
 */
const CATCH_UP_SCAN_DELAYS = [100, 500, 1_500];
const REARM_INTERVAL = 500;
const DIRECTORY_EXISTENCE_CHECK_INTERVAL = 1_000;
/**
 * Some filesystems store coarse modification times (HFS+ 1s, FAT 2s), so a
 * same-size edit within one tick leaves both mtime and size unchanged. An
 * unchanged snapshot is therefore only trusted once its mtime is older than
 * this; a notification for a more recently modified file is still reported.
 */
const COARSE_MTIME_WINDOW = 2_500;

/**
 * Platforms on which libuv implements `fs.watch(dir, { recursive: true })`
 * natively (FSEvents on macOS, ReadDirectoryChangesW on Windows), so that a
 * whole tree costs a single handle. Everywhere else Node either emulates it in
 * JavaScript (Linux, only since v20.13) or does not support it at all, so
 * chokidar - which is already O(directories) there - stays in charge.
 */
const NATIVE_RECURSIVE_WATCH_PLATFORMS: ReadonlySet<string> = new Set([
  'darwin',
  'win32',
]);

export function supportsNativeRecursiveWatch(
  platform: string = process.platform,
): boolean {
  return NATIVE_RECURSIVE_WATCH_PLATFORMS.has(platform);
}

/**
 * Watches a directory tree for added and changed files.
 *
 * On macOS chokidar (since v4, which dropped the bundled `fsevents` backend)
 * falls back to `fs.watch` per file, and libuv only uses FSEvents for
 * directories - so every watched file permanently costs a file descriptor and
 * a medium-sized project quickly hits `EMFILE`. A single recursive `fs.watch`
 * over the directory costs one handle for the whole tree instead.
 *
 * See https://github.com/nestjs/nest-cli/issues/3512
 */
export async function watchDirectoryRecursively(
  dir: string,
  options: RecursiveDirectoryWatcherOptions,
): Promise<RecursiveDirectoryWatcher> {
  if (supportsNativeRecursiveWatch()) {
    return new NativeRecursiveDirectoryWatcher(dir, options).start();
  }
  return createChokidarWatcher(dir, options);
}

async function createChokidarWatcher(
  dir: string,
  options: RecursiveDirectoryWatcherOptions,
): Promise<RecursiveDirectoryWatcher> {
  const watcher = chokidar.watch(dir, {
    ignored: (file, stats) =>
      (stats?.isFile() &&
        !matchesExtension(file, options.extensions)) as boolean,
    ignoreInitial: true,
    awaitWriteFinish: {
      stabilityThreshold:
        options.stabilityThreshold ?? DEFAULT_STABILITY_THRESHOLD,
      pollInterval: options.pollInterval ?? DEFAULT_POLL_INTERVAL,
    },
  });
  // Chokidar swallows everything it encounters during its initial scan (that
  // is what "ignoreInitial" means), so the watch is only truly active once
  // "ready" has fired. Resolving before that would silently drop every file
  // written in between - the caller has no other signal to wait on.
  await new Promise<void>((resolve) => {
    // Chokidar rethrows an "error" that has no listener; scanning a tree that
    // is being rewritten underneath is not fatal, so it must not take the
    // process down either.
    watcher.on('error', () => resolve());
    watcher.once('ready', () => resolve());
  });
  if (options.onAdd) {
    watcher.on('add', (file) => void options.onAdd!(file));
  }
  if (options.onChange) {
    watcher.on('change', (file) => void options.onChange!(file));
  }
  if (options.onUnlink) {
    watcher.on('unlink', (file) => void options.onUnlink!(file));
  }
  return {
    close: () => watcher.close(),
  };
}

function matchesExtension(file: string, extensions: string[]): boolean {
  return extensions.some((extension) => file.endsWith(extension));
}

interface PendingFile {
  size: number;
  stableSince: number;
  timer: NodeJS.Timeout;
  /** Whether "fs.watch" reported this file, as opposed to a tree scan. */
  notified: boolean;
}

interface FileSnapshot {
  mtimeMs: number;
  size: number;
}

class NativeRecursiveDirectoryWatcher implements RecursiveDirectoryWatcher {
  /** Known files mapped to the state we last reported. */
  private readonly known = new Map<string, FileSnapshot>();
  private readonly pending = new Map<string, PendingFile>();
  private readonly stabilityThreshold: number;
  private readonly pollInterval: number;
  private watcher?: FSWatcher;
  private existenceTimer?: NodeJS.Timeout;
  private rearmTimer?: NodeJS.Timeout;
  private rescanTimer?: NodeJS.Timeout;
  private readonly catchUpTimers = new Set<NodeJS.Timeout>();
  private closed = false;

  constructor(
    private readonly dir: string,
    private readonly options: RecursiveDirectoryWatcherOptions,
  ) {
    this.stabilityThreshold =
      options.stabilityThreshold ?? DEFAULT_STABILITY_THRESHOLD;
    this.pollInterval = options.pollInterval ?? DEFAULT_POLL_INTERVAL;
  }

  public async start(): Promise<this> {
    // Snapshot before arming the watcher so that the files that already exist
    // are not reported, mirroring chokidar's "ignoreInitial".
    await this.scan(false);
    this.arm();
    return this;
  }

  public async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.rearmTimer);
    clearTimeout(this.rescanTimer);
    this.clearCatchUpScans();
    for (const { timer } of this.pending.values()) {
      clearTimeout(timer);
    }
    this.pending.clear();
    this.disposeWatcher();
  }

  private arm(): void {
    if (this.closed) {
      return;
    }
    try {
      this.watcher = watchFs(this.dir, { recursive: true }, (_, filename) =>
        this.handleEvent(filename),
      );
    } catch {
      // The directory does not exist (yet) - "outDir" is only created by the
      // first successful build - or the platform refused the recursive watch.
      this.scheduleRearm();
      return;
    }
    // A watcher whose directory is removed stops emitting instead of failing,
    // so its liveness is checked separately.
    this.watcher.on('error', () => this.rearm());
    this.existenceTimer = setInterval(() => {
      void stat(this.dir)
        .then((stats) => {
          if (!stats.isDirectory()) {
            this.rearm();
          }
        })
        .catch(() => this.rearm());
    }, DIRECTORY_EXISTENCE_CHECK_INTERVAL);
    this.existenceTimer.unref?.();
    this.scheduleCatchUpScans();
  }

  private scheduleCatchUpScans(): void {
    for (const delay of CATCH_UP_SCAN_DELAYS) {
      const timer = setTimeout(() => {
        this.catchUpTimers.delete(timer);
        void this.scan(true);
      }, delay);
      timer.unref?.();
      this.catchUpTimers.add(timer);
    }
  }

  private clearCatchUpScans(): void {
    for (const timer of this.catchUpTimers) {
      clearTimeout(timer);
    }
    this.catchUpTimers.clear();
  }

  private handleEvent(filename: string | Buffer | null): void {
    if (this.closed) {
      return;
    }
    if (!filename) {
      // macOS coalesces some events and reports no filename at all; fall back
      // to diffing the tree.
      this.scheduleRescan();
      return;
    }
    const file = join(this.dir, filename.toString());
    if (!matchesExtension(file, this.options.extensions)) {
      return;
    }
    this.settle(file, true);
  }

  private scheduleRescan(): void {
    if (this.closed || this.rescanTimer) {
      return;
    }
    this.rescanTimer = setTimeout(() => {
      this.rescanTimer = undefined;
      void this.scan(true);
    }, RESCAN_DEBOUNCE);
    this.rescanTimer.unref?.();
  }

  /**
   * Walks the tree and, when `emit` is set, reports the files that were added
   * or modified since the last walk. Reading the tree does not hold any handle.
   */
  private async scan(emit: boolean): Promise<void> {
    let entries;
    try {
      entries = await readdir(this.dir, {
        recursive: true,
        withFileTypes: true,
      });
    } catch {
      // Directory is gone; everything it held counts as removed.
      this.known.clear();
      return;
    }
    if (this.closed) {
      return;
    }

    const seen = new Set<string>();
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const file = join(entry.parentPath ?? (entry as any).path, entry.name);
      if (!matchesExtension(file, this.options.extensions)) {
        continue;
      }
      seen.add(file);

      const snapshot = await stat(file)
        .then(({ mtimeMs, size }) => ({ mtimeMs, size }))
        .catch(() => undefined);
      if (snapshot === undefined) {
        continue;
      }
      if (!emit) {
        this.known.set(file, snapshot);
        continue;
      }
      if (this.hasChanged(file, snapshot)) {
        this.settle(file);
      }
    }

    for (const file of this.known.keys()) {
      if (!seen.has(file)) {
        this.known.delete(file);
        if (emit) {
          void this.options.onUnlink?.(file);
        }
      }
    }
  }

  /**
   * Delays reporting until the file stopped growing, so that a half-written
   * file is never handed over to the compiler.
   */
  private settle(file: string, notified = false): void {
    const pending = this.pending.get(file);
    if (pending) {
      clearTimeout(pending.timer);
    }
    const state: PendingFile = {
      size: -1,
      stableSince: Date.now(),
      timer: undefined as unknown as NodeJS.Timeout,
      notified: notified || pending?.notified === true,
    };
    state.timer = setTimeout(() => void this.poll(file), this.pollInterval);
    this.pending.set(file, state);
  }

  private async poll(file: string): Promise<void> {
    const state = this.pending.get(file);
    if (this.closed || !state) {
      return;
    }
    const stats = await stat(file).catch(() => undefined);
    if (this.closed) {
      return;
    }
    if (!stats) {
      // Removed (or renamed away) before it settled.
      this.pending.delete(file);
      if (this.known.delete(file)) {
        void this.options.onUnlink?.(file);
      }
      return;
    }
    // fs.watch also reports metadata changes (e.g. chmod) and duplicate events.
    // Neither should restart the application when the file state is unchanged.
    if (!this.hasChanged(file, stats, state.notified)) {
      this.pending.delete(file);
      return;
    }
    const now = Date.now();
    if (stats.size !== state.size) {
      state.size = stats.size;
      state.stableSince = now;
    }
    if (now - state.stableSince >= this.stabilityThreshold) {
      this.pending.delete(file);
      this.emit(file, { mtimeMs: stats.mtimeMs, size: stats.size });
      return;
    }
    state.timer = setTimeout(() => void this.poll(file), this.pollInterval);
  }

  /**
   * `notified` marks a file that "fs.watch" reported. Only then is a recently
   * modified file with an unchanged snapshot reported (see
   * `COARSE_MTIME_WINDOW`); tree scans would otherwise re-report every file
   * written shortly before the watch started.
   */
  private hasChanged(
    file: string,
    snapshot: FileSnapshot,
    notified = false,
  ): boolean {
    const previous = this.known.get(file);
    return (
      previous === undefined ||
      previous.mtimeMs !== snapshot.mtimeMs ||
      previous.size !== snapshot.size ||
      (notified && Date.now() - snapshot.mtimeMs < COARSE_MTIME_WINDOW)
    );
  }

  private emit(file: string, snapshot: FileSnapshot): void {
    const isKnown = this.known.has(file);
    this.known.set(file, snapshot);
    if (isKnown) {
      void this.options.onChange?.(file);
    } else {
      void this.options.onAdd?.(file);
    }
  }

  private rearm(): void {
    if (this.closed) {
      return;
    }
    this.disposeWatcher();
    this.known.clear();
    this.scheduleRearm();
  }

  private scheduleRearm(): void {
    if (this.closed || this.rearmTimer) {
      return;
    }
    this.rearmTimer = setTimeout(() => {
      this.rearmTimer = undefined;
      if (this.closed) {
        return;
      }
      void stat(this.dir)
        .then(async (stats) => {
          if (!stats.isDirectory()) {
            this.scheduleRearm();
            return;
          }
          this.arm();
          // The tree may have been (re)populated while unwatched.
          await this.scan(true);
        })
        .catch(() => this.scheduleRearm());
    }, REARM_INTERVAL);
    this.rearmTimer.unref?.();
  }

  private disposeWatcher(): void {
    this.clearCatchUpScans();
    clearInterval(this.existenceTimer);
    this.existenceTimer = undefined;
    this.watcher?.close();
    this.watcher = undefined;
  }
}
