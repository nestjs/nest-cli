import * as ts from 'typescript';
import { tsconfigPathsBeforeHookFactory } from '../hooks/tsconfig-paths.hook.js';
import { NativeFileNotifications } from '../interfaces/native-typescript.interface.js';
import { MultiNestCompilerPlugins } from '../plugins/plugins-loader.js';

const DECLARATION = /\.d\.[cm]?ts(\.map)?$/;

export interface PluginEmitResult {
  /**
   * Every output of the program (not only the ones that were just emitted),
   * or `undefined` when TypeScript 6 cannot compile the project.
   */
  outputs?: Map<string, string>;
  /** Problems only TypeScript 6 has with the project, ready to print. */
  errors?: { count: number; text: string };
}

/**
 * Emits a project whose `nest-cli.json` lists compiler plugins.
 *
 * Plugins are transformers of the classic compiler, and TypeScript 7 runs
 * none. So TypeScript 7 type-checks the project and TypeScript 6 only emits
 * it: `noCheck` skips the type check, while plugins can still ask the type
 * checker about the nodes they visit. The output is the one the classic
 * `tsc` builder produces.
 *
 * Repeated calls to `emit()` are incremental: TypeScript's builder program
 * re-emits the files a change affects, not just the changed one, because the
 * metadata a plugin writes for a file depends on the types it imports.
 */
export class PluginEmitter {
  private builder?: ts.EmitAndSemanticDiagnosticsBuilderProgram;
  private readonly sourceFiles = new Map<string, ts.SourceFile>();
  /** Outputs by source file, to drop those of a source that is gone. */
  private readonly outputs = new Map<string, Map<string, string>>();
  private resolutionsChanged = false;

  constructor(
    private readonly tsBinary: typeof ts,
    private readonly configPath: string,
    private readonly plugins: MultiNestCompilerPlugins,
  ) {}

  /** Forgets what is known about the changed files, or about every file. */
  public invalidate(changes?: NativeFileNotifications) {
    const changed = [...(changes?.changed ?? [])];
    const createdOrDeleted = [
      ...(changes?.created ?? []),
      ...(changes?.deleted ?? []),
    ];
    const files = [...changed, ...createdOrDeleted];
    // A tsconfig (or one it extends, under any name) changes the options, a
    // package.json the module format of every file next to it.
    if (
      !changes ||
      changes.invalidateAll ||
      files.some((file) => file.endsWith('.json'))
    ) {
      this.builder = undefined;
      this.sourceFiles.clear();
      this.outputs.clear();
      return;
    }
    files.forEach((file) => this.sourceFiles.delete(this.toKey(file)));
    this.resolutionsChanged ||= createdOrDeleted.length > 0;
  }

  public emit(): PluginEmitResult {
    const { options, fileNames, projectReferences, errors } =
      this.parseConfig();
    if (errors.length > 0) {
      return { errors: this.formatErrors(errors) };
    }

    this.builder = this.tsBinary.createEmitAndSemanticDiagnosticsBuilderProgram(
      fileNames,
      options,
      this.createHost(options),
      this.builder,
      [],
      projectReferences,
    );
    this.resolutionsChanged = false;
    const program = this.builder.getProgram();

    // Syntax newer than TypeScript 6: emitting would write broken code.
    const syntaxErrors = program.getSyntacticDiagnostics();
    if (syntaxErrors.length > 0) {
      return { errors: this.formatErrors(syntaxErrors) };
    }

    const isRebuild = this.outputs.size > 0;
    const emitted = new Set<string>();
    const changedTypes = new Set<string>();
    const writeFile: ts.WriteFileCallback = (file, text, bom, _, sources) => {
      const source = sources?.[0]?.fileName ?? file;
      const outputs = this.outputs.get(source) ?? new Map<string, string>();
      if (!DECLARATION.test(file)) {
        emitted.add(source);
      } else if (outputs.get(file) !== text) {
        changedTypes.add(source);
      }
      outputs.set(file, bom ? `\uFEFF${text}` : text);
      this.outputs.set(source, outputs);
    };
    const transformers = this.createTransformers(program, options);
    const diagnostics = [
      ...this.builder.emit(
        undefined,
        writeFile,
        undefined,
        undefined,
        transformers,
      ).diagnostics,
    ];

    if (isRebuild && options.isolatedModules) {
      const changed = options.declaration ? changedTypes : new Set(emitted);
      for (const file of this.findDependents(program, changed, emitted)) {
        diagnostics.push(
          ...program.emit(file, writeFile, undefined, undefined, transformers)
            .diagnostics,
        );
      }
    }

    const outputs = new Map<string, string>();
    for (const [source, files] of this.outputs) {
      if (!program.getSourceFile(source)) {
        this.outputs.delete(source);
        continue;
      }
      files.forEach((text, file) => outputs.set(file, text));
    }
    return { outputs, errors: this.formatErrors(diagnostics) };
  }

  /**
   * With `isolatedModules` the builder re-emits the JavaScript of changed
   * files only, since it never depends on another file. What plugins add to
   * it does: the metadata of a DTO names the enum it imports.
   */
  private findDependents(
    program: ts.Program,
    changed: ReadonlySet<string>,
    emitted: ReadonlySet<string>,
  ): ts.SourceFile[] {
    if (changed.size === 0) {
      return [];
    }
    return program
      .getSourceFiles()
      .filter(
        (file) =>
          !file.isDeclarationFile &&
          !emitted.has(file.fileName) &&
          this.builder!.getAllDependencies(file).some((dependency) =>
            changed.has(dependency),
          ),
      );
  }

  private createTransformers(
    program: ts.Program,
    options: ts.CompilerOptions,
  ): ts.CustomTransformers {
    const paths = tsconfigPathsBeforeHookFactory(options, this.tsBinary);
    const { beforeHooks, afterHooks, afterDeclarationsHooks } = this.plugins;
    return {
      before: [paths, ...beforeHooks.map((hook) => hook(program))],
      after: afterHooks.map((hook) => hook(program)),
      afterDeclarations: [
        paths,
        ...afterDeclarationsHooks.map((hook) => hook(program)),
      ],
    } as ts.CustomTransformers;
  }

  private parseConfig() {
    const errors: ts.Diagnostic[] = [];
    // Parsed by TypeScript 6 itself: options parsed by the native compiler
    // must not reach it.
    const parsed = this.tsBinary.getParsedCommandLineOfConfigFile(
      this.configPath,
      undefined,
      {
        ...this.tsBinary.sys,
        onUnRecoverableConfigFileDiagnostic: (diagnostic) =>
          errors.push(diagnostic),
      },
    );
    errors.push(
      ...(parsed?.errors ?? []).filter(
        ({ category }) => category === this.tsBinary.DiagnosticCategory.Error,
      ),
    );
    const options: ts.CompilerOptions = {
      ...parsed?.options,
      noCheck: true,
      // Decided by the native type check, see `checkAndEmit`.
      noEmitOnError: false,
      // `composite` implies declarations, and would write a build info file
      // that claims TypeScript 6 has checked the project.
      declaration: parsed?.options.declaration ?? parsed?.options.composite,
      composite: false,
      incremental: false,
    };
    delete options.tsBuildInfoFile;
    return {
      options,
      fileNames: parsed?.fileNames ?? [],
      projectReferences: parsed?.projectReferences,
      errors,
    };
  }

  /** Reads each source file once, until `invalidate()` drops it. */
  private createHost(options: ts.CompilerOptions): ts.CompilerHost {
    const host = this.tsBinary.createIncrementalCompilerHost(options);
    const readSourceFile = host.getSourceFile;
    host.getSourceFile = (fileName, target, onError, shouldCreate) => {
      const key = this.toKey(fileName);
      const cached = this.sourceFiles.get(key);
      if (cached && !shouldCreate) {
        return cached;
      }
      const file = readSourceFile(fileName, target, onError, shouldCreate);
      if (file) {
        this.sourceFiles.set(key, file);
      }
      return file;
    };
    // An unchanged file keeps its resolved imports, which a file that was
    // added or removed can change.
    const { resolutionsChanged } = this;
    host.hasInvalidatedResolutions = () => resolutionsChanged;
    return host;
  }

  private formatErrors(
    diagnostics: readonly ts.Diagnostic[],
  ): PluginEmitResult['errors'] {
    if (diagnostics.length === 0) {
      return undefined;
    }
    const { sys } = this.tsBinary;
    return {
      count: diagnostics.length,
      text: this.tsBinary.formatDiagnosticsWithColorAndContext(diagnostics, {
        getCanonicalFileName: (path) => path,
        getCurrentDirectory: sys.getCurrentDirectory,
        getNewLine: () => sys.newLine,
      }),
    };
  }

  private toKey(file: string): string {
    const path = file.replace(/\\/g, '/');
    return this.tsBinary.sys.useCaseSensitiveFileNames
      ? path
      : path.toLowerCase();
  }
}
