import * as chokidar from 'chokidar';
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'fs';
import { minimatch } from 'minimatch';
import { dirname, join, resolve as resolvePath, sep } from 'path';
import {
  ActionOnFile,
  Asset,
  AssetEntry,
  Configuration,
} from '../configuration/index.js';
import { ERROR_PREFIX } from '../ui/index.js';
import { copyPathResolve } from './helpers/copy-path-resolve.js';
import { globSync, splitPattern } from './helpers/glob.js';
import { getValueOrDefault } from './helpers/get-value-or-default.js';
import {
  areOutsidePathsAllowed,
  assertPathInsideProject,
} from './helpers/path-confinement.js';

const ASSET_CHANGE_RESTART_DEBOUNCE_MS = 150;

export class AssetsManager {
  private watchAssetsKeyValue: { [key: string]: boolean } = {};
  private watchers: chokidar.FSWatcher[] = [];
  private watcherReadyPromises: Promise<void>[] = [];

  /**
   * Using on `nest build` to close file watch or the build process will not end.
   * Waits for all watchers to complete their initial scan before closing them,
   * ensuring all assets are copied regardless of system speed.
   *
   * Returns a Promise that resolves once every watcher has been closed.
   * Callers (e.g. `build.action.ts`, `swc-compiler.ts`) `await` this method,
   * so it must surface the underlying close work — otherwise `await` resolves
   * immediately while file watchers stay open and the build process can race
   * its own exit, leaving handles dangling.
   */
  public async closeWatchers(): Promise<void> {
    await Promise.all(this.watcherReadyPromises);
    await Promise.all(this.watchers.map((watcher) => watcher.close()));
  }

  public copyAssets(
    configuration: Required<Configuration>,
    appName: string | undefined,
    outDir: string,
    watchAssetsMode: boolean,
    onSuccess?: () => void,
    rootDir?: string,
    watchMode = false,
  ) {
    const assets =
      getValueOrDefault<Asset[]>(
        configuration,
        'compilerOptions.assets',
        appName,
      ) || [];

    const includeLibraryAssets =
      getValueOrDefault<string[]>(
        configuration,
        'compilerOptions.includeLibraryAssets',
        appName,
      ) || [];

    const libraryAssets = this.collectLibraryAssets(
      configuration,
      includeLibraryAssets,
      outDir,
    );

    if (assets.length <= 0 && libraryAssets.length <= 0) {
      return;
    }

    try {
      let sourceRoot = getValueOrDefault(configuration, 'sourceRoot', appName);
      sourceRoot = join(process.cwd(), sourceRoot);

      // The asset path stripping must mirror how the TypeScript compiler emits
      // files. When the effective rootDir (either explicit or computed from
      // input files) differs from the configured `sourceRoot` — typically the
      // case when `--path` points at a tsconfig with a different rootDir — we
      // use that rootDir instead so copied assets stay aligned with the
      // emitted JavaScript output. See nestjs/nest-cli#3387.
      const stripRoot = rootDir ? join(rootDir) : sourceRoot;

      const filesToCopy = assets.map<AssetEntry>((item) => {
        let includePath = typeof item === 'string' ? item : item.include!;
        let excludePath =
          typeof item !== 'string' && item.exclude ? item.exclude : undefined;

        includePath = join(sourceRoot, includePath).replace(/\\/g, '/');
        excludePath = excludePath
          ? join(sourceRoot, excludePath).replace(/\\/g, '/')
          : undefined;

        return {
          outDir: typeof item !== 'string' ? item.outDir || outDir : outDir,
          glob: includePath,
          exclude: excludePath,
          flat: typeof item !== 'string' ? item.flat : undefined, // deprecated field
          watchAssets: typeof item !== 'string' ? item.watchAssets : undefined,
          restartOnChange:
            typeof item !== 'string' ? item.restartOnChange : undefined,
        };
      });

      const allFilesToCopy = [...filesToCopy, ...libraryAssets];

      const isWatchEnabled =
        getValueOrDefault<boolean>(
          configuration,
          'compilerOptions.watchAssets',
          appName,
        ) || watchAssetsMode;

      const confinePathsToProject = !areOutsidePathsAllowed(
        configuration,
        appName,
      );
      if (confinePathsToProject) {
        // Validate the configured destinations once, before any watcher is
        // registered, so that a misconfigured "outDir" surfaces as a single
        // build error rather than as a failure per copied file.
        const seenOutDirs = new Set<string>();
        for (const item of allFilesToCopy) {
          if (item.outDir && !seenOutDirs.has(item.outDir)) {
            seenOutDirs.add(item.outDir);
            assertPathInsideProject(item.outDir, 'assets[].outDir', {
              resolveSymlinks: true,
            });
          }
        }
      }

      // Debounce onSuccess so that a burst of asset changes (e.g. a git
      // checkout touching many files at once) only triggers a single restart.
      let debouncedOnSuccess: (() => void) | undefined;
      if (onSuccess) {
        let pending: NodeJS.Timeout | undefined;
        debouncedOnSuccess = () => {
          if (pending) {
            clearTimeout(pending);
          }
          pending = setTimeout(() => {
            pending = undefined;
            onSuccess();
          }, ASSET_CHANGE_RESTART_DEBOUNCE_MS);
        };
      }

      for (const item of allFilesToCopy) {
        // Library assets carry their own `_sourceRoot` so the per-library
        // directory layout is preserved verbatim. For application assets we
        // strip relative to the effective tsconfig rootDir (falls back to
        // sourceRoot when no rootDir is supplied or computable).
        const itemSourceRoot = (item as any)._sourceRoot || stripRoot;
        const option: ActionOnFile = {
          action: 'change',
          item,
          path: '',
          sourceRoot: itemSourceRoot,
          watchAssetsMode: isWatchEnabled,
          confinePathsToProject,
        };

        if (isWatchEnabled || item.watchAssets) {
          // chokidar (v4+) does not accept globs, and a list of the files
          // matched at startup would miss any file created afterwards. Watch
          // the literal base directory of the glob instead, and let `ignored`
          // drop the files that the glob (or its "exclude") does not select.
          const { base } = splitPattern(item.glob);
          let watchRoot = base;
          if ((watchMode || watchAssetsMode) && !existsSync(watchRoot)) {
            // Start at an existing directory so Chokidar can see the full
            // chain of missing directories as it is created.
            let parent = dirname(watchRoot).replace(/\\/g, '/');
            while (parent !== watchRoot) {
              watchRoot = parent;
              if (existsSync(watchRoot)) break;
              parent = dirname(watchRoot).replace(/\\/g, '/');
            }
          }
          if (!existsSync(watchRoot)) {
            console.warn(
              `The base directory "${base}" of the asset pattern "${item.glob}" ` +
                `does not exist. Skipping watcher for this entry.`,
            );
            continue;
          }

          let ready = false;
          const restartApp =
            item.restartOnChange === false ? undefined : debouncedOnSuccess;
          // prettier-ignore
          const watcher = chokidar
            .watch(watchRoot, {
              ignored: (path, stats) => {
                if (stats?.isFile()) return !this.isWatchedAsset(path, item);
                if (watchRoot === base || !stats?.isDirectory()) return false;
                const directory = path.replace(/\\/g, '/').replace(/\/$/, '');
                return directory !== base &&
                  !base.startsWith(`${directory}/`) &&
                  !directory.startsWith(`${base}/`);
              },
            })
            .on('add', (path: string) => {
              this.safeActionOnFile({ ...option, path, action: 'change' });
              if (ready && restartApp) {
                restartApp();
              }
            })
            .on('change', (path: string) => {
              this.safeActionOnFile({ ...option, path, action: 'change' });
              if (ready && restartApp) {
                restartApp();
              }
            })
            .on('unlink', (path: string) => {
              this.safeActionOnFile({ ...option, path, action: 'unlink' });
              if (ready && restartApp) {
                restartApp();
              }
            });

          let markSettled!: () => void;
          const settled = new Promise<void>((resolve) => {
            markSettled = resolve;
          });

          watcher.on('ready', () => {
            ready = true;
            markSettled();
          });

          // Without an 'error' listener chokidar rethrows as an uncaught
          // exception (EMFILE, ENOSPC, EPERM on network shares), and the
          // watcher never reaches 'ready' — which would leave closeWatchers()
          // waiting on a promise that can no longer settle.
          watcher.on('error', (error: unknown) => {
            console.error(
              `${ERROR_PREFIX} Asset watcher failed for "${item.glob}". ` +
                `${error instanceof Error ? error.message : String(error)}`,
            );
            markSettled();
          });

          this.watchers.push(watcher);
          this.watcherReadyPromises.push(settled);
        } else {
          const matchedPaths = globSync(item.glob, {
            ignore: item.exclude,
            dot: true,
          });
          const files = item.glob.endsWith('*')
            ? matchedPaths.filter((matched) => statSync(matched).isFile())
            : matchedPaths.flatMap((matched) => {
                if (statSync(matched).isDirectory()) {
                  return globSync(`${matched}/**/*`, {
                    ignore: item.exclude,
                    dot: true,
                  }).filter((file) => statSync(file).isFile());
                }
                return matched;
              });

          for (const path of files) {
            this.actionOnFile({ ...option, path, action: 'change' });
          }
        }
      }
    } catch (err) {
      throw new Error(
        `An error occurred during the assets copying process. ${(err as Error).message}`,
        { cause: err },
      );
    }
  }

  private collectLibraryAssets(
    configuration: Required<Configuration>,
    libraryNames: string[],
    outDir: string,
  ): AssetEntry[] {
    if (!libraryNames.length || !configuration.projects) {
      return [];
    }

    const result: AssetEntry[] = [];

    for (const libName of libraryNames) {
      const libProject = configuration.projects[libName];
      if (!libProject) {
        continue;
      }

      const libAssets = libProject.compilerOptions?.assets as
        Asset[] | undefined;
      if (!libAssets || libAssets.length <= 0) {
        continue;
      }

      const libSourceRoot = join(
        process.cwd(),
        libProject.sourceRoot || libProject.root || '',
      );

      for (const item of libAssets) {
        let includePath = typeof item === 'string' ? item : item.include!;
        let excludePath =
          typeof item !== 'string' && item.exclude ? item.exclude : undefined;

        includePath = join(libSourceRoot, includePath).replace(/\\/g, '/');
        excludePath = excludePath
          ? join(libSourceRoot, excludePath).replace(/\\/g, '/')
          : undefined;

        const entry: AssetEntry & { _sourceRoot?: string } = {
          outDir: typeof item !== 'string' ? item.outDir || outDir : outDir,
          glob: includePath,
          exclude: excludePath,
          flat: typeof item !== 'string' ? item.flat : undefined,
          watchAssets: typeof item !== 'string' ? item.watchAssets : undefined,
          restartOnChange:
            typeof item !== 'string' ? item.restartOnChange : undefined,
          _sourceRoot: libSourceRoot,
        };

        result.push(entry);
      }
    }

    return result;
  }

  /**
   * Whether a file under the watched base directory belongs to the asset
   * entry. A pattern that names a directory selects every file inside it,
   * as it does when the assets are copied without watch mode.
   */
  private isWatchedAsset(path: string, item: AssetEntry): boolean {
    const posixPath = path.replace(/\\/g, '/');
    const isIncluded =
      minimatch(posixPath, item.glob, { dot: true }) ||
      minimatch(posixPath, `${item.glob}/**`, { dot: true });
    const isExcluded =
      !!item.exclude && minimatch(posixPath, item.exclude, { dot: true });
    return isIncluded && !isExcluded;
  }

  /**
   * Runs `actionOnFile` from a watcher callback. A rejected destination must not
   * escalate into an uncaught exception: chokidar emits synchronously, so a
   * throw here would tear down the whole watch session.
   */
  private safeActionOnFile(option: ActionOnFile) {
    try {
      this.actionOnFile(option);
    } catch (err) {
      console.error(
        `${ERROR_PREFIX} ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private actionOnFile(option: ActionOnFile) {
    const {
      action,
      item,
      path,
      sourceRoot,
      watchAssetsMode,
      confinePathsToProject,
    } = option;
    const isWatchEnabled = watchAssetsMode || item.watchAssets;

    const assetCheckKey = path + (item.outDir ?? '');
    // Allow to do action for the first time before check watchMode
    if (!isWatchEnabled && this.watchAssetsKeyValue[assetCheckKey]) {
      return;
    }
    // Set path value to true for watching the first time
    this.watchAssetsKeyValue[assetCheckKey] = true;

    let dest = copyPathResolve(
      path,
      item.outDir!,
      sourceRoot.split(sep).length,
    );

    // When an "include" path resolves outside the strip root, stripping that
    // root's segment count from the file's path can consume the filename
    // itself, collapsing the destination to "outDir" — silently overwriting
    // the output directory with the asset's contents before the compiler even
    // runs. Fail loudly instead.
    if (resolvePath(dest) === resolvePath(item.outDir!)) {
      throw new Error(
        `Refusing to copy "${path}" to "${item.outDir}": the "include" path resolves outside ` +
          `"${sourceRoot}", so no path segment survives stripping and the file would overwrite ` +
          `the "${item.outDir}" directory itself. Move the file inside "${sourceRoot}", or set ` +
          `"rootDir" in your tsconfig to a directory that contains both it and your sources.`,
      );
    }

    // The destination is re-checked per file: the configured "outDir" is
    // validated up front, but a symlinked directory *inside* it would still
    // redirect an individual write out of the project.
    if (confinePathsToProject) {
      dest = assertPathInsideProject(dest, 'assets[].outDir', {
        resolveSymlinks: true,
      });
    }

    // Copy to output dir if file is changed or added
    if (action === 'change') {
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(path, dest);
    } else if (action === 'unlink') {
      // Remove from output dir if file is deleted
      rmSync(dest, { force: true });
    }
  }
}
