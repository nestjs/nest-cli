import { red } from 'ansis';
import ora from 'ora';
import { resolve } from 'path';
import type * as ts from 'typescript';
import { TsConfigProvider } from '../helpers/tsconfig-provider.js';
import {
  checkAndEmit,
  getConfiguredProgram,
  reportDiagnostics,
} from '../native/native-check.js';
import { NativeWatchSession } from '../native/native-watch-session.js';
import { TypeScriptBinaryLoader } from '../typescript-loader.js';
import {
  INITIALIZING_TYPE_CHECKER,
  TSC_LOG_ERROR_PREFIX,
  TSC_NO_ERRORS_MESSAGE,
} from './constants.js';

export interface TypeCheckerHostRunOptions {
  watch?: boolean;
  silent?: boolean;
  onTypeCheck?: (program: ts.Program) => void;
  /** Called in watch mode when a check after the initial one reports errors. */
  onTypeCheckError?: (program: ts.Program) => void;
  onProgramInit?: (program: ts.Program) => boolean | void;
}

export class TypeCheckerHost {
  private readonly typescriptLoader = new TypeScriptBinaryLoader();
  private readonly tsConfigProvider = new TsConfigProvider(
    this.typescriptLoader,
  );

  public run(
    tsconfigPath: string | undefined,
    options: TypeCheckerHostRunOptions,
  ) {
    if (!tsconfigPath) {
      throw new Error(
        '"tsconfigPath" is required when "tsProgramRef" is not provided.',
      );
    }
    if (this.typescriptLoader.isNativeApiRequired()) {
      this.runNative(tsconfigPath, options);
      return;
    }
    const tsBinary = this.typescriptLoader.load();

    // Discarding stdin puts the terminal in raw mode, where Ctrl+C sends no
    // SIGINT; the spinner only wraps synchronous work, so it discards nothing.
    const spinner = ora({
      text: INITIALIZING_TYPE_CHECKER,
      discardStdin: false,
      isSilent: options.silent,
    });

    if (options.watch) {
      if (!options.silent) {
        console.log();
      }

      spinner.start();
      try {
        this.runInWatchMode(tsconfigPath, tsBinary, options);
        spinner.succeed();
      } catch (err) {
        spinner.fail();
        throw err;
      }
      return;
    }
    spinner.start();
    try {
      this.runOnce(tsconfigPath, tsBinary, options);
      spinner.succeed();
    } catch (err) {
      spinner.fail();
      throw err;
    }
  }

  /**
   * TypeScript 7 alone: type-checks through the native compiler. Callbacks
   * get no program, since plugins (its only consumer) cannot run then; see
   * `BaseCompiler.loadPlugins`.
   */
  private runNative(tsconfigPath: string, options: TypeCheckerHostRunOptions) {
    const configPath = resolve(process.cwd(), tsconfigPath);
    const onTypeCheck = () => options.onTypeCheck?.(undefined!);
    const spinner = ora({
      text: INITIALIZING_TYPE_CHECKER,
      discardStdin: false,
      isSilent: options.silent,
    });
    if (options.watch) {
      if (!options.silent) {
        console.log();
      }
      spinner.start();
      const session = new NativeWatchSession(this.typescriptLoader, {
        configPath,
        checkOnly: true,
        onSuccess: onTypeCheck,
      });
      // The first check runs synchronously and reports itself.
      spinner.stop();
      session.start();
      return;
    }
    spinner.start();
    let errorsCount = 0;
    try {
      const snapshot = this.typescriptLoader
        .loadNativeApi()
        .createSnapshot({ openProjects: [configPath] });
      try {
        const program = getConfiguredProgram(snapshot, configPath);
        const result = checkAndEmit(
          this.typescriptLoader,
          snapshot,
          configPath,
          false,
        );
        spinner.stop();
        errorsCount = reportDiagnostics(
          this.typescriptLoader,
          program,
          result,
          false,
        );
      } finally {
        snapshot.dispose();
      }
    } catch (err) {
      spinner.fail();
      throw err;
    } finally {
      this.typescriptLoader.closeNativeApi();
    }
    if (errorsCount > 0) {
      spinner.fail();
      throw new Error(`Found ${errorsCount} type error(s) during compilation.`);
    }
    spinner.succeed();
    onTypeCheck();
  }

  private runInWatchMode(
    tsconfigPath: string,
    tsBinary: typeof ts,
    options: TypeCheckerHostRunOptions,
  ) {
    const { options: tsOptions } =
      this.tsConfigProvider.getByConfigFilename(tsconfigPath);

    let builderProgram: ts.WatchOfConfigFile<ts.BuilderProgram> | undefined =
      undefined;
    let initialCompileNoErrors = false;

    const reportWatchStatusCallback = (diagnostic: ts.Diagnostic) => {
      if (diagnostic.messageText !== TSC_NO_ERRORS_MESSAGE) {
        if ((diagnostic.messageText as string)?.includes('Found')) {
          console.error(
            TSC_LOG_ERROR_PREFIX,
            red(diagnostic.messageText.toString()),
          );
          if (builderProgram) {
            options.onTypeCheckError?.(
              builderProgram.getProgram().getProgram(),
            );
          }
        }
        return;
      }
      if (!builderProgram) {
        initialCompileNoErrors = true;
        return;
      }
      const tsProgram = builderProgram.getProgram().getProgram();
      options.onTypeCheck?.(tsProgram);
    };

    const host = this.createWatchCompilerHost(
      tsBinary,
      tsconfigPath,
      tsOptions,
      reportWatchStatusCallback,
    );
    builderProgram = tsBinary.createWatchProgram(host);
    process.nextTick(() => {
      const tsProgram = builderProgram!.getProgram().getProgram();
      if (initialCompileNoErrors && options.onTypeCheck) {
        options.onTypeCheck(tsProgram);
      } else {
        options.onProgramInit?.(tsProgram);
      }
    });
  }

  private runOnce(
    tsconfigPath: string,
    tsBinary: typeof ts,
    options: TypeCheckerHostRunOptions,
  ) {
    const {
      options: tsOptions,
      fileNames,
      projectReferences,
    } = this.tsConfigProvider.getByConfigFilename(tsconfigPath);

    const createProgram =
      tsBinary.createIncrementalProgram ?? tsBinary.createProgram;

    let program = createProgram.call(tsBinary, {
      rootNames: fileNames,
      projectReferences,
      options: tsOptions,
    });

    let programRef = program.getProgram
      ? program.getProgram()
      : (program as any as ts.Program);

    if (options.onProgramInit) {
      const shouldRebuild = options.onProgramInit(programRef);
      const refreshed = this.tsConfigProvider.getByConfigFilename(tsconfigPath);
      if (
        shouldRebuild !== false ||
        refreshed.fileNames.length !== fileNames.length
      ) {
        program = createProgram.call(tsBinary, {
          rootNames: refreshed.fileNames,
          projectReferences: refreshed.projectReferences,
          options: refreshed.options,
        });
        programRef = program.getProgram
          ? program.getProgram()
          : (program as any as ts.Program);
      }
    }

    const diagnostics = tsBinary.getPreEmitDiagnostics(programRef);
    if (diagnostics.length > 0) {
      const formatDiagnosticsHost: ts.FormatDiagnosticsHost = {
        getCanonicalFileName: (path) => path,
        getCurrentDirectory: tsBinary.sys.getCurrentDirectory,
        getNewLine: () => tsBinary.sys.newLine,
      };

      const formattedDiagnostics =
        tsBinary.formatDiagnosticsWithColorAndContext(
          diagnostics,
          formatDiagnosticsHost,
        );

      console.log();
      console.log(formattedDiagnostics);
      throw new Error(
        `Found ${diagnostics.length} type error(s) during compilation.`,
      );
    }
    options.onTypeCheck?.(programRef);
  }

  private createWatchCompilerHost(
    tsBinary: typeof ts,
    tsConfigPath: string,
    options: ts.CompilerOptions,
    reportWatchStatusCallback: ts.WatchStatusReporter,
  ) {
    const origDiagnosticReporter = (tsBinary as any).createDiagnosticReporter(
      tsBinary.sys,
      true,
    );

    const tsOptions = {
      ...options,
      preserveWatchOutput: true,
      noEmit: true,
    };

    return tsBinary.createWatchCompilerHost(
      tsConfigPath,
      tsOptions,
      tsBinary.sys,
      undefined,
      origDiagnosticReporter,
      reportWatchStatusCallback,
    );
  }
}
