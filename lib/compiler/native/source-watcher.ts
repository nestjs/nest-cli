import * as chokidar from 'chokidar';
import {
  existsSync,
  readdirSync,
  statSync,
  type Stats,
  unwatchFile,
  watchFile,
} from 'fs';
import { dirname, basename, join, resolve } from 'path';
import { ERROR_PREFIX } from '../../ui/index.js';

export type FileChangeKind = 'changed' | 'created' | 'deleted';

export interface SourceWatcher {
  /** Watches files outside of `root` as well. */
  add(files: string[]): unknown;
  close(): unknown;
}

export interface SourceWatcherOptions {
  root: string;
  /** When the compiler started reading files, see `CATCH_UP_SCAN_DELAYS`. */
  startedAt: number;
  isIgnored: (path: string) => boolean;
  onChange: (kind: FileChangeKind, path: string) => void;
  /** A file was saved, renamed or added without an event. */
  onMissedChange: (path: string) => void;
  /** A package manager added, updated or removed packages. */
  onInstall: () => void;
}

/**
 * What npm, pnpm and Yarn write to `node_modules` at the end of an install.
 * Watching the packages themselves would be far too much.
 */
const INSTALL_RECORDS = [
  '.package-lock.json',
  '.modules.yaml',
  '.yarn-state.yml',
  '.yarn-integrity',
];
const INSTALL_POLLING_INTERVAL = 1_000;

/**
 * The first build is synchronous, so the watcher starts after it, and even
 * then the operating system delivers events only some time later. A file
 * saved in between raises no event at all, so the tree is searched a few
 * times for files newer than the start of the build. Same approach as in
 * `RecursiveDirectoryWatcher`.
 */
const CATCH_UP_SCAN_DELAYS = [0, 100, 500, 1_500];

/** Watches the files below a directory for as long as the session lives. */
export function watchSources(options: SourceWatcherOptions): SourceWatcher {
  const { startedAt, isIgnored, onChange, onMissedChange, onInstall } = options;
  const root = resolve(options.root);
  // Rounded down, as some file systems store times in whole seconds.
  const since = Math.floor(startedAt / 1000) * 1000;
  /** Files already reported, with the time of the change. */
  const reported = new Map<string, number>();
  const timers: NodeJS.Timeout[] = [];
  const outsideFiles = new Set<string>();

  const watcher = chokidar.watch(root, {
    ignoreInitial: true,
    alwaysStat: true,
    ignored: isIgnored,
  });
  const report = (kind: FileChangeKind, path: string, stats?: Stats) => {
    if (stats) {
      reported.set(path, changeTime(stats));
    }
    onChange(kind, path);
  };
  const catchUp = () => {
    const watched = watcher.getWatched();
    const files = [...listFiles(root, isIgnored), ...statFiles(outsideFiles)];
    for (const [path, stats] of files) {
      const time = changeTime(stats);
      if (time < since || reported.get(path) === time) {
        continue;
      }
      reported.set(path, time);
      if (!watched[dirname(path)]?.includes(basename(path))) {
        watcher.add(path);
      }
      onMissedChange(path);
    }
  };

  watcher
    .on('add', (path, stats) => report('created', path, stats))
    .on('change', (path, stats) => report('changed', path, stats))
    .on('unlink', (path) => onChange('deleted', path))
    .on('error', (error) =>
      console.error(`${ERROR_PREFIX} File watcher error: ${error}`),
    )
    .once('ready', () => {
      for (const delay of CATCH_UP_SCAN_DELAYS) {
        timers.push(setTimeout(catchUp, delay));
      }
    });

  // Polled, as the whole of `node_modules` may be deleted and created again.
  const installRecords = findInstallRecords(root);
  const onRecordChange = (current: Stats, before: Stats) => {
    if (current.mtimeMs !== 0 && current.mtimeMs !== before.mtimeMs) {
      onInstall();
    }
  };
  for (const file of installRecords) {
    watchFile(
      file,
      { interval: INSTALL_POLLING_INTERVAL, persistent: false },
      onRecordChange,
    );
  }

  return {
    add: (files) => {
      files.forEach((file) => outsideFiles.add(file));
      watcher.add(files);
    },
    close: () => {
      installRecords.forEach((file) => unwatchFile(file, onRecordChange));
      timers.forEach((timer) => clearTimeout(timer));
      return watcher.close();
    },
  };
}

/** Of `node_modules` in the root and in every directory above that has one. */
function findInstallRecords(root: string): string[] {
  const directories = [join(root, 'node_modules')];
  for (let dir = root; dir !== dirname(dir); dir = dirname(dir)) {
    const parent = join(dirname(dir), 'node_modules');
    if (existsSync(parent)) {
      directories.push(parent);
    }
  }
  return directories.flatMap((dir) =>
    INSTALL_RECORDS.map((file) => join(dir, file)),
  );
}

/** A renamed file keeps its mtime, but not its ctime. */
function changeTime(stats: Stats): number {
  return Math.max(stats.mtimeMs, stats.ctimeMs);
}

function* listFiles(
  dir: string,
  isIgnored: (path: string) => boolean,
): Generator<[string, Stats]> {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    // Removed in the meantime.
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (isIgnored(path)) {
      continue;
    }
    if (entry.isDirectory()) {
      yield* listFiles(path, isIgnored);
      continue;
    }
    yield* statFiles([path]);
  }
}

function* statFiles(files: Iterable<string>): Generator<[string, Stats]> {
  for (const file of files) {
    const stats = statSync(file, { throwIfNoEntry: false });
    if (stats?.isFile()) {
      yield [file, stats];
    }
  }
}
