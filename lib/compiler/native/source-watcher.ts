import * as chokidar from 'chokidar';
import { readdirSync, statSync, type Stats } from 'fs';
import { dirname, basename, join, resolve } from 'path';
import { ERROR_PREFIX } from '../../ui/index.js';

export type FileChangeKind = 'changed' | 'created' | 'deleted';

export interface SourceWatcher {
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
}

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
  const { startedAt, isIgnored, onChange, onMissedChange } = options;
  const root = resolve(options.root);
  // Rounded down, as some file systems store times in whole seconds.
  const since = Math.floor(startedAt / 1000) * 1000;
  /** Files already reported, with the time of the change. */
  const reported = new Map<string, number>();
  const timers: NodeJS.Timeout[] = [];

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
    for (const [path, stats] of listFiles(root, isIgnored)) {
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

  return {
    close: () => {
      timers.forEach((timer) => clearTimeout(timer));
      return watcher.close();
    },
  };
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
    const stats = statSync(path, { throwIfNoEntry: false });
    if (stats?.isFile()) {
      yield [path, stats];
    }
  }
}
