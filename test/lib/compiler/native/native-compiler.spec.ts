import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeCompiler } from '../../../../lib/compiler/native/native-compiler.js';
import { NativePluginEmitter } from '../../../../lib/compiler/native/native-plugin-emitter.js';
import { PluginEmitter } from '../../../../lib/compiler/native/plugin-emitter.js';
import { getClassicTypeScript } from '../../../../lib/compiler/native/plugins/classic-typescript.js';
import * as redirect from '../../../../lib/compiler/plugins/typescript-redirect.js';
import { Configuration } from '../../../../lib/configuration/index.js';
import { CLI_ERRORS, MESSAGES } from '../../../../lib/ui/index.js';
import { loadFakeScanner } from './fake-scanner.js';

vi.mock(
  '../../../../lib/compiler/native/plugins/classic-typescript.js',
  () => ({
    getClassicTypeScript: vi.fn(),
  }),
);
vi.mock(
  '../../../../lib/compiler/plugins/typescript-redirect.js',
  async (importOriginal) => ({ ...(await importOriginal<object>()) }),
);

const ERROR = 1;
const WARNING = 0;

describe('NativeCompiler (tsc builder on TypeScript 7.1+)', () => {
  const configuration = {
    sourceRoot: 'src',
    compilerOptions: { plugins: [] },
  } as unknown as Required<Configuration>;

  let dir: string;
  let outDir: string;
  let program: Record<string, any>;
  let snapshot: Record<string, any>;
  let api: Record<string, any>;
  let nativeModule: Record<string, any>;
  let typescriptLoader: Record<string, any>;
  let pluginsLoader: { load: ReturnType<typeof vi.fn> };
  let exitSpy: ReturnType<typeof vi.spyOn>;

  const buildCompiler = ({
    diagnostics = {},
    options = {},
    outputs,
    emitSkipped = false,
  }: {
    diagnostics?: Partial<Record<string, unknown[]>>;
    options?: Record<string, unknown>;
    outputs?: Record<string, { text: string; sourceFileName?: string }>;
    emitSkipped?: boolean;
  } = {}) => {
    const files = outputs ?? {
      [join(outDir, 'main.js')]: {
        text: 'console.log(1);',
        sourceFileName: join(dir, 'src/main.ts'),
      },
    };
    program = {
      getCompilerOptions: vi.fn(() => ({ outDir, ...options })),
      emitToString: vi.fn(() => ({
        emitSkipped,
        diagnostics: diagnostics.emit ?? [],
        outputFiles: new Map(emitSkipped ? [] : Object.entries(files)),
      })),
      getProgramDiagnostics: vi.fn(() => diagnostics.program ?? []),
      getGlobalDiagnostics: vi.fn(() => diagnostics.global ?? []),
      getSyntacticDiagnostics: vi.fn(() => diagnostics.syntactic ?? []),
      getBindDiagnostics: vi.fn(() => diagnostics.bind ?? []),
      getSemanticDiagnostics: vi.fn(() => diagnostics.semantic ?? []),
      getDeclarationDiagnostics: vi.fn(() => diagnostics.declaration ?? []),
      getConfigFileParsingDiagnostics: vi.fn(
        () => diagnostics.configParse ?? [],
      ),
      getCurrentDirectory: () => dir,
      getCanonicalFileName: (f: string) => f,
      getNewLine: () => '\n',
    };
    snapshot = {
      getConfiguredProject: vi.fn(() => ({ id: 'p', dirty: false })),
      getProgram: vi.fn(() => program),
      dispose: vi.fn(),
    };
    api = { createSnapshot: vi.fn(() => snapshot) };
    nativeModule = {
      API: vi.fn(),
      DiagnosticCategory: { Warning: WARNING, Error: ERROR },
      formatDiagnosticsWithColorAndContext: vi.fn(() => 'formatted'),
      sortAndDeduplicateDiagnostics: (items: unknown[]) => [...new Set(items)],
    };
    typescriptLoader = {
      getNativeModule: vi.fn(() => nativeModule),
      loadNativeApi: vi.fn(() => api),
      closeNativeApi: vi.fn(),
      loadNativePluginModules: vi.fn(() => ({ api: {}, ast: {}, fs: {} })),
      loadNativeScanner: loadFakeScanner,
      isNativeApiRequired: vi.fn(() => false),
      load: vi.fn(() => ts),
    };
    const tsConfigProvider = {
      getByConfigFilename: vi.fn(() => ({
        options: { outDir },
        fileNames: [],
        exclude: [],
        configFileParsingDiagnostics: [],
      })),
    };
    pluginsLoader = {
      load: vi.fn(() => ({
        beforeHooks: [],
        afterHooks: [],
        afterDeclarationsHooks: [],
        readonlyVisitors: [],
      })),
    };
    return new NativeCompiler(
      pluginsLoader as any,
      tsConfigProvider as any,
      typescriptLoader as any,
    );
  };

  const run = (
    compiler: NativeCompiler,
    onSuccess?: () => void,
    config = configuration,
  ) => compiler.run(config, 'tsconfig.json', undefined, undefined, onSuccess);

  beforeEach(() => {
    vi.clearAllMocks();
    dir = mkdtempSync(join(tmpdir(), 'nest-native-compiler-'));
    outDir = join(dir, 'dist');
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('builds the program of the tsconfig, writes the outputs and closes the session', () => {
    const onSuccess = vi.fn();
    run(buildCompiler(), onSuccess);

    expect(api.createSnapshot).toHaveBeenCalledWith({
      openProjects: [join(dir, 'tsconfig.json')],
    });
    expect(readFileSync(join(outDir, 'main.js'), 'utf8')).toBe(
      'console.log(1);',
    );
    expect(onSuccess).toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(snapshot.dispose).toHaveBeenCalledTimes(1);
    expect(typescriptLoader.closeNativeApi).toHaveBeenCalledTimes(1);
  });

  it('reports diagnostics from every phase plus emit, still writes, and exits with 1', () => {
    const diagnostics = {
      program: [{ code: 5108, category: ERROR }],
      global: [{ code: 2318, category: ERROR }],
      syntactic: [{ code: 1005, category: ERROR }],
      bind: [{ code: 2300, category: ERROR }],
      semantic: [{ code: 2322, category: ERROR }],
      emit: [{ code: 5033, category: ERROR }],
    };
    const onSuccess = vi.fn();
    run(buildCompiler({ diagnostics }), onSuccess);

    expect(
      nativeModule.formatDiagnosticsWithColorAndContext,
    ).toHaveBeenCalledWith(
      [
        ...diagnostics.program,
        ...diagnostics.global,
        ...diagnostics.syntactic,
        ...diagnostics.bind,
        ...diagnostics.semantic,
        ...diagnostics.emit,
      ],
      expect.anything(),
    );
    // Like tsc: type errors do not prevent the emit.
    expect(existsSync(join(outDir, 'main.js'))).toBe(true);
    expect(console.info).toHaveBeenCalledWith('Found 6 error(s).\n');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('writes the other files when the declarations of one have an error', () => {
    const compiler = buildCompiler({
      options: { declaration: true },
      diagnostics: { declaration: [{ code: 4094, category: ERROR }] },
    });
    const { outputFiles } = program.emitToString();
    program.emitToString.mockReturnValue({
      emitSkipped: true,
      diagnostics: [],
      outputFiles,
    });
    run(compiler);

    expect(existsSync(join(outDir, 'main.js'))).toBe(true);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('reports an error that several phases find only once', () => {
    const redeclared = { code: 2451, category: ERROR };
    const exported = { code: 4094, category: ERROR };
    run(
      buildCompiler({
        options: { declaration: true },
        diagnostics: {
          bind: [redeclared],
          semantic: [redeclared],
          declaration: [exported],
          emit: [exported],
        },
      }),
    );

    expect(console.info).toHaveBeenCalledWith('Found 2 error(s).\n');
  });

  it('prints paths relative to the working directory, not to the tsconfig', () => {
    const compiler = buildCompiler({
      diagnostics: { semantic: [{ code: 2322, category: ERROR }] },
    });
    program.getCurrentDirectory = () => join(dir, 'apps/api');
    run(compiler);

    const [, host] =
      nativeModule.formatDiagnosticsWithColorAndContext.mock.calls[0];
    expect(host.getCurrentDirectory()).toBe(dir);
  });

  it('prints warnings but does not count them as errors', () => {
    const onSuccess = vi.fn();
    run(
      buildCompiler({
        diagnostics: { semantic: [{ code: 6133, category: WARNING }] },
      }),
      onSuccess,
    );

    expect(console.error).toHaveBeenCalledWith('formatted');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(onSuccess).toHaveBeenCalled();
  });

  it('collects declaration diagnostics only when declarations are emitted', () => {
    run(buildCompiler());
    expect(program.getDeclarationDiagnostics).not.toHaveBeenCalled();

    run(buildCompiler({ options: { declaration: true } }));
    expect(program.getDeclarationDiagnostics).toHaveBeenCalled();
  });

  it('does not emit when the tsconfig itself has errors', () => {
    // The native compiler then builds the program without any of the
    // configured options, so an emit would write next to the sources.
    const syntaxError = { code: 1005, category: ERROR };
    const onSuccess = vi.fn();
    run(
      buildCompiler({ diagnostics: { configParse: [syntaxError] } }),
      onSuccess,
    );

    expect(program.emitToString).not.toHaveBeenCalled();
    expect(existsSync(outDir)).toBe(false);
    expect(
      nativeModule.formatDiagnosticsWithColorAndContext,
    ).toHaveBeenCalledWith([syntaxError], expect.anything());
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('writes nothing when the emit is skipped (noEmitOnError)', () => {
    run(
      buildCompiler({
        diagnostics: { semantic: [{ code: 2322, category: ERROR }] },
        emitSkipped: true,
      }),
    );

    expect(existsSync(outDir)).toBe(false);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('rewrites "paths" aliases in the emitted JavaScript and declarations', () => {
    mkdirSync(join(dir, 'libs/common/src'), { recursive: true });
    writeFileSync(join(dir, 'libs/common/src/index.ts'), 'export {};');
    const source = join(dir, 'src/main.ts');
    run(
      buildCompiler({
        options: {
          // The shape the monorepo schematics write.
          paths: { '@app/common': ['libs/common/src'] },
          pathsBasePath: dir,
        },
        outputs: {
          [join(outDir, 'src/main.js')]: {
            text: 'const c = require("@app/common");\nconst x = require("@nestjs/core");',
            sourceFileName: source,
          },
          [join(outDir, 'src/main.d.ts')]: {
            text: 'export declare const c: typeof import("@app/common");',
            sourceFileName: source,
          },
          [join(outDir, 'src/main.js.map')]: {
            text: '{"sources":["@app/common"]}',
            sourceFileName: source,
          },
        },
      }),
    );

    expect(readFileSync(join(outDir, 'src/main.js'), 'utf8')).toBe(
      'const c = require("../libs/common/src");\nconst x = require("@nestjs/core");',
    );
    expect(readFileSync(join(outDir, 'src/main.d.ts'), 'utf8')).toBe(
      'export declare const c: typeof import("../libs/common/src");',
    );
    // Not a module: left alone.
    expect(readFileSync(join(outDir, 'src/main.js.map'), 'utf8')).toBe(
      '{"sources":["@app/common"]}',
    );
    expect(exitSpy).not.toHaveBeenCalled();
  });

  describe('compiler plugins', () => {
    const withPlugins = (plugins: unknown[]) =>
      ({
        sourceRoot: 'src',
        compilerOptions: { plugins },
      }) as unknown as Required<Configuration>;

    const emitted = {
      outputs: new Map([['', '']]),
      errors: undefined as { count: number; text: string } | undefined,
    };
    let emit: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      emitted.outputs = new Map([[join(outDir, 'main.js'), 'from TS 6']]);
      emitted.errors = undefined;
      emit = vi
        .spyOn(PluginEmitter.prototype, 'emit')
        .mockImplementation(() => emitted);
    });

    it('checks with TypeScript 7 and emits with TypeScript 6', () => {
      const onSuccess = vi.fn();
      const compiler = buildCompiler();
      run(compiler, onSuccess, withPlugins(['other-plugin']));

      expect(pluginsLoader.load).toHaveBeenCalledWith(['other-plugin'], {
        pathToSource: join(dir, 'src'),
      });
      expect(program.getSemanticDiagnostics).toHaveBeenCalled();
      expect(program.emitToString).not.toHaveBeenCalled();
      expect(readFileSync(join(outDir, 'main.js'), 'utf8')).toBe('from TS 6');
      expect(onSuccess).toHaveBeenCalled();
    });

    it('rejects a plugin that is not from Nest with TypeScript 7 alone', () => {
      const compiler = buildCompiler();
      typescriptLoader.isNativeApiRequired.mockReturnValue(true);
      const plugins = ['@nestjs/swagger', { name: 'other-plugin' }];

      expect(() => run(compiler, undefined, withPlugins(plugins))).toThrow(
        CLI_ERRORS.PLUGINS_UNKNOWN_ON_NATIVE_TYPESCRIPT(['other-plugin']),
      );
      expect(emit).not.toHaveBeenCalled();
    });

    describe('of Nest', () => {
      const typescript = { namespace: {}, createProgram: vi.fn() };

      beforeEach(() => {
        vi.mocked(getClassicTypeScript).mockReturnValue(typescript as any);
        vi.spyOn(redirect, 'supportsTypeScriptRedirect').mockReturnValue(true);
      });

      it.each([
        [['@nestjs/swagger']],
        [['@nestjs/swagger/plugin', { name: '@nestjs/graphql', options: {} }]],
      ])('run on TypeScript 7 alone: %j', (plugins) => {
        const nativeEmit = vi
          .spyOn(NativePluginEmitter.prototype, 'emit')
          .mockImplementation(
            () => new Map([[join(outDir, 'main.js'), { text: 'edited' }]]),
          );
        run(buildCompiler(), undefined, withPlugins(plugins));

        expect(typescriptLoader.load).not.toHaveBeenCalled();
        expect(pluginsLoader.load).toHaveBeenCalledWith(
          plugins,
          { pathToSource: join(dir, 'src') },
          typescript.namespace,
        );
        expect(nativeEmit).toHaveBeenCalledWith(
          snapshot,
          program.emitToString.mock.results[0].value.outputFiles,
        );
        expect(readFileSync(join(outDir, 'main.js'), 'utf8')).toBe('edited');
        expect(emit).not.toHaveBeenCalled();
      });

      it('run on TypeScript 6 next to another plugin, in any project', () => {
        const configuration = {
          ...withPlugins(['@nestjs/swagger']),
          projects: { api: { compilerOptions: { plugins: ['other-plugin'] } } },
        } as unknown as Required<Configuration>;
        run(buildCompiler(), undefined, configuration);

        expect(emit).toHaveBeenCalled();
      });

      it('run on TypeScript 6 if Node.js cannot redirect imports', () => {
        vi.mocked(redirect.supportsTypeScriptRedirect).mockReturnValue(false);
        run(buildCompiler(), undefined, withPlugins(['@nestjs/swagger']));

        expect(emit).toHaveBeenCalled();
      });

      it('name the Node.js version they need with TypeScript 7 alone', () => {
        vi.mocked(redirect.supportsTypeScriptRedirect).mockReturnValue(false);
        const compiler = buildCompiler();
        typescriptLoader.isNativeApiRequired.mockReturnValue(true);

        expect(() =>
          run(compiler, undefined, withPlugins(['@nestjs/swagger'])),
        ).toThrow(
          CLI_ERRORS.PLUGINS_REDIRECT_UNSUPPORTED(process.versions.node),
        );
      });
    });

    it('does not touch TypeScript 6 without plugins', () => {
      run(buildCompiler());

      expect(typescriptLoader.load).not.toHaveBeenCalled();
      expect(pluginsLoader.load).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
      expect(program.emitToString).toHaveBeenCalled();
    });

    it('still emits on a type error, unless "noEmitOnError" is set', () => {
      const diagnostics = { semantic: [{ code: 2322, category: ERROR }] };
      const plugins = withPlugins(['other-plugin']);
      run(
        buildCompiler({ diagnostics, options: { noEmitOnError: true } }),
        undefined,
        plugins,
      );
      expect(emit).not.toHaveBeenCalled();
      expect(existsSync(outDir)).toBe(false);

      run(buildCompiler({ diagnostics }), undefined, plugins);
      expect(existsSync(join(outDir, 'main.js'))).toBe(true);
      expect(exitSpy).toHaveBeenCalledTimes(2);
    });

    it('does not emit when the tsconfig itself has errors', () => {
      run(
        buildCompiler({
          diagnostics: { configParse: [{ code: 1005, category: ERROR }] },
        }),
        undefined,
        withPlugins(['other-plugin']),
      );

      expect(emit).not.toHaveBeenCalled();
    });

    it('fails when only TypeScript 6 cannot compile the project', () => {
      emitted.errors = { count: 2, text: 'TS6046' };
      const onSuccess = vi.fn();
      run(buildCompiler(), onSuccess, withPlugins(['other-plugin']));

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(MESSAGES.PLUGIN_EMIT_FAILED),
      );
      expect(console.error).toHaveBeenCalledWith('TS6046');
      expect(console.info).toHaveBeenCalledWith('Found 2 error(s).\n');
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(onSuccess).not.toHaveBeenCalled();
    });

    it('closes the session when a plugin fails to load', () => {
      const compiler = buildCompiler();
      pluginsLoader.load.mockImplementation(() => {
        throw new Error('plugin failed to load');
      });

      expect(() =>
        run(compiler, undefined, withPlugins(['other-plugin'])),
      ).toThrow('plugin failed to load');
      expect(typescriptLoader.closeNativeApi).toHaveBeenCalled();
    });
  });

  it('closes the session when opening the project throws', () => {
    const compiler = buildCompiler();
    api.createSnapshot.mockImplementation(() => {
      throw new Error('tsc server crashed');
    });

    expect(() => run(compiler)).toThrow('tsc server crashed');
    expect(typescriptLoader.closeNativeApi).toHaveBeenCalled();
  });

  it('disposes the snapshot and closes the session when emit throws', () => {
    const compiler = buildCompiler();
    program.emitToString.mockImplementation(() => {
      throw new Error('emit failed');
    });

    expect(() => run(compiler)).toThrow('emit failed');
    expect(snapshot.dispose).toHaveBeenCalled();
    expect(typescriptLoader.closeNativeApi).toHaveBeenCalled();
  });

  it('reports a missing project as a missing tsconfig', () => {
    const compiler = buildCompiler();
    snapshot.getConfiguredProject.mockReturnValue(undefined);

    expect(() => run(compiler)).toThrow(
      CLI_ERRORS.MISSING_TYPESCRIPT(join(dir, 'tsconfig.json')),
    );
  });
});
