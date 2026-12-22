import { readFileSync } from 'fs';
import { createRequire } from 'module';
import { join } from 'path';
import type { TsconfigPathsPlugin as TsconfigPathsPluginType } from 'tsconfig-paths-webpack-plugin';
import type webpack from 'webpack';
import type nodeExternals from 'webpack-node-externals';
import { defaultTsconfigFilename } from '../../configuration/defaults.js';
import { appendTsExtension } from '../helpers/append-extension.js';
import { MultiNestCompilerPlugins } from '../plugins/plugins-loader.js';
import { TypeScriptBinaryLoader } from '../typescript-loader.js';
import type { NativeWebpackPlugins } from '../webpack/native-webpack-plugins.js';
import { isMissingLazyImport } from './lazy-imports.js';

const require = createRequire(import.meta.url);

const WEBPACK_PACKAGES =
  'npm install --save-dev webpack webpack-node-externals tsconfig-paths-webpack-plugin';

/**
 * ts-loader 9 needs TypeScript 6, and ts-loader 10 needs TypeScript 7. The
 * latter also checks types faster than "fork-ts-checker-webpack-plugin", which
 * does not support TypeScript 7.
 */
export function getWebpackInstallCommand(): string {
  return new TypeScriptBinaryLoader().isNativeApiRequired()
    ? `${WEBPACK_PACKAGES} ts-loader@10`
    : `${WEBPACK_PACKAGES} ts-loader@9 fork-ts-checker-webpack-plugin`;
}

/**
 * Wraps a `require` of an optional webpack dependency so a missing package
 * reports the install command instead of a raw MODULE_NOT_FOUND. Every
 * optional webpack dependency must be loaded through here — they are declared
 * as optional peers, so any unguarded `require` surfaces as a bare crash.
 */
function withInstallAdvice<T>(load: () => T): T {
  try {
    return load();
  } catch (e: any) {
    if (e?.code !== 'MODULE_NOT_FOUND' && e?.code !== 'ERR_MODULE_NOT_FOUND') {
      // Only the "package missing" branch is wrapped with install advice.
      // Surfacing unrelated errors as "package not found" would mislead
      // users into reinstalling perfectly valid dependencies.
      throw e;
    }
    // Use a non-greedy match so error messages that contain multiple
    // quoted paths (e.g. ESM "Cannot find package 'foo' imported from
    // '/abs/path.mjs'") still extract the package name rather than the
    // importing file path.
    const pkg =
      e?.message?.match?.(/Cannot find.*?'([^']+)'/)?.[1] ?? 'webpack';
    throw new Error(
      `The "${pkg}" package is required when using the webpack compiler but could not be found. ` +
        `Please install it:\n\n  ${getWebpackInstallCommand()}\n`,
      { cause: e },
    );
  }
}

function loadWebpackDeps() {
  return withInstallAdvice(() => {
    const wp = require('webpack') as typeof webpack;
    const externals = require('webpack-node-externals') as typeof nodeExternals;
    const { TsconfigPathsPlugin } =
      require('tsconfig-paths-webpack-plugin') as {
        TsconfigPathsPlugin: typeof TsconfigPathsPluginType;
      };
    return { webpack: wp, nodeExternals: externals, TsconfigPathsPlugin };
  });
}

function getBaseUrl(tsConfigFile: string) {
  try {
    const { compilerOptions } = JSON.parse(readFileSync(tsConfigFile, 'utf8'));
    return compilerOptions?.baseUrl ?? '.';
  } catch {
    return '.';
  }
}

export const webpackDefaultsFactory = (
  sourceRoot: string,
  relativeSourceRoot: string,
  entryFilename: string,
  isDebugEnabled = false,
  tsConfigFile = defaultTsconfigFilename,
  plugins: MultiNestCompilerPlugins,
  native?: { plugins?: NativeWebpackPlugins },
): webpack.Configuration => {
  const {
    webpack: wp,
    nodeExternals: externals,
    TsconfigPathsPlugin,
  } = loadWebpackDeps();

  const isPluginRegistered = isAnyPluginRegistered(plugins);
  const tsRule: webpack.RuleSetRule = {
    test: /.tsx?$/,
    use: [
      {
        loader: 'ts-loader',
        options: native
          ? {
              configFile: tsConfigFile,
              // As with ts-loader 9, which only writes declarations if there
              // are plugins.
              ...(native.plugins
                ? {}
                : {
                    compilerOptions: {
                      declaration: false,
                      declarationMap: false,
                      composite: false,
                    },
                  }),
            }
          : {
              transpileOnly: !isPluginRegistered,
              configFile: tsConfigFile,
              getCustomTransformers: (program: any) => ({
                before: plugins.beforeHooks.map((hook: any) => hook(program)),
                after: plugins.afterHooks.map((hook: any) => hook(program)),
                afterDeclarations: plugins.afterDeclarationsHooks.map(
                  (hook: any) => hook(program),
                ),
              }),
            },
      },
    ],
    exclude: /node_modules/,
  };
  const webpackConfiguration: webpack.Configuration = {
    entry: appendTsExtension(join(sourceRoot, entryFilename)),
    devtool: isDebugEnabled ? 'inline-source-map' : false,
    target: 'node',
    output: {
      filename: join(relativeSourceRoot, `${entryFilename}.js`).replace(
        /\\/g,
        '/',
      ),
      library: { type: 'commonjs2' },
    },
    ignoreWarnings: [/^(?!CriticalDependenciesWarning$)/],
    externals: [externals() as any],
    externalsPresets: { node: true },
    module: {
      rules: native?.plugins
        ? [tsRule, native.plugins.getRule(tsRule)]
        : [tsRule],
    },
    resolve: {
      extensions: ['.tsx', '.ts', '.js'],
      plugins: [
        new TsconfigPathsPlugin({
          configFile: tsConfigFile,
          baseUrl: getBaseUrl(tsConfigFile),
        }),
      ],
    },
    mode: 'none',
    optimization: {
      nodeEnv: false,
    },
    node: {
      __filename: false,
      __dirname: false,
    },
    plugins: [
      new wp.IgnorePlugin({
        checkResource: isMissingLazyImport,
      }),
    ],
  };

  if (native?.plugins) {
    webpackConfiguration.plugins!.push(native.plugins);
  }
  if (!native && !isPluginRegistered) {
    const ForkTsCheckerWebpackPlugin = withInstallAdvice(() =>
      require('fork-ts-checker-webpack-plugin'),
    );

    webpackConfiguration.plugins!.push(
      new ForkTsCheckerWebpackPlugin({
        typescript: {
          configFile: tsConfigFile,
        },
      }),
    );
  }

  return webpackConfiguration;
};

function isAnyPluginRegistered(plugins: MultiNestCompilerPlugins) {
  return (
    (plugins.afterHooks && plugins.afterHooks.length > 0) ||
    (plugins.beforeHooks && plugins.beforeHooks.length > 0) ||
    (plugins.afterDeclarationsHooks &&
      plugins.afterDeclarationsHooks.length > 0)
  );
}
