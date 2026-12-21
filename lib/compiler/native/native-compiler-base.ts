import { resolve } from 'path';
import { Configuration } from '../../configuration/index.js';
import { BaseCompiler } from '../base-compiler.js';
import { getValueOrDefault } from '../helpers/get-value-or-default.js';
import { TsConfigProvider } from '../helpers/tsconfig-provider.js';
import { PluginsLoader } from '../plugins/plugins-loader.js';
import { TypeScriptBinaryLoader } from '../typescript-loader.js';
import { PluginEmitter } from './plugin-emitter.js';

/**
 * Shared pieces of the `tsc` builder when it runs on the native TypeScript
 * compiler (TypeScript 7.1+, `typescript/sync`).
 *
 * The native API emits straight from Go and accepts no custom transformers.
 * Without compiler plugins, TypeScript 7 does everything, and "paths" aliases
 * are rewritten in the emitted text (see `createPathAliasRewriter`). With
 * plugins (`@nestjs/swagger`, `@nestjs/graphql`, ...), TypeScript 7 checks
 * the types and TypeScript 6 emits (see `PluginEmitter`).
 */
export abstract class NativeCompilerBase<
  T = Record<string, any>,
> extends BaseCompiler<T> {
  constructor(
    pluginsLoader: PluginsLoader,
    protected readonly tsConfigProvider: TsConfigProvider,
    protected readonly typescriptLoader: TypeScriptBinaryLoader,
  ) {
    super(pluginsLoader);
  }

  /** Returns `undefined` when no plugins are configured. */
  protected createPluginEmitter(
    configuration: Required<Configuration>,
    tsConfigPath: string,
    appName: string | undefined,
  ): PluginEmitter | undefined {
    const pluginsConfig = getValueOrDefault<
      Array<string | { name: string; options: Record<string, any> }>
    >(configuration, 'compilerOptions.plugins', appName);
    if (!Array.isArray(pluginsConfig) || pluginsConfig.length === 0) {
      return undefined;
    }
    const { tsBinary, redirectPath } = this.typescriptLoader.loadForPlugins();
    const plugins = this.pluginsLoader.load(
      pluginsConfig,
      {
        pathToSource: this.getPathToSource(
          configuration,
          tsConfigPath,
          appName,
        ),
      },
      redirectPath,
    );
    return new PluginEmitter(
      tsBinary,
      resolve(process.cwd(), tsConfigPath),
      plugins,
    );
  }
}
