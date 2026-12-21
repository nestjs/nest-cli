import { resolve } from 'path';
import { Configuration } from '../../configuration/index.js';
import { BaseCompiler } from '../base-compiler.js';
import { getValueOrDefault } from '../helpers/get-value-or-default.js';
import { TsConfigProvider } from '../helpers/tsconfig-provider.js';
import { PluginsLoader } from '../plugins/plugins-loader.js';
import { TypeScriptBinaryLoader } from '../typescript-loader.js';
import { supportsTypeScriptRedirect } from '../plugins/typescript-redirect.js';
import { isNestPlugin, NativePluginEmitter } from './native-plugin-emitter.js';
import { PluginEmitter } from './plugin-emitter.js';
import { createClassicTypeScript } from './plugins/classic-typescript.js';

/**
 * Shared pieces of the `tsc` builder when it runs on the native TypeScript
 * compiler (TypeScript 7.1+, `typescript/sync`).
 *
 * The native API emits straight from Go and accepts no custom transformers.
 * Without compiler plugins, TypeScript 7 does everything, and "paths" aliases
 * are rewritten in the emitted text (see `createPathAliasRewriter`). The
 * plugins of `@nestjs/swagger` and `@nestjs/graphql` run on TypeScript 7 as
 * well (see `NativePluginEmitter`). With any other plugin, TypeScript 7
 * checks the types and TypeScript 6 emits (see `PluginEmitter`).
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
  ): PluginEmitter | NativePluginEmitter | undefined {
    const pluginsConfig = getValueOrDefault<
      Array<string | { name: string; options: Record<string, any> }>
    >(configuration, 'compilerOptions.plugins', appName);
    if (!Array.isArray(pluginsConfig) || pluginsConfig.length === 0) {
      return undefined;
    }
    const configPath = resolve(process.cwd(), tsConfigPath);
    const extras = {
      pathToSource: this.getPathToSource(configuration, tsConfigPath, appName),
    };
    if (this.runsOnNativeCompiler(configuration)) {
      const modules = this.typescriptLoader.loadNativePluginModules();
      const typescript = createClassicTypeScript(modules);
      return new NativePluginEmitter(
        configPath,
        this.pluginsLoader.load(pluginsConfig, extras, typescript.namespace),
        typescript,
        modules,
      );
    }
    const { tsBinary, redirectPath } = this.typescriptLoader.loadForPlugins();
    return new PluginEmitter(
      tsBinary,
      configPath,
      this.pluginsLoader.load(pluginsConfig, extras, redirectPath),
    );
  }

  /**
   * Looks at the plugins of every project: a plugin is loaded only once per
   * process, so all projects have to use it with the same compiler.
   */
  private runsOnNativeCompiler({
    compilerOptions,
    projects,
  }: Required<Configuration>): boolean {
    const names = [
      compilerOptions,
      ...Object.values(projects ?? {}).map((item) => item.compilerOptions),
    ].flatMap((options) =>
      (options?.plugins ?? []).map((plugin: string | { name: string }) =>
        typeof plugin === 'string' ? plugin : plugin.name,
      ),
    );
    return supportsTypeScriptRedirect() && names.every(isNestPlugin);
  }
}
