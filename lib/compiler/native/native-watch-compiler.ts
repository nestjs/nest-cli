import { readFileSync, watch as watchFile, type FSWatcher } from 'fs';
import { createRequire } from 'module';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path';
import { Configuration } from '../../configuration/index.js';
import { getEffectiveRootDir } from '../helpers/get-effective-root-dir.js';
import { getValueOrDefault } from '../helpers/get-value-or-default.js';
import {
  displayManualRestartTip,
  listenForManualRestart,
} from '../helpers/manual-restart.js';
import {
  NativeCompilerOptions,
  NativeProgram,
} from '../interfaces/native-typescript.interface.js';
import {
  RecursiveDirectoryWatcher,
  watchDirectoryRecursively,
} from '../watchers/recursive-directory-watcher.js';
import { NativeCompilerBase } from './native-compiler-base.js';

type NativeWatchCompilerExtras = {
  /**
   * Whether to keep the previous output on screen between rebuilds. Falls
   * back to the tsconfig's 'preserveWatchOutput' when `undefined`, mirroring
   * `WatchCompiler`.
   */
  preserveWatchOutput: boolean | undefined;
};

const require = createRequire(import.meta.url);

const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'];
const JS_EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs'];
const REBUILD_DEBOUNCE = 100;

/**
 * `nest build --watch` / `nest start --watch` on the native TypeScript
 * compiler (TypeScript 7.1+). Counterpart of `WatchCompiler` (classic API).
 *
 * The native API has no `createWatchProgram` and `createProgram` cannot derive
 * from a previous program, so every debounced batch of file system events
 * disposes the previous program, drops the server's source file cache and
 * builds a fresh program from the re-parsed tsconfig.
 */
export class NativeWatchCompiler extends NativeCompilerBase<NativeWatchCompilerExtras> {
  private program?: NativeProgram;
  private sourceWatcher?: RecursiveDirectoryWatcher;
  private configWatchers: FSWatcher[] = [];
  private rebuildTimer?: NodeJS.Timeout;
  private closed = false;
  private ignoredDirs: string[] = [];
  private exitHandlerInstalled = false;

  public async run(
    configuration: Required<Configuration>,
    tsConfigPath: string,
    appName: string | undefined,
    extras: NativeWatchCompilerExtras,
    onSuccess?: () => void,
  ) {
    this.assertNoPluginsConfigured(configuration, appName);
    const api = this.typescriptLoader.loadNativeApi();
    this.installExitHandler();

    const manualRestart = getValueOrDefault(
      configuration,
      'compilerOptions.manualRestart',
      appName,
    );

    // Synchronous on purpose: the native API client blocks on each request,
    // so a rebuild can never overlap with the previous one, and file events
    // that arrive meanwhile are simply queued for the next batch.
    const compile = (rebuild: boolean) => {
      if (rebuild) {
        this.program?.dispose();
        this.program = undefined;
        // Without this the server serves the old contents of changed files
        // (and of the tsconfig) to the new program.
        api.clearSourceFileCache();
      }
      const {
        options,
        fileNames,
        projectReferences,
        configFileParsingDiagnostics,
      } = this.tsConfigProvider.getByConfigFilename(tsConfigPath);
      const compilerOptions = options as unknown as NativeCompilerOptions;
      this.assertNoPathsConfigured(compilerOptions);
      const preserveWatchOutput =
        extras.preserveWatchOutput ?? !!compilerOptions.preserveWatchOutput;

      this.log(
        rebuild
          ? 'File change detected. Starting incremental compilation...'
          : 'Starting compilation in watch mode...',
        !preserveWatchOutput,
      );

      const program = api.createProgram(fileNames, compilerOptions, {
        projectReferences: projectReferences as any,
        configFileParsingDiagnostics,
      });
      this.program = program;

      const errorsCount = this.emitAndReport(program, compilerOptions);
      this.log(
        `Found ${errorsCount} error${errorsCount === 1 ? '' : 's'}. Watching for file changes.`,
      );
      if (errorsCount === 0 && onSuccess) {
        onSuccess();
      }
    };

    const flush = () => {
      if (this.closed) {
        return;
      }
      try {
        compile(true);
      } catch (err) {
        // e.g. a tsconfig that does not parse right now: keep watching, the
        // next change (usually the fix) triggers another rebuild.
        console.error((err as Error).message);
      }
    };

    // The watchers are armed before the initial build: a file edited right
    // after the first emit (which is what consumers wait for) would otherwise
    // fall between the build and the watcher's initial scan and never be seen.
    // Events that arrive during the synchronous build are debounced into one
    // rebuild afterwards.
    const { options: initialOptions, fileNames: initialFileNames } =
      this.tsConfigProvider.getByConfigFilename(tsConfigPath);
    const initialCompilerOptions =
      initialOptions as unknown as NativeCompilerOptions;
    this.assertNoPathsConfigured(initialCompilerOptions);
    const sourceDir =
      getEffectiveRootDir(initialCompilerOptions.rootDir, initialFileNames) ??
      this.getPathToSource(configuration, tsConfigPath, appName);
    this.ignoredDirs = [
      resolve(process.cwd(), 'node_modules'),
      ...(initialCompilerOptions.outDir
        ? [resolve(process.cwd(), initialCompilerOptions.outDir)]
        : []),
    ];
    const extensions = [
      ...TS_EXTENSIONS,
      ...(initialCompilerOptions.allowJs ? JS_EXTENSIONS : []),
      ...(initialCompilerOptions.resolveJsonModule ? ['.json'] : []),
    ];

    // `getConfigFileNames()` may report none for a program created from parsed
    // options, so the `extends` chain is resolved from the config file itself.
    const configFiles = this.resolveConfigChain(
      resolve(process.cwd(), tsConfigPath),
    );
    await this.watch(sourceDir, extensions, configFiles, flush);

    compile(false);

    if (manualRestart) {
      displayManualRestartTip();
    }

    if (manualRestart) {
      const restart = () => {
        this.close()
          .then(() => {
            this.closed = false;
            return this.run(
              configuration,
              tsConfigPath,
              appName,
              extras,
              onSuccess,
            );
          })
          .catch((err: Error) => {
            console.error(err.message);
            // Nothing is watching any more; do not leave a watcher that looks
            // alive but never rebuilds. `rs` still restarts it.
            return this.close().then(() => listenForManualRestart(restart));
          });
      };
      listenForManualRestart(restart);
    }
  }

  public async close() {
    this.closed = true;
    clearTimeout(this.rebuildTimer);
    this.rebuildTimer = undefined;
    for (const watcher of this.configWatchers) {
      watcher.close();
    }
    this.configWatchers = [];
    await this.sourceWatcher?.close();
    this.sourceWatcher = undefined;
    this.program?.dispose();
    this.program = undefined;
  }

  private async watch(
    dir: string,
    extensions: string[],
    configFiles: readonly string[],
    onBatch: () => void,
  ) {
    const schedule = (file: string) => {
      if (this.closed || this.isIgnored(file)) {
        return;
      }
      clearTimeout(this.rebuildTimer);
      this.rebuildTimer = setTimeout(() => {
        this.rebuildTimer = undefined;
        onBatch();
      }, REBUILD_DEBOUNCE);
    };
    this.sourceWatcher = await watchDirectoryRecursively(dir, {
      extensions,
      onAdd: schedule,
      onChange: schedule,
      onUnlink: schedule,
    });
    // Editors and tools commonly replace a config file (write to a temp file,
    // then rename), which kills a watcher attached to the file itself, so the
    // parent directories are watched instead and events filtered by name.
    const byDirectory = new Map<string, Set<string>>();
    for (const configFile of configFiles) {
      const dir = dirname(configFile);
      (byDirectory.get(dir) ?? byDirectory.set(dir, new Set()).get(dir)!).add(
        basename(configFile),
      );
    }
    for (const [dir, names] of byDirectory) {
      try {
        const watcher = watchFile(dir, (_, filename) => {
          const name = filename?.toString();
          if (name && names.has(name)) {
            schedule(join(dir, name));
          }
        });
        watcher.on('error', () => undefined);
        this.configWatchers.push(watcher);
      } catch {
        // A directory that vanished is reported by the next compilation.
      }
    }
  }

  /**
   * The tsconfig plus every file it (transitively) extends, best effort: an
   * `extends` that cannot be read is skipped, the compiler reports it.
   */
  private resolveConfigChain(configPath: string): string[] {
    const chain: string[] = [];
    const visit = (file: string) => {
      if (chain.includes(file)) {
        return;
      }
      chain.push(file);
      let parsed: { extends?: string | string[] };
      try {
        parsed = JSON.parse(stripJsonComments(readFileSync(file, 'utf8')));
      } catch {
        return;
      }
      const parents = Array.isArray(parsed.extends)
        ? parsed.extends
        : parsed.extends
          ? [parsed.extends]
          : [];
      for (const parent of parents) {
        if (typeof parent !== 'string') {
          continue;
        }
        const resolved = parent.startsWith('.')
          ? resolve(dirname(file), parent)
          : this.tryResolveModule(parent, dirname(file));
        if (resolved) {
          visit(resolved.endsWith('.json') ? resolved : `${resolved}.json`);
        }
      }
    };
    visit(configPath);
    return chain;
  }

  private tryResolveModule(
    specifier: string,
    from: string,
  ): string | undefined {
    try {
      return require.resolve(specifier, { paths: [from] });
    } catch {
      try {
        return require.resolve(`${specifier}/tsconfig.json`, { paths: [from] });
      } catch {
        return undefined;
      }
    }
  }

  private isIgnored(file: string): boolean {
    const absolute = isAbsolute(file) ? file : resolve(process.cwd(), file);
    return this.ignoredDirs.some((dir) => {
      const rel = relative(dir, absolute);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    });
  }

  /**
   * The API session is a child process; make sure it does not outlive the
   * CLI when the watch is interrupted (Ctrl+C, `nest start` shutting down).
   */
  private installExitHandler() {
    if (this.exitHandlerInstalled) {
      return;
    }
    this.exitHandlerInstalled = true;
    const release = () => {
      this.program?.dispose();
      this.program = undefined;
      this.typescriptLoader.closeNativeApi();
    };
    process.once('exit', release);
    // `nest build --watch` installs no signal handler of its own (unlike
    // `nest start`), and a signal death skips the 'exit' event.
    for (const [signal, code] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ] as const) {
      process.once(signal, () => {
        release();
        if (process.listenerCount(signal) === 0) {
          process.exit(code);
        }
      });
    }
  }

  private log(message: string, clearScreen = false) {
    if (clearScreen && process.stdout.isTTY) {
      process.stdout.write('\x1Bc');
    }
    const time = new Date().toLocaleTimeString();
    console.log(`[${time}] ${message}`);
  }
}

/**
 * tsconfig files allow comments and trailing commas; only `extends` is read
 * here, so a lenient strip is enough (strings containing `//` are rare in
 * that field and would merely skip the parent).
 */
export function stripJsonComments(text: string): string {
  // Strings are matched first and kept, so "**/*.ts" or "http://" inside a
  // value is never mistaken for a comment.
  return text
    .replace(
      /("(?:\\.|[^"\\])*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
      (match, str: string | undefined) => str ?? '',
    )
    .replace(/,(\s*[}\]])/g, '$1');
}
