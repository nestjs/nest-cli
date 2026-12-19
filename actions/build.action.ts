import { red } from 'ansis';
import { dirname, resolve } from 'path';
import { BuildCommandContext } from '../commands/index.js';
import { AssetsManager } from '../lib/compiler/assets-manager.js';
import { deleteOutDirIfEnabled } from '../lib/compiler/helpers/delete-out-dir.js';
import { getBuilder } from '../lib/compiler/helpers/get-builder.js';
import { getEffectiveRootDir } from '../lib/compiler/helpers/get-effective-root-dir.js';
import { getRspackConfigPath } from '../lib/compiler/helpers/get-rspack-config-path.js';
import { getTscConfigPath } from '../lib/compiler/helpers/get-tsc-config.path.js';
import { getValueOrDefault } from '../lib/compiler/helpers/get-value-or-default.js';
import { getWebpackConfigPath } from '../lib/compiler/helpers/get-webpack-config-path.js';
import {
  TsConfigProvider,
  TsConfigProviderOutput,
} from '../lib/compiler/helpers/tsconfig-provider.js';
import type { WatchRestartHooks } from '../lib/compiler/interfaces/watch-restart-hooks.interface.js';
import { PluginsLoader } from '../lib/compiler/plugins/plugins-loader.js';
import { TypeScriptBinaryLoader } from '../lib/compiler/typescript-loader.js';
import {
  CompilerOptions,
  Configuration,
  ConfigurationLoader,
  NestConfigurationLoader,
} from '../lib/configuration/index.js';
import {
  defaultOutDir,
  defaultRspackConfigFilename,
  defaultWebpackConfigFilename,
} from '../lib/configuration/defaults.js';
import { FileSystemReader } from '../lib/readers/index.js';
import { ERROR_PREFIX, INFO_PREFIX } from '../lib/ui/index.js';
import { loadBuilderConfig } from '../lib/utils/load-builder-config.js';
import type { RspackCompilerExtras } from '../lib/compiler/rspack-compiler.js';
import type { WebpackCompilerExtras } from '../lib/compiler/webpack-compiler.js';
import { AbstractAction } from './abstract.action.js';

export class BuildAction extends AbstractAction {
  protected readonly pluginsLoader = new PluginsLoader();
  protected readonly tsLoader = new TypeScriptBinaryLoader();
  protected readonly tsConfigProvider = new TsConfigProvider(this.tsLoader);
  protected readonly fileSystemReader = new FileSystemReader(process.cwd());
  protected readonly loader: ConfigurationLoader = new NestConfigurationLoader(
    this.fileSystemReader,
  );
  /**
   * Each app build owns its assets manager: `closeWatchers()` closes every
   * watcher it holds, so a manager shared across a `--parallel` run would let
   * the first app to finish tear down the watchers of apps still building.
   */
  protected createAssetsManager(): AssetsManager {
    return new AssetsManager();
  }

  public async handle(context: any) {
    const { apps, watch, watchAssets } = context as BuildCommandContext;
    try {
      await this.runBuild(apps, context, watch, watchAssets);
    } catch (err) {
      if (err instanceof Error) {
        console.error(`\n${ERROR_PREFIX} ${err.message}\n`);
      } else {
        console.error(`\n${red(err)}\n`);
      }
      process.exit(1);
    }
  }

  public async runBuild(
    apps: (string | undefined)[],
    options: Record<string, any>,
    watchMode: boolean,
    watchAssetsMode: boolean,
    isDebugEnabled = false,
    onSuccess?: () => void,
    onAssetChange = onSuccess,
    watchRestartHooks: WatchRestartHooks = {},
  ) {
    const configFileName = options.config as string | undefined;
    const configuration = await this.loader.load(configFileName);

    let appNames: (string | undefined)[];
    if (options.all) {
      appNames = [];
      if (configuration.projects) {
        appNames.push(...Object.keys(configuration.projects));
      }
    } else {
      appNames = apps;
    }

    if (appNames.length === 0) {
      appNames.push(undefined);
    }

    const appBuildContexts = appNames.map((appName) => {
      const hasCliBuilder = options.builder !== undefined;
      // A builder set on the project itself is more specific than a root
      // `webpack: true`, which projects otherwise inherit
      const projectCompilerOptions = appName
        ? configuration.projects?.[appName]?.compilerOptions
        : undefined;
      const hasProjectBuilder =
        projectCompilerOptions?.builder !== undefined &&
        projectCompilerOptions.webpack === undefined;
      const isWebpackEnabled =
        options.webpack === true ||
        (!hasCliBuilder &&
          !hasProjectBuilder &&
          getValueOrDefault<boolean>(
            configuration,
            'compilerOptions.webpack',
            appName,
            'webpack',
            options,
          ));
      const builder = isWebpackEnabled
        ? ({ type: 'webpack' } as const)
        : getBuilder(configuration, options, appName);
      const pathToTsconfig = getTscConfigPath(configuration, options, appName);
      const {
        exclude,
        options: tsOptions,
        fileNames: tsFileNames,
      } = this.tsConfigProvider.getByConfigFilename(pathToTsconfig);
      const rootDir =
        tsOptions.rootDir ??
        (builder.type === 'tsc' && tsOptions.composite
          ? dirname(resolve(pathToTsconfig))
          : undefined);
      return {
        appName,
        builder,
        pathToTsconfig,
        tsOptions,
        exclude,
        outDir: tsOptions.outDir || defaultOutDir,
        // A bundler writes one file, so its assets stay relative to the source root
        tsRootDir:
          builder.type === 'tsc' || builder.type === 'swc'
            ? getEffectiveRootDir(rootDir, tsFileNames)
            : undefined,
      };
    });

    // Every output directory is cleaned before any app starts emitting.
    // Cleaning inside the per-app build deletes output another app already
    // wrote whenever projects share an outDir (the default monorepo layout):
    // a race under `--parallel`, and deterministic clobbering under `--all`.
    for (const { appName, outDir, tsOptions } of appBuildContexts) {
      await deleteOutDirIfEnabled(configuration, appName, outDir, tsOptions);
    }

    this.warnOnIgnoredLibraryAssets(configuration, appNames);

    const buildApp = async ({
      appName,
      builder,
      pathToTsconfig,
      tsOptions,
      exclude,
      outDir,
      tsRootDir,
    }: (typeof appBuildContexts)[number]) => {
      const assetsManager = this.createAssetsManager();

      assetsManager.copyAssets(
        configuration,
        appName,
        outDir,
        watchAssetsMode,
        onAssetChange,
        tsRootDir,
      );

      const typeCheck = getValueOrDefault<boolean>(
        configuration,
        'compilerOptions.typeCheck',
        appName,
        'typeCheck',
        options,
      );
      if (typeCheck && builder.type !== 'swc' && builder.type !== 'rspack') {
        console.warn(
          INFO_PREFIX +
            ` "typeCheck" will not have any effect when "builder" is not "swc" or "rspack".`,
        );
      }

      const emitDeclarations = getValueOrDefault<boolean>(
        configuration,
        'compilerOptions.emitDeclarations',
        appName,
        'emitDeclarations',
        options,
      );
      if (emitDeclarations && builder.type !== 'swc') {
        console.warn(
          INFO_PREFIX +
            ` "emitDeclarations" will not have any effect when "builder" is not "swc".`,
        );
      }

      const bundleDependencies = getValueOrDefault<
        CompilerOptions['bundleDependencies']
      >(
        configuration,
        'compilerOptions.bundleDependencies',
        appName,
        'bundleDependencies',
        options,
      );
      if (bundleDependencies && builder.type !== 'rspack') {
        console.warn(
          INFO_PREFIX +
            ` "bundleDependencies" will not have any effect when "builder" is not "rspack".`,
        );
      }

      try {
        switch (builder.type) {
          case 'tsc':
            await this.runTsc(
              watchMode,
              options,
              configuration,
              pathToTsconfig,
              appName,
              onSuccess,
              assetsManager,
              watchRestartHooks,
            );
            break;
          case 'webpack':
            await this.runWebpack(
              configuration,
              appName,
              options,
              pathToTsconfig,
              isDebugEnabled,
              watchMode,
              onSuccess,
              assetsManager,
              watchRestartHooks,
            );
            break;
          case 'rspack':
            await this.runRspack(
              configuration,
              appName,
              options,
              pathToTsconfig,
              tsOptions,
              isDebugEnabled,
              watchMode,
              onSuccess,
              assetsManager,
              watchRestartHooks,
            );
            break;
          case 'swc':
            await this.runSwc(
              configuration,
              appName,
              pathToTsconfig,
              watchMode,
              options,
              tsOptions,
              exclude,
              emitDeclarations,
              onSuccess,
              assetsManager,
            );
            break;
        }
      } catch (err) {
        if (!watchMode && !watchAssetsMode) {
          await assetsManager.closeWatchers();
        }
        throw err;
      }
    };

    const parallel = options.parallel;
    try {
      if (parallel && appBuildContexts.length > 1) {
        // Coerce to a positive integer; fall back to unlimited for any
        // non-positive or non-finite value to guard against an infinite loop
        // when `i += concurrency` would never advance.
        const requested =
          typeof parallel === 'number' ? parallel : appBuildContexts.length;
        const concurrency =
          Number.isFinite(requested) && requested >= 1
            ? Math.floor(requested)
            : appBuildContexts.length;
        for (let i = 0; i < appBuildContexts.length; i += concurrency) {
          const chunk = appBuildContexts.slice(i, i + concurrency);
          const results = await Promise.allSettled(
            chunk.map((context) => buildApp(context)),
          );
          const firstFailure = results.find(
            (result): result is PromiseRejectedResult =>
              result.status === 'rejected',
          );
          if (firstFailure) {
            throw firstFailure.reason;
          }
        }
      } else {
        for (const context of appBuildContexts) {
          await buildApp(context);
        }
      }
    } finally {
      // `TsConfigProvider` opens the native API session to read the tsconfig;
      // builders other than `tsc` never use it afterwards, and `tsc` closes
      // it itself. Watch mode keeps the process alive, nothing to release.
      if (!watchMode) {
        this.tsLoader.closeNativeApi();
      }
    }
  }

  private async runSwc(
    configuration: Required<Configuration>,
    appName: string | undefined,
    pathToTsconfig: string,
    watchMode: boolean,
    options: Record<string, any>,
    tsOptions: TsConfigProviderOutput['options'],
    tsConfigExclude: string[],
    emitDeclarations: boolean,
    onSuccess: (() => void) | undefined,
    assetsManager: AssetsManager,
  ) {
    const { SwcCompiler } = await import('../lib/compiler/swc/swc-compiler.js');
    const swc = new SwcCompiler(this.pluginsLoader);
    const isSilent = !!options.silent;

    await swc.run(
      configuration,
      pathToTsconfig,
      appName,
      {
        watch: watchMode,
        typeCheck: getValueOrDefault<boolean>(
          configuration,
          'compilerOptions.typeCheck',
          appName,
          'typeCheck',
          options,
        ),
        emitDeclarations,
        tsOptions,
        tsConfigExclude,
        assetsManager,
        silent: isSilent,
      },
      onSuccess,
    );
  }

  private async runWebpack(
    configuration: Required<Configuration>,
    appName: string | undefined,
    options: Record<string, any>,
    pathToTsconfig: string,
    debug: boolean,
    watchMode: boolean,
    onSuccess: (() => void) | undefined,
    assetsManager: AssetsManager,
    watchRestartHooks: WatchRestartHooks = {},
  ) {
    const { WebpackCompiler } =
      await import('../lib/compiler/webpack-compiler.js');
    const webpackCompiler = new WebpackCompiler(this.pluginsLoader);

    const webpackPath =
      getWebpackConfigPath(configuration, options, appName) ??
      defaultWebpackConfigFilename;

    const webpackConfigFactoryOrConfig =
      await this.getWebpackConfigFactoryByPath(
        webpackPath,
        defaultWebpackConfigFilename,
      );

    return webpackCompiler.run(
      configuration,
      pathToTsconfig,
      appName,
      {
        options,
        webpackConfigFactoryOrConfig,
        debug,
        watchMode,
        assetsManager,
        ...watchRestartHooks,
      },
      onSuccess,
    );
  }

  private async runTsc(
    watchMode: boolean,
    options: Record<string, any>,
    configuration: Required<Configuration>,
    pathToTsconfig: string,
    appName: string | undefined,
    onSuccess: (() => void) | undefined,
    assetsManager: AssetsManager,
    watchRestartHooks: WatchRestartHooks = {},
  ) {
    if (this.tsLoader.isNativeApiRequired()) {
      return this.runNativeTsc(
        watchMode,
        options,
        configuration,
        pathToTsconfig,
        appName,
        onSuccess,
        assetsManager,
      );
    }
    if (watchMode) {
      const { WatchCompiler } =
        await import('../lib/compiler/watch-compiler.js');
      const watchCompiler = new WatchCompiler(
        this.pluginsLoader,
        this.tsConfigProvider,
        this.tsLoader,
      );
      watchCompiler.run(
        configuration,
        pathToTsconfig,
        appName,
        // Left undefined when the flag is absent so `WatchCompiler` can
        // fall through to the tsconfig 'preserveWatchOutput' option.
        {
          preserveWatchOutput: options.preserveWatchOutput,
          ...watchRestartHooks,
        },
        onSuccess,
      );
    } else {
      const { Compiler } = await import('../lib/compiler/compiler.js');
      const compiler = new Compiler(
        this.pluginsLoader,
        this.tsConfigProvider,
        this.tsLoader,
      );

      try {
        compiler.run(
          configuration,
          pathToTsconfig,
          appName,
          undefined,
          onSuccess,
        );
      } finally {
        await assetsManager.closeWatchers();
      }
    }
  }

  /**
   * `tsc` builder on the native TypeScript compiler (TypeScript 7.1+), which
   * ships no classic compiler API but exposes `typescript/sync`.
   */
  private async runNativeTsc(
    watchMode: boolean,
    options: Record<string, any>,
    configuration: Required<Configuration>,
    pathToTsconfig: string,
    appName: string | undefined,
    onSuccess: (() => void) | undefined,
    assetsManager: AssetsManager,
  ) {
    if (watchMode) {
      const { NativeWatchCompiler } =
        await import('../lib/compiler/native/native-watch-compiler.js');
      const watchCompiler = new NativeWatchCompiler(
        this.pluginsLoader,
        this.tsConfigProvider,
        this.tsLoader,
      );
      await watchCompiler.run(
        configuration,
        pathToTsconfig,
        appName,
        // Left undefined when the flag is absent so the compiler can fall
        // through to the tsconfig 'preserveWatchOutput' option.
        { preserveWatchOutput: options.preserveWatchOutput },
        onSuccess,
      );
      return;
    }
    const { NativeCompiler } =
      await import('../lib/compiler/native/native-compiler.js');
    const compiler = new NativeCompiler(
      this.pluginsLoader,
      this.tsConfigProvider,
      this.tsLoader,
    );
    compiler.run(configuration, pathToTsconfig, appName, undefined, onSuccess);
    await assetsManager.closeWatchers();
  }

  private async getWebpackConfigFactoryByPath(
    webpackPath: string,
    defaultPath: string,
  ): Promise<WebpackCompilerExtras['webpackConfigFactoryOrConfig']> {
    return loadBuilderConfig(webpackPath, defaultPath);
  }

  private async runRspack(
    configuration: Required<Configuration>,
    appName: string | undefined,
    options: Record<string, any>,
    pathToTsconfig: string,
    tsOptions: TsConfigProviderOutput['options'],
    debug: boolean,
    watchMode: boolean,
    onSuccess: (() => void) | undefined,
    assetsManager: AssetsManager,
    watchRestartHooks: WatchRestartHooks = {},
  ) {
    const { RspackCompiler } =
      await import('../lib/compiler/rspack-compiler.js');
    const rspackCompiler = new RspackCompiler(this.pluginsLoader);

    const rspackPath =
      getRspackConfigPath(configuration, options, appName) ??
      defaultRspackConfigFilename;

    const rspackConfigFactoryOrConfig = await this.getRspackConfigFactoryByPath(
      rspackPath,
      defaultRspackConfigFilename,
    );

    return rspackCompiler.run(
      configuration,
      pathToTsconfig,
      appName,
      {
        options,
        rspackConfigFactoryOrConfig,
        debug,
        watchMode,
        tsOptions,
        assetsManager,
        ...watchRestartHooks,
      },
      onSuccess,
    );
  }

  private async getRspackConfigFactoryByPath(
    rspackPath: string,
    defaultPath: string,
  ): Promise<RspackCompilerExtras['rspackConfigFactoryOrConfig']> {
    return loadBuilderConfig(rspackPath, defaultPath);
  }

  private warnOnIgnoredLibraryAssets(
    configuration: Required<Configuration>,
    appNames: (string | undefined)[],
  ) {
    if (!configuration.projects) {
      return;
    }

    // A library whose assets any of the apps being built opts into via
    // `includeLibraryAssets` *is* copied, so warning about it would be wrong.
    const includedLibraries = new Set<string>();
    for (const appName of appNames) {
      const included =
        getValueOrDefault<string[]>(
          configuration,
          'compilerOptions.includeLibraryAssets',
          appName,
        ) || [];
      for (const libraryName of included) {
        includedLibraries.add(libraryName);
      }
    }

    for (const [projectName, project] of Object.entries(
      configuration.projects,
    )) {
      if (
        appNames.includes(projectName) ||
        includedLibraries.has(projectName)
      ) {
        continue;
      }
      if (
        project.type === 'library' &&
        project.compilerOptions?.assets?.length
      ) {
        console.warn(
          INFO_PREFIX +
            ` Assets configured for library "${projectName}" will not be copied during application build.` +
            ` Add it to "compilerOptions.includeLibraryAssets" or build the library separately.`,
        );
      }
    }
  }
}
