import { CLI_ERRORS, ERROR_PREFIX, MESSAGES } from '../../ui/index.js';
import {
  NativeCompilerOptions,
  NativeDiagnostic,
  NativeEmitOutput,
  NativeProgram,
  NativeSnapshot,
} from '../interfaces/native-typescript.interface.js';
import { TypeScriptBinaryLoader } from '../typescript-loader.js';
import type { IncrementalBuild } from './incremental-build.js';
import { createPathAliasRewriter } from './path-alias-rewriter.js';
import { NativePluginEmitter } from './native-plugin-emitter.js';
import type { PluginEmitter, PluginEmitResult } from './plugin-emitter.js';

/**
 * Checking and emitting a program on the native TypeScript compiler
 * (TypeScript 7.1+), shared by the `tsc` builder and the type checker of the
 * `swc` and `rspack` builders. Kept free of `BaseCompiler` so the type checker
 * can use it without an import cycle.
 */

export interface NativeCheckResult {
  diagnostics: NativeDiagnostic[];
  /**
   * Output path to text, with "paths" aliases rewritten. `undefined` when
   * nothing was emitted: an error in the tsconfig, `noEmit`, a check-only
   * run, or a skipped emit (`noEmitOnError`), which must not read as "every
   * source was deleted".
   */
  outputs?: Map<string, string>;
  /**
   * What only TypeScript 6 objects to when it emits for compiler plugins.
   * Left out when the native check already failed: usually the same problem.
   */
  emitErrors?: PluginEmitResult['errors'];
}

/** Outputs a module specifier can appear in. */
const CODE_OUTPUT = /\.(?:[cm]?js|jsx|d\.[cm]?ts)$/;

export function getConfiguredProgram(
  snapshot: NativeSnapshot,
  configPath: string,
): NativeProgram {
  const project = snapshot.getConfiguredProject(configPath);
  const program = project && snapshot.getProgram(project.id);
  if (!program) {
    throw new Error(CLI_ERRORS.MISSING_TYPESCRIPT(configPath));
  }
  return program;
}

/**
 * Collects every diagnostic the classic `getPreEmitDiagnostics` would and,
 * unless `emit` is false, emits the program in memory. `pluginEmitter` is set
 * when compiler plugins are configured. In watch mode, `incrementalBuild`
 * limits both to the files that need it.
 */
export function checkAndEmit(
  typescriptLoader: TypeScriptBinaryLoader,
  snapshot: NativeSnapshot,
  configPath: string,
  emit: boolean,
  pluginEmitter?: PluginEmitter | NativePluginEmitter,
  incrementalBuild?: IncrementalBuild,
): NativeCheckResult {
  const program = getConfiguredProgram(snapshot, configPath);
  const previous = incrementalBuild?.start(program);
  const configErrors = getConfigErrors(typescriptLoader, program);
  if (configErrors.length > 0) {
    // See `getConfigErrors`: emitting now would write next to the sources.
    return { diagnostics: configErrors };
  }
  const options = program.getCompilerOptions();
  const programDiagnostics = program.getProgramDiagnostics();
  const diagnostics = [
    ...(previous?.diagnostics ?? []),
    // Slow, as it checks the whole program. Watch mode does it afterwards,
    // unless an error has to prevent the emit.
    ...(previous && !options.noEmitOnError
      ? []
      : program.getGlobalDiagnostics()),
    ...getFileDiagnostics(program, options, previous?.outdated),
  ];
  const finish = (
    result?: Omit<NativeCheckResult, 'diagnostics'>,
  ): NativeCheckResult => {
    incrementalBuild?.finish({ diagnostics, outputs: result?.outputs });
    return {
      ...result,
      diagnostics: [...programDiagnostics, ...diagnostics],
    };
  };
  if (!emit || options.noEmit) {
    return finish();
  }
  const hasErrors =
    countErrors(typescriptLoader, [...programDiagnostics, ...diagnostics]) > 0;
  if (hasErrors && options.noEmitOnError) {
    // Not finished: these files still have to be emitted.
    return { diagnostics: [...programDiagnostics, ...diagnostics] };
  }
  if (pluginEmitter && !(pluginEmitter instanceof NativePluginEmitter)) {
    const { outputs, errors } = pluginEmitter.emit();
    return finish({ outputs, emitErrors: hasErrors ? undefined : errors });
  }
  const partialOutput =
    previous && emitFiles(program, options, previous.outdated);
  const output = partialOutput ?? program.emitToString();
  diagnostics.push(...output.diagnostics);
  // Also set when only the declarations of a file with an error are left out.
  if (output.emitSkipped && output.outputFiles.size === 0) {
    return { diagnostics: [...programDiagnostics, ...diagnostics] };
  }
  const outputFiles =
    pluginEmitter?.emit(snapshot, output.outputFiles) ?? output.outputFiles;
  const rewriteAliases = createPathAliasRewriter(options, () =>
    typescriptLoader.loadNativeScanner(),
  );
  const outputs = new Map(partialOutput && previous?.outputs);
  for (const [file, { text, sourceFileName }] of outputFiles) {
    outputs.set(
      file,
      rewriteAliases && sourceFileName && CODE_OUTPUT.test(file)
        ? rewriteAliases(text, sourceFileName)
        : text,
    );
  }
  return finish({ outputs });
}

/**
 * Same as `emitToString`, which cannot be limited to some of the files.
 * Returns `undefined` when a declaration has an error: `emitToString` leaves
 * that file out, this API does not.
 */
function emitFiles(
  program: NativeProgram,
  options: NativeCompilerOptions,
  files: readonly string[],
): NativeEmitOutput | undefined {
  // Another file can depend on a change only through a declaration file.
  const sources = files.filter((file) => !/\.d\.[cm]?ts$/.test(file));
  const results: NativeEmitOutput[] = [];
  if (!options.emitDeclarationOnly) {
    results.push(program.getJavaScriptEmit(sources));
  }
  if (options.declaration || options.composite) {
    const declarations = program.getDeclarationEmit(sources);
    if (declarations.diagnostics.length > 0) {
      return undefined;
    }
    results.push(declarations);
  }
  return {
    emitSkipped: false,
    diagnostics: results.flatMap((result) => result.diagnostics),
    outputFiles: new Map(results.flatMap((result) => [...result.outputFiles])),
  };
}

/**
 * Errors in the tsconfig itself, such as a missing brace. The native
 * compiler still builds a program then, but with none of the configured
 * options: no `outDir`, so an emit would write `.js` files into the source
 * folders. Callers report these and skip the emit.
 */
export function getConfigErrors(
  typescriptLoader: TypeScriptBinaryLoader,
  program: NativeProgram,
): NativeDiagnostic[] {
  const nativeTs = typescriptLoader.getNativeModule();
  return program
    .getConfigFileParsingDiagnostics()
    .filter(
      (diagnostic) => diagnostic.category === nativeTs.DiagnosticCategory.Error,
    );
}

/** Every diagnostic the classic `getPreEmitDiagnostics` would report. */
export function getPreEmitDiagnostics(
  program: NativeProgram,
  options: NativeCompilerOptions,
): NativeDiagnostic[] {
  return [
    ...program.getProgramDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...getFileDiagnostics(program, options),
  ];
}

/** Those in source files: in the given ones, or in all of them. */
export function getFileDiagnostics(
  program: NativeProgram,
  options: NativeCompilerOptions,
  files?: readonly string[],
): NativeDiagnostic[] {
  return [
    ...program.getSyntacticDiagnostics(files),
    ...program.getBindDiagnostics(files),
    ...program.getSemanticDiagnostics(files),
    // Only a problem when declarations are emitted.
    ...(options.declaration || options.composite
      ? program.getDeclarationDiagnostics(files)
      : []),
  ];
}

/**
 * Prints the diagnostics and returns how many are errors; warnings are
 * printed but do not count. `printSummary` adds the "Found N error(s)" line
 * the one-shot build prints; watch mode reports the count in its own status
 * line instead.
 */
export function reportDiagnostics(
  typescriptLoader: TypeScriptBinaryLoader,
  program: NativeProgram,
  result: NativeCheckResult,
  printSummary: boolean,
): number {
  const { emitErrors } = result;
  const nativeTs = typescriptLoader.getNativeModule();
  // Several phases can find the same error: bind and semantic, declaration
  // and emit.
  const diagnostics = nativeTs.sortAndDeduplicateDiagnostics(
    result.diagnostics,
  );
  if (diagnostics.length > 0) {
    console.error(
      nativeTs.formatDiagnosticsWithColorAndContext(diagnostics, {
        // The program's own directory is the one of its tsconfig. Terminals
        // only open paths that are relative to where the command runs.
        getCurrentDirectory: () => process.cwd(),
        getCanonicalFileName: (file) => program.getCanonicalFileName(file),
        getNewLine: () => program.getNewLine(),
      }),
    );
  }
  if (emitErrors) {
    console.error(`${ERROR_PREFIX} ${MESSAGES.PLUGIN_EMIT_FAILED}`);
    console.error(emitErrors.text);
  }
  const errorsCount =
    countErrors(typescriptLoader, diagnostics) + (emitErrors?.count ?? 0);
  if (printSummary && errorsCount > 0) {
    console.info(`Found ${errorsCount} error(s).` + program.getNewLine());
  }
  return errorsCount;
}

export function countErrors(
  typescriptLoader: TypeScriptBinaryLoader,
  diagnostics: readonly NativeDiagnostic[],
): number {
  const { DiagnosticCategory } = typescriptLoader.getNativeModule();
  return diagnostics.filter(
    ({ category }) => category === DiagnosticCategory.Error,
  ).length;
}
