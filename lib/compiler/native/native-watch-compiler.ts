import { dirname, resolve } from 'path';
import { Configuration } from '../../configuration/index.js';
import { getValueOrDefault } from '../helpers/get-value-or-default.js';
import type { WatchRestartHooks } from '../interfaces/watch-restart-hooks.interface.js';
import { NativeCompilerBase } from './native-compiler-base.js';
import { NativeWatchSession } from './native-watch-session.js';

export type NativeWatchCompilerExtras = {
  /**
   * If `undefined`, the value of 'preserveWatchOutput' option from tsconfig
   * file will be used instead.
   */
  preserveWatchOutput: boolean | undefined;
} & WatchRestartHooks;

/**
 * `nest build --watch` / `nest start --watch` with the `tsc` builder on the
 * native TypeScript compiler (TypeScript 7.1+). Counterpart of
 * `WatchCompiler` (classic API); the watching itself is `NativeWatchSession`.
 */
export class NativeWatchCompiler extends NativeCompilerBase<NativeWatchCompilerExtras> {
  private session?: NativeWatchSession;

  public run(
    configuration: Required<Configuration>,
    tsConfigPath: string,
    appName: string | undefined,
    extras: NativeWatchCompilerExtras,
    onSuccess?: () => void,
  ) {
    const pluginEmitter = this.createPluginEmitter(
      configuration,
      tsConfigPath,
      appName,
    );
    const { options } = this.tsConfigProvider.getByConfigFilename(tsConfigPath);
    const configPath = resolve(process.cwd(), tsConfigPath);

    this.session = new NativeWatchSession(this.typescriptLoader, {
      ...extras,
      configPath,
      pluginEmitter,
      outDir: options.outDir
        ? resolve(dirname(configPath), options.outDir)
        : undefined,
      preserveWatchOutput:
        extras.preserveWatchOutput ??
        (options.preserveWatchOutput as boolean | undefined),
      manualRestart: !!getValueOrDefault(
        configuration,
        'compilerOptions.manualRestart',
        appName,
      ),
      onSuccess,
    });
    this.session.start();
  }

  /** Stops watching and releases the compiler session. Safe to call twice. */
  public close() {
    this.session?.close();
  }
}
