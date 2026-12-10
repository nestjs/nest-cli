import { cyan } from 'ansis';
import { spawnSync } from 'child_process';
import { readFileSync } from 'fs';
import { stat } from 'fs/promises';
import {
  parse as parseJsonc,
  printParseErrorCode,
  type ParseError,
} from 'jsonc-parser';
import { minimatch } from 'minimatch';
import { createRequire } from 'module';
import * as path from 'path';
import { isAbsolute, join, posix, relative } from 'path';
import { Configuration } from '../../configuration/index.js';
import { ERROR_PREFIX } from '../../ui/index.js';
import { AssetsManager } from '../assets-manager.js';
import { BaseCompiler } from '../base-compiler.js';
import { swcDefaultsFactory } from '../defaults/swc-defaults.js';
import { getValueOrDefault } from '../helpers/get-value-or-default.js';
import type { TsConfigProviderOutput } from '../helpers/tsconfig-provider.js';
import { PluginsLoader } from '../plugins/plugins-loader.js';
import { watchDirectoryRecursively } from '../watchers/recursive-directory-watcher.js';
import { SWC_LOG_PREFIX } from './constants.js';

const require = createRequire(import.meta.url);
const DECLARATION_ERROR =
  'Failed to emit declaration files. Please ensure "declaration" is enabled in your tsconfig.';

export type SwcCompilerExtras = {
  watch: boolean;
  typeCheck: boolean;
  emitDeclarations: boolean;
  assetsManager: AssetsManager;
  tsOptions: TsConfigProviderOutput['options'];
  tsConfigExclude: string[];
  silent?: boolean;
};

export class SwcCompiler extends BaseCompiler {
  constructor(pluginsLoader: PluginsLoader) {
    super(pluginsLoader);
  }

  public async run(
    configuration: Required<Configuration>,
    tsConfigPath: string,
    appName: string | undefined,
    extras: SwcCompilerExtras,
    onSuccess?: () => void,
  ) {
    const swcOptions = swcDefaultsFactory(
      extras.tsOptions,
      configuration,
      extras.tsConfigExclude,
      appName,
    );
    const swcrcFilePath = getValueOrDefault<string | undefined>(
      configuration,
      'compilerOptions.builder.options.swcrcPath',
      appName,
    );

    if (extras.watch) {
      if (extras.typeCheck) {
        this.runTypeChecker(configuration, tsConfigPath, appName, extras);
      }
      await this.runSwc(swcOptions, extras, swcrcFilePath);

      if (
        extras.emitDeclarations &&
        !this.emitDeclarations(tsConfigPath, this.isSilent(extras))
      ) {
        console.error(`${ERROR_PREFIX} ${DECLARATION_ERROR}`);
      }

      if (onSuccess) {
        onSuccess();

        const debounceTime = 150;
        const callback = this.debounce(onSuccess, debounceTime);
        void this.watchFilesInOutDir(swcOptions, callback);
      }
    } else {
      if (extras.typeCheck) {
        await this.runTypeChecker(configuration, tsConfigPath, appName, extras);
      }
      await this.runSwc(swcOptions, extras, swcrcFilePath);

      if (
        extras.emitDeclarations &&
        !this.emitDeclarations(tsConfigPath, this.isSilent(extras))
      ) {
        throw new Error(DECLARATION_ERROR);
      }

      if (onSuccess) {
        onSuccess();
      }

      await extras.assetsManager?.closeWatchers();
    }
  }

  private emitDeclarations(tsConfigPath: string, silent = false) {
    if (!silent) {
      process.nextTick(() =>
        console.log(SWC_LOG_PREFIX, cyan('Emitting declaration files...')),
      );
    }

    const cwd = process.cwd();
    const tscPath = require.resolve('typescript/bin/tsc', {
      paths: [cwd, ...(require.resolve.paths('typescript') ?? [])],
    });
    const result = spawnSync(
      process.execPath,
      [tscPath, '--emitDeclarationOnly', '-p', tsConfigPath],
      { cwd, stdio: 'inherit' },
    );

    // tsc exits with status 2 when it reports diagnostics and still emits files.
    return result.status === 0 || result.status === 2;
  }

  private async runSwc(
    options: ReturnType<typeof swcDefaultsFactory>,
    extras: SwcCompilerExtras,
    swcrcFilePath?: string,
  ) {
    if (this.shouldLogSwcStatus(extras)) {
      process.nextTick(() => console.log(SWC_LOG_PREFIX, cyan('Running...')));
    }

    const swcCli = this.loadSwcCliBinary();
    const swcRcFile = await this.getSwcRcFileContentIfExists(swcrcFilePath);
    const swcOptions = this.deepMerge(options.swcOptions, swcRcFile);

    if (swcOptions?.jsc?.baseUrl && !isAbsolute(swcOptions?.jsc?.baseUrl)) {
      // jsc.baseUrl should be resolved by the caller, if it's passed as an object.
      // https://github.com/swc-project/swc/pull/7827
      const rootDir = process.cwd();
      swcOptions.jsc.baseUrl = path.join(rootDir, swcOptions.jsc.baseUrl);
    }

    const swcCliOpts = {
      ...options,
      swcOptions,
      cliOptions: {
        ...options.cliOptions,
        // Keeps "@swc/cli" from printing its own success and "Watching for
        // file changes." messages; compilation failures are still reported.
        quiet: options.cliOptions?.quiet || this.isSilent(extras),
        watch: extras.watch,
      },
    };

    if (extras.watch) {
      // This is required since SWC no longer supports auto-compiling of newly added files in watch mode.
      // We need to watch the source directory and trigger SWC compilation manually.
      await this.watchFilesInSrcDir(options, async (file) => {
        // Transpile newly added file (one-shot: inheriting "watch" here would
        // register one more permanent @swc/cli watcher per added file, and each
        // async invocation constructs a Piscina pool that is never destroyed)
        try {
          await swcCli.default({
            ...swcCliOpts,
            cliOptions: {
              ...swcCliOpts.cliOptions,
              filenames: [file],
              watch: false,
              sync: true,
            },
          });
        } catch {
          // Outside of watch mode "@swc/cli" rejects when a file fails to
          // compile, after having reported the failure itself. Swallow it so
          // that adding a file that does not compile yet does not tear down
          // the watch process.
        }
      });
    }
    await swcCli.default(swcCliOpts);
  }

  private shouldLogSwcStatus(extras: SwcCompilerExtras): boolean {
    return !this.isSilent(extras);
  }

  private loadSwcCliBinary() {
    try {
      return require('@swc/cli/lib/swc/dir');
    } catch {
      console.error(
        ERROR_PREFIX +
          ' Failed to load "@swc/cli" and/or "@swc/core" required packages. Please, make sure to install them as development dependencies.',
      );
      process.exit(1);
    }
  }

  private getSwcRcFileContentIfExists(swcrcFilePath?: string) {
    const isCustomPath = swcrcFilePath !== undefined;
    const resolvedPath = join(process.cwd(), swcrcFilePath ?? '.swcrc');

    let content: string;
    try {
      content = readFileSync(resolvedPath, 'utf8');
    } catch (err) {
      // Only treat ENOENT on the default `.swcrc` as "no user overrides to
      // merge". Any other read error (EACCES, EISDIR, …) or a missing
      // user-specified `swcrcPath` is a fatal misconfiguration.
      const isMissing = (err as NodeJS.ErrnoException)?.code === 'ENOENT';
      if (isCustomPath || !isMissing) {
        console.error(
          ERROR_PREFIX +
            ` Failed to load "${swcrcFilePath ?? '.swcrc'}". Please, check if the file exists and is readable.`,
        );
        process.exit(1);
      }
      return {};
    }

    // SWC strips a leading UTF-8 BOM before parsing
    // (`s.trim_start_matches('\u{feff}')`), so match that here — otherwise
    // `jsonc-parser` fails with `InvalidSymbol` on files SWC accepts.
    const stripped = content.replace(/^﻿/, '');

    // .swcrc is JSON-with-comments in SWC itself, which uses jsonc_parser
    // with `allow_comments` + `allow_trailing_commas` enabled (see swc's
    // `parse_swcrc` in crates/swc/src/lib.rs). Match that here so we don't
    // silently reject a valid `.swcrc` that carries `//` / `/* */` comments
    // or a trailing comma.
    const errors: ParseError[] = [];
    const parsed = parseJsonc(stripped, errors, { allowTrailingComma: true });
    if (errors.length > 0) {
      const first = errors[0];
      const before = stripped.slice(0, first.offset).split('\n');
      const position = `${before.length}:${before[before.length - 1].length + 1}`;
      console.error(
        ERROR_PREFIX +
          ` Failed to parse "${swcrcFilePath ?? '.swcrc'}": ` +
          `${printParseErrorCode(first.error)} at ${position}. ` +
          `The file must be valid JSON with comments (JSONC).`,
      );
      process.exit(1);
    }
    return parsed ?? {};
  }

  private deepMerge<T>(target: T, source: T): T {
    if (
      typeof target !== 'object' ||
      target === null ||
      typeof source !== 'object' ||
      source === null
    ) {
      return source;
    }

    if (Array.isArray(target) && Array.isArray(source)) {
      return source.reduce((acc, value, index) => {
        acc[index] = this.deepMerge(target[index], value);
        return acc;
      }, target);
    }

    const merged = { ...target };
    for (const key in source) {
      if (Object.hasOwn(source, key)) {
        if (key in target) {
          merged[key] = this.deepMerge(target[key], source[key]);
        } else {
          merged[key] = source[key];
        }
      }
    }
    return merged;
  }

  private debounce(callback: () => void, wait: number) {
    let timeout: NodeJS.Timeout;
    return () => {
      clearTimeout(timeout);
      timeout = setTimeout(callback, wait);
    };
  }

  private async watchFilesInSrcDir(
    options: ReturnType<typeof swcDefaultsFactory>,
    onFileAdded: (file: string) => Promise<unknown>,
  ) {
    const srcDir = options.cliOptions?.filenames?.[0];
    const isDirectory = await stat(srcDir)
      .then((stats) => stats.isDirectory())
      .catch(() => false);

    if (!srcDir || !isDirectory) {
      // Skip watching if source directory is not a default "src" folder
      // or any other specified directory
      return;
    }
    const extensions = options.cliOptions?.extensions ?? ['.ts'];
    await watchDirectoryRecursively(srcDir, {
      extensions,
      onAdd: async (file) => {
        if (this.isIgnoredBySwc(file, options.cliOptions?.ignore)) {
          return;
        }

        await onFileAdded(file);
      },
    });
  }

  private isIgnoredBySwc(
    file: string,
    ignore: string[] = [],
    cwd = process.cwd(),
  ): boolean {
    if (!ignore.length) {
      return false;
    }

    const relativeFile = isAbsolute(file) ? relative(cwd, file) : file;
    const normalizedFile = this.normalizeSwcIgnorePath(relativeFile);
    return ignore.some((pattern) => {
      const normalizedPattern = this.normalizeSwcIgnorePath(pattern);

      return [normalizedPattern, posix.join(normalizedPattern, '**')].some(
        (pattern) => minimatch(normalizedFile, pattern),
      );
    });
  }

  private normalizeSwcIgnorePath(value: string): string {
    return posix.normalize(value.replace(/\\/g, '/'));
  }

  private async watchFilesInOutDir(
    options: ReturnType<typeof swcDefaultsFactory>,
    onChange: () => void,
  ) {
    const dir = isAbsolute(options.cliOptions.outDir!)
      ? options.cliOptions.outDir!
      : join(process.cwd(), options.cliOptions.outDir!);
    await watchDirectoryRecursively(dir, {
      extensions: ['.js', '.mjs'],
      onAdd: onChange,
      onChange: onChange,
    });
  }
}
