import * as ts from 'typescript';
import { Configuration } from '../configuration/index.js';
import { CLI_ERRORS } from '../ui/errors.js';
import { BaseCompiler } from './base-compiler.js';
import { getValueOrDefault } from './helpers/get-value-or-default.js';
import {
  displayManualRestartTip,
  listenForManualRestart,
} from './helpers/manual-restart.js';
import { TsConfigProvider } from './helpers/tsconfig-provider.js';
import { tsconfigPathsBeforeHookFactory } from './hooks/tsconfig-paths.hook.js';
import type { WatchRestartHooks } from './interfaces/watch-restart-hooks.interface.js';
import {
  MultiNestCompilerPlugins,
  PluginsLoader,
} from './plugins/plugins-loader.js';
import { TypeScriptBinaryLoader } from './typescript-loader.js';

type TypescriptWatchCompilerExtras = {
  /**
   * If `undefined`, the value of 'preserveWatchOutput' option from tsconfig
   * file will be used instead.
   */
  preserveWatchOutput: boolean | undefined;
} & WatchRestartHooks;

export class WatchCompiler extends BaseCompiler<TypescriptWatchCompilerExtras> {
  constructor(
    pluginsLoader: PluginsLoader,
    private readonly tsConfigProvider: TsConfigProvider,
    private readonly typescriptLoader: TypeScriptBinaryLoader,
  ) {
    super(pluginsLoader);
  }

  public run(
    configuration: Required<Configuration>,
    tsConfigPath: string,
    appName: string | undefined,
    extras: TypescriptWatchCompilerExtras,
    onSuccess?: () => void,
  ) {
    const tsBin = this.typescriptLoader.load();
    const configPath = tsBin.findConfigFile(
      process.cwd(),
      tsBin.sys.fileExists,
      tsConfigPath,
    );
    if (!configPath) {
      throw new Error(CLI_ERRORS.MISSING_TYPESCRIPT(tsConfigPath));
    }
    const { options, projectReferences } =
      this.tsConfigProvider.getByConfigFilename(tsConfigPath);

    const createProgram = tsBin.createEmitAndSemanticDiagnosticsBuilderProgram;
    const origDiagnosticReporter = (tsBin as any).createDiagnosticReporter(
      tsBin.sys,
      true,
    );
    const origWatchStatusReporter = (tsBin as any).createWatchStatusReporter(
      tsBin.sys,
      true,
    );
    const host = tsBin.createWatchCompilerHost(
      configPath,
      {
        ...options,
        preserveWatchOutput:
          extras.preserveWatchOutput ?? options.preserveWatchOutput,
      },
      tsBin.sys,
      createProgram,
      this.createDiagnosticReporter(origDiagnosticReporter),
      this.createWatchStatusChanged(
        origWatchStatusReporter,
        onSuccess,
        extras.onBuildInvalidated,
      ),
    );

    const manualRestart = getValueOrDefault(
      configuration,
      'compilerOptions.manualRestart',
      appName,
    );

    const plugins = this.loadPlugins(configuration, tsConfigPath, appName);
    this.overrideCreateProgramFn(
      host,
      manualRestart,
      projectReferences,
      plugins,
    );

    const closeWatchProgram = this.startWatchProgram(tsBin, host);

    if (manualRestart) {
      listenForManualRestart(() => {
        extras.onManualRestart?.();
        closeWatchProgram();
        this.run(configuration, tsConfigPath, appName, extras, onSuccess);
      });
    }
  }

  /**
   * Starts a watch program and returns a function that closes it.
   *
   * TypeScript's `close()` does not cancel an update that is already scheduled,
   * and running that update brings the closed program back.
   * See https://github.com/microsoft/TypeScript/issues/64450
   */
  private startWatchProgram(
    tsBin: typeof ts,
    host: ts.WatchCompilerHostOfConfigFile<ts.EmitAndSemanticDiagnosticsBuilderProgram>,
  ): () => void {
    let isClosed = false;

    const origSetTimeout = host.setTimeout;
    if (origSetTimeout) {
      host.setTimeout = (callback, ms, ...args) =>
        origSetTimeout.call(
          host,
          (...callbackArgs: any[]) => {
            if (!isClosed) {
              callback(...callbackArgs);
            }
          },
          ms,
          ...args,
        );
    }

    const watchProgram = tsBin.createWatchProgram(host);
    return () => {
      isClosed = true;
      watchProgram.close();
    };
  }

  private overrideCreateProgramFn(
    host: ts.WatchCompilerHostOfConfigFile<ts.EmitAndSemanticDiagnosticsBuilderProgram>,
    manualRestart: any,
    projectReferences: readonly ts.ProjectReference[] | undefined,
    plugins: MultiNestCompilerPlugins,
  ) {
    const origCreateProgram = host.createProgram;
    (host as any).createProgram = (
      rootNames: ReadonlyArray<string>,
      options: ts.CompilerOptions | undefined,
      host: ts.CompilerHost,
      oldProgram: ts.EmitAndSemanticDiagnosticsBuilderProgram,
    ) => {
      if (manualRestart) {
        displayManualRestartTip();
      }

      const tsconfigPathsPlugin = options
        ? tsconfigPathsBeforeHookFactory(options)
        : null;
      const program = origCreateProgram(
        rootNames,
        options,
        host,
        oldProgram,
        // A new array on each call, not `undefined`: after a tsconfig change
        // that leaves the program as it was, TypeScript would then reuse the
        // old builder and never report the end of the compilation. Empty, since
        // tsconfig parsing errors are not reported by `nest build` either.
        [],
        projectReferences,
      );
      const origProgramEmit = program.emit;
      program.emit = (
        targetSourceFile?: ts.SourceFile,
        writeFile?: ts.WriteFileCallback,
        cancellationToken?: ts.CancellationToken,
        emitOnlyDtsFiles?: boolean,
        customTransformers?: ts.CustomTransformers,
      ) => {
        let transforms = customTransformers;
        transforms = typeof transforms !== 'object' ? {} : transforms;

        const before = plugins.beforeHooks.map((hook) =>
          hook(program.getProgram()),
        );
        const after = plugins.afterHooks.map((hook) =>
          hook(program.getProgram()),
        );
        const afterDeclarations = plugins.afterDeclarationsHooks.map((hook) =>
          hook(program.getProgram()),
        );
        if (tsconfigPathsPlugin) {
          before.unshift(tsconfigPathsPlugin);
          afterDeclarations.unshift(tsconfigPathsPlugin);
        }

        transforms.before = before.concat(transforms.before || []);
        transforms.after = after.concat(transforms.after || []);
        transforms.afterDeclarations = afterDeclarations.concat(
          transforms.afterDeclarations || [],
        );

        return origProgramEmit(
          targetSourceFile,
          writeFile,
          cancellationToken,
          emitOnlyDtsFiles,
          transforms,
        );
      };
      return program as any;
    };
  }

  private createDiagnosticReporter(
    diagnosticReporter: (diagnostic: ts.Diagnostic, ...args: any[]) => any,
  ) {
    return function (this: any, diagnostic: ts.Diagnostic, ...args: any[]) {
      return diagnosticReporter.call(this, diagnostic, ...args);
    };
  }

  private createWatchStatusChanged(
    watchStatusReporter: (diagnostic: ts.Diagnostic, ...args: any[]) => any,
    onSuccess?: () => void,
    onBuildInvalidated?: () => void,
  ) {
    return function (this: any, diagnostic: ts.Diagnostic, ...args: any[]) {
      // Report the status first, so whatever the hooks print comes after it
      const result = watchStatusReporter.call(this, diagnostic, ...args);
      const messageText = diagnostic && diagnostic.messageText;
      const noErrorsMessage = 'Found 0 errors';
      if (
        messageText &&
        (messageText as string).includes &&
        (messageText as string).includes(noErrorsMessage)
      ) {
        onSuccess?.();
      } else {
        // Any other status is a compilation starting or one that found
        // errors: neither leaves a clean build to restart the app from.
        onBuildInvalidated?.();
      }
      return result;
    };
  }
}
