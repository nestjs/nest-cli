import { CLI_ERRORS, ERROR_PREFIX, MESSAGES } from '../../ui/index.js';
import {
  NativeCompilerOptions,
  NativeDiagnostic,
  NativeProgram,
  NativeSnapshot,
} from '../interfaces/native-typescript.interface.js';
import { TypeScriptBinaryLoader } from '../typescript-loader.js';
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
 * when compiler plugins are configured.
 */
export function checkAndEmit(
  typescriptLoader: TypeScriptBinaryLoader,
  snapshot: NativeSnapshot,
  configPath: string,
  emit: boolean,
  pluginEmitter?: PluginEmitter | NativePluginEmitter,
): NativeCheckResult {
  const program = getConfiguredProgram(snapshot, configPath);
  const configErrors = getConfigErrors(typescriptLoader, program);
  if (configErrors.length > 0) {
    // See `getConfigErrors`: emitting now would write next to the sources.
    return { diagnostics: configErrors };
  }
  const options = program.getCompilerOptions();
  const diagnostics = getPreEmitDiagnostics(program, options);
  if (!emit || options.noEmit) {
    return { diagnostics };
  }
  if (pluginEmitter && !(pluginEmitter instanceof NativePluginEmitter)) {
    const hasErrors = countErrors(typescriptLoader, diagnostics) > 0;
    if (hasErrors && options.noEmitOnError) {
      return { diagnostics };
    }
    const { outputs, errors } = pluginEmitter.emit();
    return { diagnostics, outputs, emitErrors: hasErrors ? undefined : errors };
  }
  const output = program.emitToString();
  diagnostics.push(...output.diagnostics);
  if (output.emitSkipped) {
    return { diagnostics };
  }
  const outputFiles =
    pluginEmitter?.emit(snapshot, output.outputFiles) ?? output.outputFiles;
  const rewriteAliases = createPathAliasRewriter(options, () =>
    typescriptLoader.loadNativeScanner(),
  );
  const outputs = new Map<string, string>();
  for (const [file, { text, sourceFileName }] of outputFiles) {
    outputs.set(
      file,
      rewriteAliases && sourceFileName && CODE_OUTPUT.test(file)
        ? rewriteAliases(text, sourceFileName)
        : text,
    );
  }
  return { diagnostics, outputs };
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

/**
 * Every diagnostic the classic `getPreEmitDiagnostics` would report (program
 * covers the compiler options; declaration only when declarations are
 * emitted).
 */
export function getPreEmitDiagnostics(
  program: NativeProgram,
  options: NativeCompilerOptions,
): NativeDiagnostic[] {
  return [
    ...program.getProgramDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getBindDiagnostics(),
    ...program.getSemanticDiagnostics(),
    ...(options.declaration || options.composite
      ? program.getDeclarationDiagnostics()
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

function countErrors(
  typescriptLoader: TypeScriptBinaryLoader,
  diagnostics: readonly NativeDiagnostic[],
): number {
  const { DiagnosticCategory } = typescriptLoader.getNativeModule();
  return diagnostics.filter(
    ({ category }) => category === DiagnosticCategory.Error,
  ).length;
}
