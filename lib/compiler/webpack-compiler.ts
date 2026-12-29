import { existsSync } from 'fs';
import { createRequire } from 'module';
import { resolve } from 'path';
import { Configuration } from '../configuration/index.js';
import { INFO_PREFIX } from '../ui/index.js';
import { isEsmProject } from '../utils/is-esm-project.js';
import { AssetsManager } from './assets-manager.js';
import { BaseCompiler } from './base-compiler.js';
import { TypeScriptBinaryLoader } from './typescript-loader.js';
import {
  getWebpackInstallCommand,
  webpackDefaultsFactory,
} from './defaults/webpack-defaults.js';
import {
  BundlerCallbackCompletion,
  createBundlerAfterCallback,
} from './helpers/bundler-callback.js';
import { getValueOrDefault } from './helpers/get-value-or-default.js';
import type { WatchRestartHooks } from './interfaces/watch-restart-hooks.interface.js';
import { PluginsLoader } from './plugins/plugins-loader.js';
import { NativeWebpackPlugins } from './webpack/native-webpack-plugins.js';
import type * as ts from 'typescript';
import type webpack from 'webpack';

const WEBPACK_DEPRECATION_MSG =
  'The webpack compiler is deprecated and will be removed in a future major version. ' +
  'Please migrate to rspack (--builder rspack). ' +
  'See https://docs.nestjs.com/cli/usages#build for details.';

const require = createRequire(import.meta.url);

function loadWebpack(): typeof webpack {
  try {
    return require('webpack');
  } catch {
    throw new Error(
      'webpack is not installed. To use the webpack compiler, install the required packages:\n\n' +
        `  ${getWebpackInstallCommand()}\n`,
    );
  }
}

/** Each major version of ts-loader supports one of the compiler APIs only. */
function assertTsLoaderVersion(isNative: boolean) {
  let version: string;
  try {
    // From where webpack looks for it.
    ({ version } = require(
      require.resolve('ts-loader/package.json', { paths: [process.cwd()] }),
    ));
  } catch {
    // Reported once webpack needs it, unless the project does not use it.
    return;
  }
  const isNativeLoader = Number(version.split('.')[0]) >= 10;
  if (isNativeLoader !== isNative) {
    throw new Error(
      `ts-loader ${version} does not work with TypeScript ${isNative ? '7' : '6'}. Please install the right version:\n\n` +
        `  npm install --save-dev ts-loader@${isNative ? '10' : '9'}\n`,
    );
  }
}

export type WebpackConfigFactory = (
  config: webpack.Configuration,
  webpackRef: typeof webpack,
) => webpack.Configuration;

export type WebpackConfigFactoryOrConfig =
  WebpackConfigFactory | webpack.Configuration;

export type WebpackCompilerExtras = WatchRestartHooks & {
  options: Record<string, any>;
  assetsManager: AssetsManager;
  webpackConfigFactoryOrConfig:
    WebpackConfigFactoryOrConfig | WebpackConfigFactoryOrConfig[];
  debug?: boolean;
  watchMode?: boolean;
  tsOptions?: ts.CompilerOptions;
};

export class WebpackCompiler extends BaseCompiler<WebpackCompilerExtras> {
  constructor(pluginsLoader: PluginsLoader) {
    super(pluginsLoader);
  }

  public run(
    configuration: Required<Configuration>,
    tsConfigPath: string,
    appName: string | undefined,
    extras: WebpackCompilerExtras,
    onSuccess?: () => void,
  ) {
    const cwd = process.cwd();
    const configPath = resolve(cwd, tsConfigPath!);
    if (!existsSync(configPath)) {
      throw new Error(
        `Could not find TypeScript configuration file "${tsConfigPath!}".`,
      );
    }

    const typescriptLoader = new TypeScriptBinaryLoader();
    const isNative = typescriptLoader.isNativeApiRequired();
    if (!isNative) {
      typescriptLoader.load();
    }
    assertTsLoaderVersion(isNative);

    const plugins = this.loadPlugins(configuration, tsConfigPath, appName);
    const pathToSource = this.getPathToSource(
      configuration,
      tsConfigPath,
      appName,
    );

    const entryFile = getValueOrDefault<string>(
      configuration,
      'entryFile',
      appName,
      'entryFile',
      extras.options,
    );
    const entryFileRoot =
      getValueOrDefault<string>(configuration, 'root', appName) || '';

    if (isEsmProject()) {
      throw new Error(
        'The webpack compiler does not support ESM projects ("type": "module" in package.json). ' +
          'Please use rspack instead by setting "builder": "rspack" in your nest-cli.json compilerOptions, ' +
          'or use --builder rspack on the command line.',
      );
    }

    console.warn(`\n${INFO_PREFIX} ${WEBPACK_DEPRECATION_MSG}\n`);

    const defaultOptions = webpackDefaultsFactory(
      pathToSource,
      entryFileRoot,
      entryFile,
      extras.debug ?? false,
      configPath,
      plugins,
      extras.tsOptions,
      isNative
        ? {
            plugins:
              plugins.beforeHooks.length > 0
                ? new NativeWebpackPlugins(
                    typescriptLoader,
                    configPath,
                    plugins,
                  )
                : undefined,
          }
        : undefined,
    );

    const wp = loadWebpack();

    let compiler: webpack.Compiler | webpack.MultiCompiler;
    let watchOptions:
      Parameters<typeof webpack.MultiCompiler.prototype.watch>[0] | undefined;
    let watch: boolean | undefined;

    if (Array.isArray(extras.webpackConfigFactoryOrConfig)) {
      const webpackConfigurations = extras.webpackConfigFactoryOrConfig.map(
        (configOrFactory) => {
          const unwrappedConfig =
            typeof configOrFactory !== 'function'
              ? configOrFactory
              : configOrFactory(defaultOptions, wp);
          return {
            ...defaultOptions,
            mode: extras.watchMode ? 'development' : defaultOptions.mode,
            ...unwrappedConfig,
          };
        },
      );
      compiler = wp(webpackConfigurations);
      watchOptions = webpackConfigurations.map(
        (config) => config.watchOptions || {},
      );
      watch = webpackConfigurations.some((config) => config.watch);
    } else {
      const projectWebpackOptions =
        typeof extras.webpackConfigFactoryOrConfig !== 'function'
          ? extras.webpackConfigFactoryOrConfig
          : extras.webpackConfigFactoryOrConfig(defaultOptions, wp);
      const webpackConfiguration = {
        ...defaultOptions,
        mode: extras.watchMode ? 'development' : defaultOptions.mode,
        ...projectWebpackOptions,
      };
      compiler = wp(webpackConfiguration);
      watchOptions = webpackConfiguration.watchOptions;
      watch = webpackConfiguration.watch;
    }

    if (extras.watchMode || watch) {
      const afterCallback = this.createAfterCallback(
        onSuccess,
        extras.assetsManager,
        extras.watchMode ?? false,
        watch,
        undefined,
        extras.onBuildInvalidated,
      );
      compiler.hooks.watchRun.tapAsync('Rebuild info', (params, callback) => {
        extras.onBuildInvalidated?.();
        console.log(`\n${INFO_PREFIX} Webpack is building your sources...\n`);
        callback();
      });
      compiler.watch(watchOptions! || {}, afterCallback);
    } else {
      return new Promise<void>((resolve, reject) => {
        const afterCallback = this.createAfterCallback(
          onSuccess,
          extras.assetsManager,
          extras.watchMode ?? false,
          watch,
          { resolve, reject },
        );
        compiler.run(afterCallback);
      });
    }
  }

  private createAfterCallback(
    onSuccess: (() => void) | undefined,
    assetsManager: AssetsManager,
    watchMode: boolean,
    watch: boolean | undefined,
    onComplete?: BundlerCallbackCompletion,
    onBuildInvalidated?: () => void,
  ) {
    return createBundlerAfterCallback({
      bundlerName: 'Webpack',
      onSuccess,
      onBuildInvalidated,
      assetsManager,
      watchMode,
      watch,
      onComplete,
    });
  }
}
