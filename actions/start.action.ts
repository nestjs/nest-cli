import { red } from 'ansis';
import { ChildProcess, spawn, SpawnOptions } from 'child_process';
import * as chokidar from 'chokidar';
import * as fs from 'fs';
import { constants } from 'os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { StartCommandContext } from '../commands/index.js';
import { getBuilder } from '../lib/compiler/helpers/get-builder.js';
import { getEffectiveRootDir } from '../lib/compiler/helpers/get-effective-root-dir.js';
import { getTscConfigPath } from '../lib/compiler/helpers/get-tsc-config.path.js';
import { getValueOrDefault } from '../lib/compiler/helpers/get-value-or-default.js';
import type { WatchRestartHooks } from '../lib/compiler/interfaces/watch-restart-hooks.interface.js';
import {
  defaultConfiguration,
  defaultOutDir,
  maxRestartDelay,
} from '../lib/configuration/defaults.js';
import { ERROR_PREFIX, INFO_PREFIX } from '../lib/ui/index.js';
import { treeKillSync as killProcessSync } from '../lib/utils/tree-kill.js';
import { assertNonArray } from '../lib/utils/type-assertions.js';
import { BuildAction } from './build.action.js';

const ENV_CHANGE_RESTART_DEBOUNCE_MS = 150;

/** Env files already reported missing, so watch-mode restarts say it once. */
const reportedMissingEnvFiles = new Set<string>();

/**
 * Whether an `--env-file` can be handed to Node. Node exits on a missing one,
 * and `.env` is git-ignored: a project whose start script loads it would not
 * start at all on a fresh clone or in CI, where the variables come from the
 * environment instead. So a missing file is skipped, with a notice.
 */
const envFileExists = (envFilePath: string): boolean => {
  if (fs.existsSync(envFilePath)) {
    return true;
  }
  if (!reportedMissingEnvFiles.has(envFilePath)) {
    reportedMissingEnvFiles.add(envFilePath);
    console.info(
      `${INFO_PREFIX} ${envFilePath} not found - starting without it.`,
    );
  }
  return false;
};

/**
 * Quotes an argument for cmd.exe, the shell on Windows. Inside the quotes, a
 * backslash stays literal unless a quote follows it, as programs split their
 * command line (CommandLineToArgvW). Then cmd.exe's special characters, the
 * quotes too, are escaped with `^`, so that a quote in the value doesn't end
 * the quoting and `%NAME%` isn't expanded. cmd.exe ends a command at a line
 * break, so a line break is still passed as `\n`.
 */
function quoteWindowsArgument(arg: string): string {
  const quoted = arg
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\*)$/, '$1$1');
  return `"${quoted}"`.replace(/[()%!^"<>&|]/g, '^$&');
}

export class StartAction extends BuildAction {
  public async handle(context: StartCommandContext) {
    try {
      const configFileName = context.config;
      const configuration = await this.loader.load(configFileName);
      const appName = context.app;

      const pathToTsconfig = getTscConfigPath(configuration, context, appName);

      const isWatchEnabled = !!context.watch;
      const isWatchAssetsEnabled = !!context.watchAssets;
      const debugFlag = context.debug;
      assertNonArray(debugFlag);

      const binaryToRun = getValueOrDefault(
        configuration,
        'exec',
        appName,
        'exec',
        context,
        defaultConfiguration.exec,
      );

      const { options: tsOptions, fileNames } =
        this.tsConfigProvider.getByConfigFilename(pathToTsconfig);
      const outDir = tsOptions.outDir || defaultOutDir;
      const tsRootDir =
        getBuilder(configuration, context, appName).type === 'tsc'
          ? getEffectiveRootDir(
              tsOptions.rootDir ??
                (tsOptions.composite
                  ? dirname(resolve(pathToTsconfig))
                  : undefined),
              fileNames,
            )
          : undefined;
      const entryFile = getValueOrDefault(
        configuration,
        'entryFile',
        appName,
        'entryFile',
        context,
        defaultConfiguration.entryFile,
      );
      const sourceRoot = getValueOrDefault(
        configuration,
        'sourceRoot',
        appName,
        'sourceRoot',
        context,
        defaultConfiguration.sourceRoot,
      );

      const useShell = !!context.shell;
      const envFile = context.envFile ?? [];
      const restartDelay = getValueOrDefault<number>(
        configuration,
        'compilerOptions.restartDelay',
        appName,
        'restartDelay',
        context,
        0,
      );
      if (
        typeof restartDelay !== 'number' ||
        !Number.isFinite(restartDelay) ||
        restartDelay < 0 ||
        restartDelay > maxRestartDelay
      ) {
        throw new Error(
          `Invalid "restartDelay" option: ${JSON.stringify(restartDelay)}. Expected a number of milliseconds from 0 to ${maxRestartDelay}.`,
        );
      }

      const onSuccess = this.createOnSuccessHook(
        entryFile,
        sourceRoot,
        debugFlag,
        outDir,
        binaryToRun,
        {
          shell: useShell,
          envFile,
          watch: isWatchEnabled,
          restartDelay,
          tsRootDir,
        },
      );

      await this.runBuild(
        appName ? [appName] : [],
        context,
        isWatchEnabled,
        isWatchAssetsEnabled,
        !!debugFlag,
        onSuccess,
        () => onSuccess('asset'),
        onSuccess.restartHooks,
      );
    } catch (err) {
      if (err instanceof Error) {
        console.error(`\n${ERROR_PREFIX} ${err.message}\n`);
      } else {
        console.error(`\n${red(err)}\n`);
      }
      // A failed build (e.g. SWC type-check errors, which now reject instead of
      // exiting the process themselves) must not report success to the caller.
      process.exit(1);
    }
  }

  private createOnSuccessHook(
    entryFile: string,
    sourceRoot: string,
    debugFlag: boolean | string | undefined,
    outDirName: string,
    binaryToRun: string,
    options: {
      shell: boolean;
      envFile?: string[];
      watch?: boolean;
      restartDelay?: number;
      tsRootDir?: string;
    },
  ) {
    let childProcessRef: ChildProcess | undefined;
    let shuttingDown = false;
    const envWatchers: chokidar.FSWatcher[] = [];
    let envRestartTimer: NodeJS.Timeout | undefined;
    let pendingRestartTimer: NodeJS.Timeout | undefined;
    let restartImmediately = false;
    const cancelPendingRestart = () => {
      clearTimeout(pendingRestartTimer);
      pendingRestartTimer = undefined;
    };
    const killChildProcess = (
      child: ChildProcess | undefined,
      signal?: NodeJS.Signals,
    ) => {
      if (child?.pid !== undefined) {
        killProcessSync(child.pid, signal);
      }
    };

    process.on('exit', () => killChildProcess(childProcessRef));

    const signalHandler = (signal: NodeJS.Signals) => {
      shuttingDown = true;
      clearTimeout(envRestartTimer);
      clearTimeout(pendingRestartTimer);
      envWatchers.forEach((watcher) => void watcher.close());
      if (childProcessRef) {
        // Forward the signal to the child so async shutdown hooks
        // (onModuleDestroy, beforeApplicationShutdown, onApplicationShutdown)
        // can run to completion. The CLI parent will exit when the child
        // exits, see the child's exit handler below.
        //
        // Signal the whole tree, as Ctrl+C in a terminal does: with a shell,
        // the child can be a `/bin/sh` that runs the app as its own child
        // (dash on Debian and Ubuntu does), and the shell does not pass the
        // signal on. treeKillSync force-kills on Windows, where Ctrl+C
        // reaches every process attached to the console anyway.
        if (process.platform === 'win32') {
          childProcessRef.kill(signal);
        } else {
          killChildProcess(childProcessRef, signal);
        }
      } else {
        process.exit();
      }
    };
    process.on('SIGINT', signalHandler);
    process.on('SIGTERM', signalHandler);

    const startChildProcess = () => {
      childProcessRef = this.spawnChildProcess(
        entryFile,
        sourceRoot,
        debugFlag,
        outDirName,
        binaryToRun,
        {
          shell: options.shell,
          envFile: options.envFile,
          tsRootDir: options.tsRootDir,
        },
      );
      childProcessRef.on('exit', (code, signal) => {
        // An app killed by a signal has no exit code: report it as a shell does
        process.exitCode =
          code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1);
        childProcessRef = undefined;
        // Exit explicitly when shutting down; in watch/cluster mode the
        // file watcher keeps the event loop alive and would otherwise
        // require a second Ctrl+C to exit.
        if (shuttingDown) {
          process.exit(code ?? 0);
        } else if (options.watch) {
          this.reportAppExit(code, signal);
        }
      });
    };

    const onSuccess = (source: 'build' | 'asset' = 'build') => {
      if (shuttingDown) {
        return;
      }

      cancelPendingRestart();
      // Wait for rebuilds to settle only when there is a running app to
      // disrupt: the first start, a start after the app has exited and a
      // restart the user asked for (`rs`) happen straight away.
      if (options.restartDelay && childProcessRef && !restartImmediately) {
        console.log(
          `${INFO_PREFIX} Restarting the application in ${options.restartDelay} ms unless more changes come in...`,
        );
        pendingRestartTimer = setTimeout(() => {
          pendingRestartTimer = undefined;
          restart(source);
        }, options.restartDelay);
        return;
      }
      restartImmediately = false;
      restart(source);
    };

    const restart = (source: 'build' | 'asset') => {
      if (shuttingDown) {
        return;
      }

      clearTimeout(envRestartTimer);
      if (
        source === 'build' &&
        envWatchers.length === 0 &&
        options.watch &&
        options.envFile?.length
      ) {
        const scheduleRestart = () => {
          clearTimeout(envRestartTimer);
          envRestartTimer = setTimeout(
            onSuccess,
            ENV_CHANGE_RESTART_DEBOUNCE_MS,
          );
        };
        // A separate watcher keeps tracking each file after deletion and
        // recreation, even when the files are in different directories.
        for (const path of new Set(options.envFile)) {
          const watcher = chokidar.watch(path, { ignoreInitial: true });
          watcher.on('all', scheduleRestart);
          watcher.on('error', (error) => {
            console.error(`${ERROR_PREFIX} Error watching ${path}: ${error}`);
          });
          envWatchers.push(watcher);
        }
      }

      if (childProcessRef) {
        childProcessRef.removeAllListeners('exit');
        childProcessRef.on('exit', (code) => {
          if (shuttingDown) {
            childProcessRef = undefined;
            process.exit(code ?? 0);
            return;
          }
          startChildProcess();
        });

        (childProcessRef.stdin as NodeJS.ReadableStream | null)?.pause?.();
        killChildProcess(childProcessRef);
      } else {
        startChildProcess();
      }
    };
    const restartHooks: WatchRestartHooks = {
      // A rebuild that starts or fails leaves no clean build to restart onto:
      // the next successful build schedules the restart again.
      onBuildInvalidated: cancelPendingRestart,
      onManualRestart: () => {
        restartImmediately = true;
      },
    };
    return Object.assign(onSuccess, { restartHooks });
  }

  /**
   * In watch mode the file watcher keeps the CLI running after the application
   * exits on its own, so without this line an app that exited before printing
   * anything looks exactly like one that is still starting.
   */
  private reportAppExit(code: number | null, signal: NodeJS.Signals | null) {
    const reason = signal
      ? `was terminated by ${signal}`
      : `exited with code ${code}`;
    const message = `The application ${reason}. Waiting for file changes before restarting...`;
    if (code === 0) {
      console.log(`\n${INFO_PREFIX} ${message}\n`);
    } else {
      console.error(`\n${ERROR_PREFIX} ${message}\n`);
    }
  }

  private spawnChildProcess(
    entryFile: string,
    sourceRoot: string,
    debug: boolean | string | undefined,
    outDirName: string,
    binaryToRun: string,
    options: {
      shell: boolean;
      envFile?: string[];
      tsRootDir?: string;
    },
  ) {
    const sourceEntry = join(sourceRoot, entryFile);
    const outputCandidates = [join(outDirName, sourceEntry)];
    if (options.tsRootDir) {
      const emittedEntry = relative(options.tsRootDir, resolve(sourceEntry));
      if (
        !isAbsolute(emittedEntry) &&
        emittedEntry !== '..' &&
        !emittedEntry.startsWith(`..${sep}`)
      ) {
        // Tried last: an earlier build may have left an entry file here.
        outputCandidates.push(join(outDirName, emittedEntry));
      }
    }
    let outputFilePath =
      outputCandidates.find((candidate) => fs.existsSync(`${candidate}.js`)) ??
      join(outDirName, entryFile);

    let childProcessArgs: string[] = [];
    const argsStartIndex = process.argv.indexOf('--');
    if (argsStartIndex >= 0) {
      // Prevents the need for users to double escape strings
      // i.e. I can run the more natural
      //   nest start -- '{"foo": "bar"}'
      // instead of
      //   nest start -- '\'{"foo": "bar"}\''
      childProcessArgs = process.argv.slice(argsStartIndex + 1);
      if (options.shell) {
        // POSIX double quotes preserve literal whitespace but still require
        // escaping shell expansion characters, quotes and backslashes.
        childProcessArgs = childProcessArgs.map((arg) =>
          process.platform === 'win32'
            ? quoteWindowsArgument(arg)
            : `"${arg.replace(/["\\$`]/g, '\\$&')}"`,
        );
      }
    }
    if (options.shell && outputFilePath.indexOf(' ') >= 0) {
      outputFilePath = `"${outputFilePath}"`;
    }

    const processArgs = [outputFilePath, ...childProcessArgs];
    if (debug) {
      const inspectFlag =
        typeof debug === 'string' ? `--inspect=${debug}` : '--inspect';
      processArgs.unshift(inspectFlag);
    }

    if (options.envFile && options.envFile.length > 0) {
      const envFileNodeArgs = options.envFile
        .filter(envFileExists)
        // Same as the output path: a shell splits a path with a space in two
        .map((envFilePath) =>
          options.shell && /\s/.test(envFilePath)
            ? `--env-file="${envFilePath}"`
            : `--env-file=${envFilePath}`,
        );
      processArgs.unshift(...envFileNodeArgs);
    }

    processArgs.unshift('--enable-source-maps');

    const spawnOptions: SpawnOptions = {
      stdio: 'inherit',
      shell: options.shell,
    };

    if (options.shell) {
      const command = [binaryToRun, ...processArgs].join(' ');
      return spawn(command, spawnOptions);
    }

    return spawn(binaryToRun, processArgs, spawnOptions);
  }
}
