import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeWatchCompiler } from '../../../../lib/compiler/native/native-watch-compiler.js';
import { NativeWatchSession } from '../../../../lib/compiler/native/native-watch-session.js';
import { PluginEmitter } from '../../../../lib/compiler/native/plugin-emitter.js';
import {
  type FileChangeKind,
  watchSources,
} from '../../../../lib/compiler/native/source-watcher.js';
import { Configuration } from '../../../../lib/configuration/index.js';
import { loadFakeScanner } from './fake-scanner.js';

vi.mock('../../../../lib/compiler/native/source-watcher.js', () => ({
  watchSources: vi.fn(),
}));

const ERROR = 1;
const WARNING = 0;

/**
 * A stand-in for the native API session. Tests set what the next program
 * reports (`state`) and whether a file notification makes the project dirty
 * (`dirtyOn`); every snapshot shares that state, as the real ones share the
 * compiler process.
 */
function createFakeSession(outDir: string) {
  const state = {
    outputs: new Map<string, string>([
      [join(outDir, 'main.js'), 'main v1'],
      [join(outDir, 'main.d.ts'), 'export {};'],
    ]),
    semantic: [] as unknown[],
    configParse: [] as unknown[],
    emitSkipped: false,
    options: { outDir } as Record<string, unknown>,
    dirtyOn: (_notifications: any) => true,
    sourceFileName: undefined as string | undefined,
    dirty: false,
  };
  const program = {
    getCompilerOptions: () => state.options,
    getConfigFileParsingDiagnostics: () => state.configParse,
    getConfigFileNames: (): string[] => [],
    getSourceFileNames: (): string[] => [],
    getProgramDiagnostics: () => [],
    getGlobalDiagnostics: () => [],
    getSyntacticDiagnostics: () => [],
    getBindDiagnostics: () => [],
    getSemanticDiagnostics: () => state.semantic,
    getDeclarationDiagnostics: () => [],
    getSourceFile: () => ({
      imports: [],
      externalModuleIndicator: true,
      moduleAugmentations: [],
    }),
    getDeclarationEmit: (): any => ({
      diagnostics: [],
      outputFiles: new Map([['main.d.ts', { text: 'export {};' }]]),
    }),
    getJavaScriptEmit: (): any => ({ diagnostics: [], outputFiles: new Map() }),
    emitToString: vi.fn(() => ({
      emitSkipped: state.emitSkipped,
      diagnostics: [],
      outputFiles: state.emitSkipped
        ? new Map()
        : new Map(
            [...state.outputs].map(([f, text]) => [
              f,
              { text, sourceFileName: state.sourceFileName },
            ]),
          ),
    })),
    getCurrentDirectory: () => '/project',
    getCanonicalFileName: (f: string) => f,
    getNewLine: () => '\n',
  };
  const updates: any[] = [];
  const disposed: unknown[] = [];
  const createSnapshot = (): any => {
    const snapshot = {
      getConfiguredProject: () => ({ id: 'project', dirty: state.dirty }),
      getProgram: () => program,
      update: vi.fn((params: any) => {
        updates.push(params);
        if (params.fileNotifications) {
          state.dirty ||= state.dirtyOn(params.fileNotifications);
        }
        if (params.ensurePrograms) {
          state.dirty = false;
        }
        return createSnapshot();
      }),
      dispose: vi.fn(() => disposed.push(snapshot)),
    };
    return snapshot;
  };
  const api = { createSnapshot: vi.fn(createSnapshot) };
  return { state, program, api, updates, disposed };
}

describe('NativeWatchCompiler (tsc builder, watch mode, TypeScript 7.1+)', () => {
  const configuration = {
    sourceRoot: 'src',
    compilerOptions: { plugins: [] },
  } as unknown as Required<Configuration>;

  let dir: string;
  let outDir: string;
  let session: ReturnType<typeof createFakeSession>;
  let typescriptLoader: Record<string, any>;
  let emitChange: (kind: FileChangeKind, path: string) => void;
  let emitMissedChange: (path: string) => void;
  let emitInstall: () => void;
  let watcherAdd: ReturnType<typeof vi.fn>;
  let watcherClose: ReturnType<typeof vi.fn>;
  let onSuccess: ReturnType<typeof vi.fn>;
  let onBuildInvalidated: ReturnType<typeof vi.fn>;
  let compiler: NativeWatchCompiler;

  const statuses = () =>
    (console.log as any).mock.calls
      .map(([line]: [string]) => line)
      .filter((line: string) => /^\[.*\] /.test(line))
      .map((line: string) => line.replace(/^\[.*?\] /, ''));

  /** Lets the debounce elapse so the queued changes are processed. */
  const settle = () => vi.advanceTimersByTime(300);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(process, 'once').mockImplementation((() => process) as any);

    dir = mkdtempSync(join(tmpdir(), 'nest-native-watch-'));
    outDir = join(dir, 'dist');
    session = createFakeSession(outDir);
    typescriptLoader = {
      getNativeModule: () => ({
        DiagnosticCategory: { Warning: WARNING, Error: ERROR },
        formatDiagnosticsWithColorAndContext: vi.fn(() => 'formatted'),
        sortAndDeduplicateDiagnostics: (items: unknown[]) => [
          ...new Set(items),
        ],
      }),
      loadNativeApi: vi.fn(() => session.api),
      closeNativeApi: vi.fn(),
      isNativeApiRequired: () => false,
      load: () => ts,
      loadNativeScanner: loadFakeScanner,
    };
    const tsConfigProvider = {
      getByConfigFilename: vi.fn(() => ({
        options: { outDir },
        fileNames: [],
        exclude: [],
        configFileParsingDiagnostics: [],
      })),
    };
    watcherAdd = vi.fn();
    watcherClose = vi.fn();
    compiler = new NativeWatchCompiler(
      { load: vi.fn() } as any,
      tsConfigProvider as any,
      typescriptLoader as any,
    );
    vi.mocked(watchSources).mockImplementation((options) => {
      emitChange = options.onChange;
      emitMissedChange = options.onMissedChange;
      emitInstall = options.onInstall;
      return { add: watcherAdd, close: watcherClose };
    });
    onSuccess = vi.fn();
    onBuildInvalidated = vi.fn();
  });

  afterEach(() => {
    compiler.close();
    rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const start = () =>
    compiler.run(
      configuration,
      join(dir, 'tsconfig.json'),
      undefined,
      { preserveWatchOutput: true, onBuildInvalidated },
      onSuccess,
    );

  it('builds, writes the outputs and starts the app once', () => {
    start();

    expect(session.api.createSnapshot).toHaveBeenCalledWith({
      openProjects: [join(dir, 'tsconfig.json')],
    });
    expect(readFileSync(join(outDir, 'main.js'), 'utf8')).toBe('main v1');
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(statuses()).toEqual([
      'Starting compilation in watch mode...',
      'Found 0 errors. Watching for file changes.',
    ]);
  });

  it('leaves outputs from a previous session untouched when unchanged', () => {
    const mainJs = join(outDir, 'main.js');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(mainJs, 'main v1');
    const past = new Date(Date.now() - 60_000);
    utimesSync(mainJs, past, past);
    start();

    expect(statSync(mainJs).mtimeMs).toBe(past.getTime());
    // The app still starts: it is not running yet.
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it('ignores a change the program never read', () => {
    session.state.dirtyOn = () => false;
    start();
    emitChange('changed', join(dir, 'src/app.controller.spec.ts'));
    settle();

    expect(session.updates).toEqual([
      expect.objectContaining({
        fileNotifications: expect.objectContaining({
          changed: [join(dir, 'src/app.controller.spec.ts')],
        }),
      }),
    ]);
    expect(session.program.emitToString).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it('ignores files the compiler cannot read', () => {
    start();
    emitChange('changed', join(dir, 'README.md'));
    settle();

    expect(session.updates).toEqual([]);
  });

  it('batches a burst of changes into one rebuild', () => {
    start();
    const file = join(dir, 'src/new.ts');
    emitChange('created', file);
    emitChange('changed', file);
    emitChange('changed', join(dir, 'src/main.ts'));
    settle();

    expect(session.updates[0].fileNotifications).toEqual({
      changed: [join(dir, 'src/main.ts')],
      created: [file],
      deleted: [],
    });
    expect(session.updates[1]).toEqual({ ensurePrograms: ['project'] });
    expect(session.program.emitToString).toHaveBeenCalledTimes(2);
  });

  it('rechecks everything after a save the watcher was too late to see', () => {
    start();
    const file = join(dir, 'src/new.ts');
    emitMissedChange(join(dir, 'README.md'));
    emitChange('changed', join(dir, 'src/main.ts'));
    emitMissedChange(file);
    settle();

    // Separate steps: "invalidateAll" overrides files named along with it.
    expect(session.updates.slice(0, 2)).toEqual([
      { fileNotifications: { invalidateAll: true } },
      {
        fileNotifications: {
          changed: [join(dir, 'src/main.ts')],
          created: [file],
          deleted: [],
        },
      },
    ]);

    emitChange('changed', file);
    settle();
    expect(
      session.updates.filter((update) => update.fileNotifications).at(-1),
    ).toEqual({
      fileNotifications: { changed: [file], created: [], deleted: [] },
    });
  });

  it('reads everything again on a manual restart, the tsconfig included', () => {
    const configFiles = [join(dir, 'tsconfig.json'), '/shared/base.json'];
    session.program.getConfigFileNames = () => configFiles;
    configuration.compilerOptions.manualRestart = true;
    const onStdin = vi
      .spyOn(process.stdin, 'on')
      .mockImplementation(() => process.stdin);
    try {
      start();
    } finally {
      delete (configuration.compilerOptions as any).manualRestart;
    }
    (onStdin.mock.calls[0][1] as any)(Buffer.from('rs\n'));

    expect(session.updates).toEqual([
      { fileNotifications: { invalidateAll: true } },
      { fileNotifications: { changed: configFiles } },
      { ensurePrograms: true },
    ]);
    expect(onSuccess).toHaveBeenCalledTimes(2);
  });

  it('restarts the app only when a runtime output changed', () => {
    start();
    const mainJs = join(outDir, 'main.js');
    const mtime = statSync(mainJs).mtimeMs;

    // Same text: nothing is written, nothing restarts.
    emitChange('changed', join(dir, 'src/main.ts'));
    settle();
    expect(statSync(mainJs).mtimeMs).toBe(mtime);
    expect(onSuccess).toHaveBeenCalledTimes(1);

    // A typings-only change is written but does not restart the app.
    session.state.outputs.set(join(outDir, 'main.d.ts'), 'export const a: 1;');
    emitChange('changed', join(dir, 'src/main.ts'));
    settle();
    expect(onSuccess).toHaveBeenCalledTimes(1);

    session.state.outputs.set(mainJs, 'main v2');
    emitChange('changed', join(dir, 'src/main.ts'));
    settle();
    expect(readFileSync(mainJs, 'utf8')).toBe('main v2');
    expect(onSuccess).toHaveBeenCalledTimes(2);
  });

  describe('with a delayed restart (start --watch with "restartDelay")', () => {
    // Models `start.action`: a successful build schedules the restart, an
    // invalidated build cancels whatever is scheduled.
    let scheduled: boolean;
    beforeEach(() => {
      scheduled = false;
      onSuccess.mockImplementation(() => (scheduled = true));
      onBuildInvalidated.mockImplementation(() => (scheduled = false));
    });

    it('keeps the restart scheduled through a rebuild that changes only types', () => {
      start();
      scheduled = false; // the app started

      session.state.outputs.set(join(outDir, 'main.js'), 'main v2');
      emitChange('changed', join(dir, 'src/main.ts'));
      settle();
      expect(scheduled).toBe(true);

      // A second save inside the delay window, emitting the same JavaScript.
      emitChange('changed', join(dir, 'src/main.ts'));
      settle();
      expect(scheduled).toBe(true);
    });

    it('schedules the restart again after errors cancelled it', () => {
      start();
      scheduled = false;

      session.state.outputs.set(join(outDir, 'main.js'), 'main v2');
      emitChange('changed', join(dir, 'src/main.ts'));
      settle();

      // A type error elsewhere, emitting the same JavaScript, then its fix.
      session.state.semantic = [{ code: 2322, category: ERROR }];
      emitChange('changed', join(dir, 'src/other.ts'));
      settle();
      expect(scheduled).toBe(false);

      session.state.semantic = [];
      emitChange('changed', join(dir, 'src/other.ts'));
      settle();
      expect(scheduled).toBe(true);
    });
  });

  it('does not restart on errors, and restarts once they are fixed', () => {
    start();

    session.state.semantic = [{ code: 2322, category: ERROR }];
    session.state.outputs.set(join(outDir, 'main.js'), 'main v2');
    emitChange('changed', join(dir, 'src/main.ts'));
    settle();
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onBuildInvalidated).toHaveBeenCalled();
    expect(statuses().at(-1)).toBe('Found 1 error. Watching for file changes.');

    // The fix leaves the JavaScript as the failed build wrote it, but the
    // running app is still the one from before that build.
    session.state.semantic = [];
    emitChange('changed', join(dir, 'src/main.ts'));
    settle();
    expect(onSuccess).toHaveBeenCalledTimes(2);
  });

  it('starts the app after a fix even if the first build had errors and wrote nothing new', () => {
    session.state.semantic = [{ code: 2322, category: ERROR }];
    start();
    expect(onSuccess).not.toHaveBeenCalled();

    session.state.semantic = [];
    emitChange('changed', join(dir, 'src/main.ts'));
    settle();
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it('counts warnings as no errors', () => {
    session.state.semantic = [{ code: 6133, category: WARNING }];
    start();

    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(statuses().at(-1)).toBe(
      'Found 0 errors. Watching for file changes.',
    );
  });

  it('removes the outputs of a deleted source', () => {
    session.state.outputs.set(join(outDir, 'extra.js'), 'extra');
    start();
    expect(existsSync(join(outDir, 'extra.js'))).toBe(true);

    session.state.outputs.delete(join(outDir, 'extra.js'));
    emitChange('deleted', join(dir, 'src/extra.ts'));
    settle();
    expect(existsSync(join(outDir, 'extra.js'))).toBe(false);
    expect(existsSync(join(outDir, 'main.js'))).toBe(true);
    expect(onSuccess).toHaveBeenCalledTimes(2);
  });

  it('keeps every output when the emit is skipped (noEmitOnError)', () => {
    start();
    session.state.semantic = [{ code: 2322, category: ERROR }];
    session.state.emitSkipped = true;
    emitChange('changed', join(dir, 'src/main.ts'));
    settle();

    expect(existsSync(join(outDir, 'main.js'))).toBe(true);
    expect(existsSync(join(outDir, 'main.d.ts'))).toBe(true);
  });

  it('does not emit while the tsconfig has errors', () => {
    start();
    session.state.configParse = [{ code: 1005, category: ERROR }];
    emitChange('changed', join(dir, 'tsconfig.json'));
    settle();

    expect(session.program.emitToString).toHaveBeenCalledTimes(1);
    expect(statuses().at(-1)).toBe('Found 1 error. Watching for file changes.');
  });

  it('rewrites "paths" aliases, also once they are added while watching', () => {
    mkdirSync(join(dir, 'libs/common/src'), { recursive: true });
    writeFileSync(join(dir, 'libs/common/src/index.ts'), 'export {};');
    const mainJs = join(outDir, 'src/main.js');
    session.state.outputs = new Map([
      [mainJs, 'import { c } from "@app/common";'],
    ]);
    session.state.sourceFileName = join(dir, 'src/main.ts');
    start();
    expect(readFileSync(mainJs, 'utf8')).toBe(
      'import { c } from "@app/common";',
    );

    session.state.options = {
      outDir,
      paths: { '@app/common': ['libs/common/src'] },
      pathsBasePath: dir,
    };
    emitChange('changed', join(dir, 'tsconfig.json'));
    settle();

    expect(readFileSync(mainJs, 'utf8')).toBe(
      'import { c } from "../libs/common/src";',
    );
    expect(onSuccess).toHaveBeenCalledTimes(2);
  });

  it('keeps watching when a rebuild throws', () => {
    start();
    session.program.emitToString.mockImplementationOnce(() => {
      throw new Error('session lost');
    });
    emitChange('changed', join(dir, 'src/main.ts'));
    settle();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('session lost'),
    );

    session.state.outputs.set(join(outDir, 'main.js'), 'main v2');
    emitChange('changed', join(dir, 'src/main.ts'));
    settle();
    expect(onSuccess).toHaveBeenCalledTimes(2);
  });

  it('disposes every replaced snapshot', () => {
    start();
    emitChange('changed', join(dir, 'src/main.ts'));
    settle();

    // Two updates (notify, rebuild), each replacing the previous snapshot.
    expect(session.disposed).toHaveLength(2);
  });

  it('closes the watcher and the session once', () => {
    start();
    compiler.close();
    compiler.close();

    expect(watcherClose).toHaveBeenCalledTimes(1);
    expect(typescriptLoader.closeNativeApi).toHaveBeenCalledTimes(1);
  });

  it('emits through TypeScript 6 when plugins are configured, and tells it what changed', () => {
    const main = join(outDir, 'main.js');
    const emit = vi
      .spyOn(PluginEmitter.prototype, 'emit')
      .mockReturnValueOnce({ outputs: new Map([[main, 'v1']]) })
      .mockReturnValueOnce({ outputs: new Map([[main, 'v2']]) });
    const invalidate = vi.spyOn(PluginEmitter.prototype, 'invalidate');
    configuration.compilerOptions.plugins = ['other-plugin'];
    try {
      start();
    } finally {
      configuration.compilerOptions.plugins = [];
    }
    expect(readFileSync(main, 'utf8')).toBe('v1');

    const file = join(dir, 'src/cat.dto.ts');
    emitChange('changed', file);
    settle();

    expect(invalidate).toHaveBeenCalledWith(
      expect.objectContaining({ changed: [file] }),
    );
    expect(invalidate.mock.invocationCallOrder[0]).toBeLessThan(
      emit.mock.invocationCallOrder[1],
    );
    expect(readFileSync(main, 'utf8')).toBe('v2');
    expect(onSuccess).toHaveBeenCalledTimes(2);
    expect(session.program.emitToString).not.toHaveBeenCalled();
  });

  it('keeps the outputs of a plugin when a file the program never read changes', () => {
    const emit = vi.spyOn(PluginEmitter.prototype, 'emit').mockReturnValue({});
    const invalidate = vi.spyOn(PluginEmitter.prototype, 'invalidate');
    session.state.dirtyOn = () => false;
    configuration.compilerOptions.plugins = ['other-plugin'];
    try {
      start();
    } finally {
      configuration.compilerOptions.plugins = [];
    }
    expect(emit).toHaveBeenCalledTimes(1);

    // Written by the app itself, such as its OpenAPI document.
    emitChange('changed', join(dir, 'swagger-spec.json'));
    settle();

    expect(invalidate).not.toHaveBeenCalled();
  });

  describe('when only some files are affected', () => {
    const main = '/project/src/main.ts';
    let global: unknown[];

    beforeEach(() => {
      global = [];
      Object.assign(session.program, {
        getSourceFileNames: () => [main, '/project/src/other.ts'],
        getGlobalDiagnostics: vi.fn(() => global),
        getSemanticDiagnostics: vi.fn(() => session.state.semantic),
        getJavaScriptEmit: vi.fn(() => ({
          diagnostics: [],
          outputFiles: new Map([[join(outDir, 'main.js'), { text: 'v2' }]]),
        })),
      });
      session.state.outputs.set(join(outDir, 'other.js'), 'other');
    });

    const program = () => session.program as Record<string, any>;
    const change = () => {
      emitChange('changed', main);
      settle();
    };

    it('checks and emits those, and keeps the rest', () => {
      start();
      change();

      expect(program().getSemanticDiagnostics).toHaveBeenLastCalledWith([main]);
      expect(program().getJavaScriptEmit).toHaveBeenCalledWith([main]);
      expect(program().emitToString).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(outDir, 'main.js'), 'utf8')).toBe('v2');
      expect(readFileSync(join(outDir, 'other.js'), 'utf8')).toBe('other');
      expect(onSuccess).toHaveBeenCalledTimes(2);
    });

    it('looks for global errors once the app has restarted', () => {
      start();
      expect(program().getGlobalDiagnostics).toHaveBeenCalledTimes(1);
      global = [{ code: 2318, category: ERROR }];
      change();
      expect(statuses().at(-1)).toMatch('Found 0 errors.');

      // A file the program never reads does not cancel it.
      session.state.dirtyOn = () => false;
      emitChange('changed', join(dir, 'swagger-spec.json'));
      settle();
      vi.advanceTimersByTime(2_000);
      expect(statuses().at(-1)).toMatch('Found 1 error.');
      expect(onBuildInvalidated).toHaveBeenCalledTimes(1);

      // Every build is a full one until it is gone.
      session.state.dirtyOn = () => true;
      global = [];
      change();
      expect(program().getJavaScriptEmit).toHaveBeenCalledTimes(1);
      expect(statuses().at(-1)).toMatch('Found 0 errors.');
      expect(onSuccess).toHaveBeenCalledTimes(3);
    });

    it('looks for them once, and not after it is closed', () => {
      start();
      change();
      vi.advanceTimersByTime(10_000);
      expect(program().getGlobalDiagnostics).toHaveBeenCalledTimes(2);
      change();
      compiler.close();
      vi.advanceTimersByTime(10_000);
      expect(program().getGlobalDiagnostics).toHaveBeenCalledTimes(2);
    });

    it('looks for them first with "noEmitOnError"', () => {
      session.state.options.noEmitOnError = true;
      start();
      global = [{ code: 2318, category: ERROR }];
      change();
      expect(statuses().at(-1)).toMatch('Found 1 error.');
      expect(program().getJavaScriptEmit).not.toHaveBeenCalled();
      expect(readFileSync(join(outDir, 'main.js'), 'utf8')).toBe('main v1');
    });

    it('emits everything while a declaration has an error', () => {
      session.state.options.declaration = true;
      start();
      program().getDeclarationEmit = () => ({
        diagnostics: [{ code: 4094, category: ERROR }],
        outputFiles: new Map(),
      });
      change();
      expect(program().emitToString).toHaveBeenCalledTimes(2);
    });
  });

  it('watches what the program reads outside the working directory, once', () => {
    vi.spyOn(process, 'cwd').mockReturnValue(join(dir, 'apps/api'));
    session.program.getConfigFileNames = () => [
      join(dir, 'apps/api/tsconfig.json'),
      join(dir, 'tsconfig.base.json'),
    ];
    session.program.getSourceFileNames = () => [
      join(dir, 'apps/api/src/main.ts'),
      join(dir, 'packages/shared/src/index.ts'),
      join(dir, 'node_modules/rxjs/index.d.ts'),
    ];
    start();
    expect(watcherAdd).toHaveBeenLastCalledWith([
      join(dir, 'packages/shared/src/index.ts'),
      join(dir, 'tsconfig.base.json'),
    ]);

    emitChange('changed', join(dir, 'apps/api/src/main.ts'));
    settle();
    expect(watcherAdd).toHaveBeenLastCalledWith([]);
  });

  it('resolves every import again after packages were installed', () => {
    start();
    emitInstall();
    settle();

    expect(session.updates[0]).toEqual({
      fileNotifications: { invalidateAll: true },
    });
    expect(session.updates.at(-1)).toEqual({ ensurePrograms: ['project'] });

    emitChange('changed', join(dir, 'src/main.ts'));
    settle();
    expect(
      session.updates.filter((u) => u.fileNotifications?.invalidateAll),
    ).toHaveLength(1);
  });

  describe('check-only (type checker of the swc and rspack builders)', () => {
    let checker: NativeWatchSession;
    const onTypeCheck = vi.fn();

    beforeEach(() => {
      onTypeCheck.mockReset();
      checker = new NativeWatchSession(typescriptLoader as any, {
        configPath: join(dir, 'tsconfig.json'),
        checkOnly: true,
        onSuccess: onTypeCheck,
      });
    });

    afterEach(() => checker.close());

    it('checks without emitting, and stays quiet while clean', () => {
      checker.start();

      expect(session.program.emitToString).not.toHaveBeenCalled();
      expect(existsSync(outDir)).toBe(false);
      expect(onTypeCheck).toHaveBeenCalledTimes(1);
      expect(statuses()).toEqual([]);
    });

    describe('with a file that is generated from the others', () => {
      const generate = vi.fn();
      let generated: string;
      let source: string;
      /** The files with an error. */
      let failing: string[];

      beforeEach(() => {
        checker.close();
        generated = join(dir, 'metadata.ts');
        source = join(dir, 'cat.dto.ts');
        failing = [];
        let version = 0;
        generate.mockReset().mockImplementation(() => {
          writeFileSync(generated, `v${++version}`);
          return true;
        });
        Object.assign(session.program, {
          getSourceFileNames: () => [source, generated],
          getSemanticDiagnostics: (files = [source, generated]) =>
            [files]
              .flat()
              .filter((file: string) => failing.includes(file))
              .map((fileName: string) => ({
                code: 2322,
                category: ERROR,
                fileName,
              })),
        });
        checker = new NativeWatchSession(typescriptLoader as any, {
          configPath: join(dir, 'tsconfig.json'),
          checkOnly: true,
          onSuccess: onTypeCheck,
          generatedFile: { path: generated, generate },
        });
        checker.start();
      });

      const save = (file = source) => {
        generate.mockClear();
        onTypeCheck.mockClear();
        session.updates.length = 0;
        emitChange('changed', file);
        settle();
      };

      it('generates it before the check', () => {
        expect(generate).toHaveBeenCalledTimes(1);
        expect(session.updates[0].fileNotifications).toEqual({
          created: [generated],
        });
        expect(onTypeCheck).toHaveBeenCalledTimes(1);

        save();
        expect(generate).toHaveBeenCalledTimes(1);
        expect(
          session.updates.flatMap((update) => update.fileNotifications ?? []),
        ).toEqual([
          expect.objectContaining({ changed: [source] }),
          { changed: [generated] },
        ]);
        expect(onTypeCheck).toHaveBeenCalledTimes(1);
      });

      it('does not react to its own write', () => {
        session.state.dirtyOn = ({ changed = [], created = [] }) =>
          changed.length + created.length > 0;
        save(generated);

        expect(generate).not.toHaveBeenCalled();
        expect(onTypeCheck).not.toHaveBeenCalled();
      });

      it('keeps it while other files have errors', () => {
        failing = [source];
        save();
        expect(generate).not.toHaveBeenCalled();

        // It refers to something that was renamed.
        failing = [source, generated];
        save();
        expect(generate).toHaveBeenCalledTimes(1);
      });

      it('reports a plugin that fails, and still checks', () => {
        generate.mockImplementation(() => {
          throw new Error('a class without a name');
        });
        failing = [];
        emitChange('changed', source);
        onTypeCheck.mockClear();
        settle();

        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining('a class without a name'),
        );
        expect(onTypeCheck).toHaveBeenCalledTimes(1);
      });
    });

    it('reports errors, and calls back after every clean check', () => {
      session.state.semantic = [{ code: 2322, category: ERROR }];
      checker.start();
      expect(onTypeCheck).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('TSC'),
        expect.stringContaining('Found 1 error. Watching for file changes.'),
      );

      session.state.semantic = [];
      emitChange('changed', join(dir, 'src/main.ts'));
      settle();
      emitChange('changed', join(dir, 'src/main.ts'));
      settle();
      expect(onTypeCheck).toHaveBeenCalledTimes(2);
    });
  });
});
