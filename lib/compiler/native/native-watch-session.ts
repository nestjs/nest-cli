import { red } from 'ansis';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, extname, resolve, sep } from 'path';
import { ERROR_PREFIX } from '../../ui/index.js';
import {
  displayManualRestartTip,
  listenForManualRestart,
} from '../helpers/manual-restart.js';
import {
  NativeFileNotifications,
  NativeSnapshot,
  NativeSnapshotUpdate,
} from '../interfaces/native-typescript.interface.js';
import type { WatchRestartHooks } from '../interfaces/watch-restart-hooks.interface.js';
import { TSC_LOG_ERROR_PREFIX } from '../swc/constants.js';
import { TypeScriptBinaryLoader } from '../typescript-loader.js';
import { IncrementalBuild } from './incremental-build.js';
import {
  checkAndEmit,
  countErrors,
  getConfiguredProgram,
  getFileDiagnostics,
  reportDiagnostics,
} from './native-check.js';
import type { NativePluginEmitter } from './native-plugin-emitter.js';
import type { PluginEmitter } from './plugin-emitter.js';
import {
  type FileChangeKind,
  type SourceWatcher,
  watchSources,
} from './source-watcher.js';

export interface NativeWatchSessionOptions extends WatchRestartHooks {
  /** Absolute path of the tsconfig to watch. */
  configPath: string;
  /** Emitted files live here; changes to them are not source changes. */
  outDir?: string;
  preserveWatchOutput?: boolean;
  manualRestart?: boolean;
  /**
   * Type-check only (the `swc` and `rspack` builders): nothing is emitted,
   * the screen is never cleared, and only errors are printed, the way the
   * classic type checker does it. `onSuccess` then runs after every build
   * without errors.
   */
  checkOnly?: boolean;
  /** Emits instead of the native compiler when plugins are configured. */
  pluginEmitter?: PluginEmitter | NativePluginEmitter;
  /**
   * Called after a build without errors that the app should (re)start for.
   * See `restartPending`.
   */
  onSuccess?: () => void;
  generatedFile?: GeneratedFile;
}

/** A source file that is generated from the others. */
export interface GeneratedFile {
  /** Absolute path of the file. */
  path: string;
  /** Returns whether the file has changed. */
  generate: (snapshot: NativeSnapshot) => boolean;
}

/** Files the compiler can read as sources, declarations or JSON modules. */
const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
]);
/** Outputs that change typings only and never what the app runs. */
const DECLARATION_OUTPUT = /\.d\.[cm]?ts(\.map)?$/;
/** Same delay `tsc --watch` waits for a burst of saves to settle. */
const DEBOUNCE_MS = 250;
/** Lets the app start first, see `checkGlobalTypes`. */
const GLOBAL_CHECK_DELAY_MS = 1_000;

/**
 * Watch mode on the native TypeScript compiler (TypeScript 7.1+), which has
 * no watch API: this watches the files itself and tells a long-lived API
 * session what changed. The session keeps the compiler state as immutable
 * snapshots; `snapshot.update()` with file notifications marks the programs
 * that read a changed file as dirty, and `ensurePrograms` rebuilds them from
 * the previous state.
 *
 * Differences from the classic watch compiler:
 * - A change the program never read (a spec file excluded from the build,
 *   an emitted file, `package.json`) leaves the project clean and triggers
 *   no rebuild and no restart.
 * - The program is emitted in memory and only files whose text changed are
 *   written, so an edit to one file does not touch the rest of `outDir`.
 *   The app restarts only when a runtime output (not a `.d.ts`) changed.
 * - Outputs this session wrote for a source that was since deleted are
 *   removed.
 */
export class NativeWatchSession {
  private snapshot?: NativeSnapshot;
  private fileWatcher?: SourceWatcher;
  private flushTimer?: NodeJS.Timeout;
  private globalCheckTimer?: NodeJS.Timeout;
  /** The last build skipped `checkGlobalTypes`. */
  private needsGlobalCheck = false;
  private readonly incrementalBuild = new IncrementalBuild();
  private readonly pendingChanges = new Map<string, FileChangeKind>();
  /** Files saved before the watcher was ready; others may be gone since. */
  private readonly missedChanges = new Set<string>();
  /** Packages were installed: an import may resolve to something else. */
  private packagesChanged = false;
  /** What the program reads outside the working directory. */
  private readonly outsideFiles = new Set<string>();
  /** Every output this session produced, with the text it has on disk. */
  private readonly writtenOutputs = new Map<string, string>();
  /**
   * The next build without errors must call `onSuccess` even if it writes
   * nothing itself: runtime output changed since the last `onSuccess`, or a
   * build with errors cancelled the restart that `onSuccess` scheduled.
   * Starts `true`: the first clean build always starts the app.
   */
  private restartPending = true;
  /** What `generatedFile` has on disk. */
  private generatedText?: string;
  private closed = false;

  constructor(
    private readonly typescriptLoader: TypeScriptBinaryLoader,
    private readonly options: NativeWatchSessionOptions,
  ) {}

  public start() {
    const api = this.typescriptLoader.loadNativeApi();
    process.once('exit', () => this.close());

    const startedAt = Date.now();
    this.reportStatus('Starting compilation in watch mode...', true);
    this.snapshot = api.createSnapshot({
      openProjects: [this.options.configPath],
    });
    try {
      this.updateGeneratedFile();
      this.build();
    } catch (err) {
      this.reportFailure(err);
    }

    const { outDir } = this.options;
    this.fileWatcher = watchSources({
      root: process.cwd(),
      startedAt,
      isIgnored: (path) => isIgnoredPath(path, outDir),
      onChange: (kind, path) => this.onFileChange(kind, path),
      onMissedChange: (path) => this.onMissedChange(path),
      onInstall: () => {
        this.packagesChanged = true;
        this.scheduleFlush();
      },
    });
    this.watchOutsideFiles();

    if (this.options.manualRestart) {
      this.listenForManualRestart();
    }
  }

  /** Stops watching and releases the compiler session. Safe to call twice. */
  public close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    clearTimeout(this.flushTimer);
    clearTimeout(this.globalCheckTimer);
    void this.fileWatcher?.close();
    try {
      this.snapshot?.dispose();
    } catch {
      // The session may already be gone on exit.
    }
    this.typescriptLoader.closeNativeApi();
  }

  private onFileChange(kind: FileChangeKind, path: string) {
    if (this.closed || !SOURCE_EXTENSIONS.has(extname(path))) {
      return;
    }
    const file = resolve(path);
    const previous = this.pendingChanges.get(file);
    if (previous === 'created' && kind === 'changed') {
      // Still new to the compiler.
    } else if (previous === 'deleted' && kind === 'created') {
      this.pendingChanges.set(file, 'changed');
    } else {
      this.pendingChanges.set(file, kind);
    }
    this.scheduleFlush();
  }

  private onMissedChange(path: string) {
    if (this.closed || !SOURCE_EXTENSIONS.has(extname(path))) {
      return;
    }
    this.missedChanges.add(resolve(path));
    this.scheduleFlush();
  }

  private scheduleFlush() {
    clearTimeout(this.flushTimer);
    clearTimeout(this.globalCheckTimer);
    this.flushTimer = setTimeout(() => this.flush(), DEBOUNCE_MS);
  }

  private flush() {
    const fileNotifications = this.takePendingChanges();
    try {
      this.notify(fileNotifications);
      const project = this.snapshot!.getConfiguredProject(
        this.options.configPath,
      );
      if (project && !project.dirty) {
        // Nothing the program read has changed. The plugin outputs stay
        // valid too, even when the app writes a `.json` file on every start.
        this.scheduleGlobalCheck();
        return;
      }
      this.invalidatePlugins(fileNotifications);
      this.incrementalBuild.prepare(
        project && this.snapshot!.getProgram(project.id),
        fileNotifications,
      );
      // Unlike the classic watch compiler, a rebuild that starts does not
      // invalidate a restart `onSuccess` scheduled: outputs are written in the
      // same tick the build finishes, so a delayed restart can never land on
      // a half-written `outDir`. Cancelling here would lose that restart when
      // this rebuild changes no runtime output and so calls no `onSuccess`.
      this.reportStatus(
        'File change detected. Starting incremental compilation...',
        true,
      );
      this.updateSnapshot(
        project
          ? { ensurePrograms: [project.id] }
          : { openProjects: [this.options.configPath] },
      );
      this.watchOutsideFiles();
      this.updateGeneratedFile(fileNotifications);
      this.build();
    } catch (err) {
      this.reportFailure(err);
    }
  }

  /**
   * Checking the file can take far longer than the rest of a rebuild: it
   * refers to types all over the project. So it is generated before, and
   * checked only once.
   */
  private updateGeneratedFile(changes?: NativeFileNotifications) {
    const { generatedFile } = this.options;
    if (!generatedFile || (changes && !this.isGeneratedFileOutdated(changes))) {
      return;
    }
    const { path, generate } = generatedFile;
    const kind = existsSync(path) ? 'changed' : 'created';
    try {
      if (!generate(this.snapshot!)) {
        return;
      }
    } catch (err) {
      // The code may still be being edited, such as a class without a name.
      this.reportFailure(err);
      return;
    }
    this.generatedText = readFileIfExists(path);
    this.incrementalBuild.addGenerated(path);
    this.notify({ [kind]: [path] });
    this.updateSnapshot({
      ensurePrograms: [
        this.snapshot!.getConfiguredProject(this.options.configPath)!.id,
      ],
    });
  }

  /**
   * Code with errors would generate less, so the file stays as it is then.
   * Unless it has errors itself: it still refers to what was renamed.
   */
  private isGeneratedFileOutdated(changes: NativeFileNotifications): boolean {
    const isGenerated = (file: string) =>
      resolve(file) === this.options.generatedFile!.path;
    const files = [changes.changed, changes.created, changes.deleted].flatMap(
      (names) => names ?? [],
    );
    if (!changes.invalidateAll && files.every(isGenerated)) {
      return false;
    }
    const program = getConfiguredProgram(
      this.snapshot!,
      this.options.configPath,
    );
    const sources = program.getSourceFileNames();
    const hasErrors = (names: string[]) =>
      names.length > 0 &&
      countErrors(
        this.typescriptLoader,
        getFileDiagnostics(program, program.getCompilerOptions(), names),
      ) > 0;
    return (
      !hasErrors(sources.filter((file) => !isGenerated(file))) ||
      hasErrors(sources.filter(isGenerated))
    );
  }

  /**
   * The watcher covers the working directory. A program can also read a shared
   * package of the workspace, or a tsconfig further up.
   */
  private watchOutsideFiles() {
    const { configPath } = this.options;
    const project = this.snapshot!.getConfiguredProject(configPath);
    const program = project && this.snapshot!.getProgram(project.id);
    if (!program) {
      return;
    }
    const root = resolve(process.cwd()) + sep;
    const files = [
      ...program.getSourceFileNames(),
      ...program.getConfigFileNames(),
    ]
      .map((file) => resolve(file))
      .filter(
        (file) =>
          !file.startsWith(root) &&
          !this.outsideFiles.has(file) &&
          !isIgnoredPath(file, this.options.outDir),
      );
    files.forEach((file) => this.outsideFiles.add(file));
    this.fileWatcher?.add(files);
  }

  private listenForManualRestart() {
    listenForManualRestart(() => {
      this.options.onManualRestart?.();
      this.restartPending = true;
      try {
        this.reportStatus('Starting compilation in watch mode...', true);
        this.invalidatePlugins();
        this.incrementalBuild.reset();
        this.notify({ invalidateAll: true, changed: this.getConfigFiles() });
        this.updateSnapshot({ ensurePrograms: true });
        this.build();
      } catch (err) {
        this.reportFailure(err);
      }
      this.listenForManualRestart();
    });
  }

  /**
   * Checks and emits the current program, writes the outputs whose text
   * changed, and starts or restarts the app when the build is clean.
   */
  private build() {
    if (this.options.manualRestart) {
      displayManualRestartTip();
    }
    const program = getConfiguredProgram(
      this.snapshot!,
      this.options.configPath,
    );
    const result = checkAndEmit(
      this.typescriptLoader,
      this.snapshot!,
      this.options.configPath,
      !this.options.checkOnly,
      this.options.pluginEmitter,
      this.incrementalBuild,
    );
    this.needsGlobalCheck = this.incrementalBuild.isPartial;
    this.scheduleGlobalCheck();
    const runtimeOutputChanged = result.outputs
      ? this.writeOutputs(result.outputs)
      : false;
    const errorsCount = reportDiagnostics(
      this.typescriptLoader,
      program,
      result,
      false,
    );
    const status = `Found ${errorsCount} error${errorsCount === 1 ? '' : 's'}. Watching for file changes.`;
    if (!this.options.checkOnly) {
      this.reportStatus(status, false);
    } else if (errorsCount > 0) {
      console.error(TSC_LOG_ERROR_PREFIX, red(status));
    }

    if (runtimeOutputChanged || this.options.checkOnly) {
      this.restartPending = true;
    }
    if (errorsCount > 0) {
      this.invalidateBuild();
      return;
    }
    if (this.restartPending) {
      this.restartPending = false;
      this.options.onSuccess?.();
    }
  }

  /** Only TypeScript 6 keeps something between builds. */
  private invalidatePlugins(changes?: NativeFileNotifications) {
    const { pluginEmitter } = this.options;
    if (pluginEmitter && 'invalidate' in pluginEmitter) {
      pluginEmitter.invalidate(changes);
    }
  }

  private scheduleGlobalCheck() {
    clearTimeout(this.globalCheckTimer);
    if (this.needsGlobalCheck) {
      this.globalCheckTimer = setTimeout(
        () => this.checkGlobalTypes(),
        GLOBAL_CHECK_DELAY_MS,
      );
    }
  }

  /**
   * An error without a file, such as `using` without the "lib" it needs, is
   * only found by checking the whole program. That can take longer than all
   * the rest of a rebuild, so it happens once the app has restarted.
   */
  private checkGlobalTypes() {
    this.needsGlobalCheck = false;
    try {
      const program = getConfiguredProgram(
        this.snapshot!,
        this.options.configPath,
      );
      if (program.getGlobalDiagnostics().length > 0) {
        this.incrementalBuild.reset();
        this.build();
      }
    } catch (err) {
      this.reportFailure(err);
    }
  }

  /**
   * Writes the outputs whose text changed and removes outputs this session
   * wrote earlier that the program no longer produces. Returns whether
   * anything the app runs (not a declaration) changed.
   *
   * Outputs are compared with the text this session last wrote, not re-read
   * from disk (on a 1,500-file project re-reading took ~100 ms per save).
   * The first build compares with disk, so restarting `nest start --watch`
   * leaves unchanged files untouched. Like the classic watch compiler, an
   * output deleted by hand is written again only once its source changes.
   */
  private writeOutputs(outputs: ReadonlyMap<string, string>): boolean {
    let runtimeOutputChanged = false;
    for (const [file, text] of outputs) {
      const current = this.writtenOutputs.has(file)
        ? this.writtenOutputs.get(file)
        : readFileIfExists(file);
      if (current === text) {
        this.writtenOutputs.set(file, text);
        continue;
      }
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
      this.writtenOutputs.set(file, text);
      runtimeOutputChanged ||= !DECLARATION_OUTPUT.test(file);
    }
    for (const file of this.writtenOutputs.keys()) {
      if (outputs.has(file)) {
        continue;
      }
      rmSync(file, { force: true });
      this.writtenOutputs.delete(file);
      runtimeOutputChanged ||= !DECLARATION_OUTPUT.test(file);
    }
    return runtimeOutputChanged;
  }

  private updateSnapshot(params: NativeSnapshotUpdate) {
    const previous = this.snapshot!;
    this.snapshot = previous.update(params);
    previous.dispose();
  }

  /** The compiler already knows of it, see `updateGeneratedFile`. */
  private isOwnWrite(file: string): boolean {
    return (
      file === this.options.generatedFile?.path &&
      this.generatedText !== undefined &&
      readFileIfExists(file) === this.generatedText
    );
  }

  private takePendingChanges(): NativeFileNotifications {
    const notifications: Required<
      Pick<NativeFileNotifications, 'changed' | 'created' | 'deleted'>
    > = { changed: [], created: [], deleted: [] };
    for (const [file, kind] of this.pendingChanges) {
      if (!this.isOwnWrite(file)) {
        notifications[kind].push(file);
      }
    }
    this.pendingChanges.clear();
    if (this.missedChanges.size === 0 && !this.packagesChanged) {
      return notifications;
    }
    notifications.created.push(
      ...[...this.missedChanges].filter((file) => !this.isOwnWrite(file)),
    );
    this.missedChanges.clear();
    this.packagesChanged = false;
    return { ...notifications, invalidateAll: true };
  }

  /**
   * "invalidateAll" makes the compiler read source files again, but not the
   * tsconfig, and it does not look for new files. It also overrides any file
   * named together with it, so those have to follow separately.
   */
  private notify({ invalidateAll, ...files }: NativeFileNotifications) {
    if (invalidateAll) {
      this.updateSnapshot({ fileNotifications: { invalidateAll } });
    }
    this.updateSnapshot({ fileNotifications: files });
  }

  /** The tsconfig and every file it extends, wherever they are. */
  private getConfigFiles(): string[] {
    const { configPath } = this.options;
    const project = this.snapshot!.getConfiguredProject(configPath);
    const program = project && this.snapshot!.getProgram(project.id);
    return program ? [...program.getConfigFileNames()] : [configPath];
  }

  private reportStatus(message: string, startsCompilation: boolean) {
    if (this.options.checkOnly) {
      return;
    }
    if (
      startsCompilation &&
      !this.options.preserveWatchOutput &&
      process.stdout.isTTY
    ) {
      console.clear();
    }
    console.log(`[${new Date().toLocaleTimeString()}] ${message}`);
  }

  /** Keeps watching: the next change gets another try. */
  private reportFailure(err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`${ERROR_PREFIX} ${message}`);
    this.invalidateBuild();
  }

  /**
   * The output is not a clean build: a restart scheduled by an earlier
   * `onSuccess` must not run. It was cancelled, not done, so the next clean
   * build has to schedule it again.
   */
  private invalidateBuild() {
    this.options.onBuildInvalidated?.();
    this.restartPending = true;
  }
}

function isIgnoredPath(path: string, outDir: string | undefined): boolean {
  const absolute = resolve(path);
  const segments = absolute.split(sep);
  if (segments.includes('node_modules') || segments.includes('.git')) {
    return true;
  }
  return !!outDir && (absolute === outDir || absolute.startsWith(outDir + sep));
}

function readFileIfExists(file: string): string | undefined {
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}
