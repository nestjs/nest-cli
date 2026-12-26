import { mkdirSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { Configuration } from '../../configuration/index.js';
import {
  checkAndEmit,
  getConfiguredProgram,
  reportDiagnostics,
} from './native-check.js';
import { NativeCompilerBase } from './native-compiler-base.js';

/**
 * One-shot `nest build` on the native TypeScript compiler (TypeScript 7.1+).
 * Counterpart of `Compiler` (classic API).
 */
export class NativeCompiler extends NativeCompilerBase {
  public run(
    configuration: Required<Configuration>,
    tsConfigPath: string,
    appName: string | undefined,
    _extras: unknown,
    onSuccess?: () => void,
  ) {
    let errorsCount = 0;
    // The API session (a `tsc` server process) may already have been opened
    // by `TsConfigProvider` before this method runs, so it is closed on every
    // path, including the ones that throw before a program exists.
    try {
      const pluginEmitter = this.createPluginEmitter(
        configuration,
        tsConfigPath,
        appName,
      );

      // The session parses the tsconfig itself: options the classic parser
      // produced (TypeScript 6 next to 7) must not reach the native compiler.
      const configPath = resolve(process.cwd(), tsConfigPath);
      const snapshot = this.typescriptLoader
        .loadNativeApi()
        .createSnapshot({ openProjects: [configPath] });
      try {
        const program = getConfiguredProgram(snapshot, configPath);
        const result = checkAndEmit(
          this.typescriptLoader,
          snapshot,
          configPath,
          true,
          pluginEmitter,
        );
        for (const [file, text] of result.outputs ?? []) {
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, text);
        }
        errorsCount = reportDiagnostics(
          this.typescriptLoader,
          program,
          result,
          true,
        );
      } finally {
        snapshot.dispose();
      }
    } finally {
      this.typescriptLoader.closeNativeApi();
    }

    if (errorsCount) {
      process.exit(1);
    } else if (onSuccess) {
      onSuccess();
    }
  }
}
