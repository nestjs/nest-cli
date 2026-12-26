import { createRequire } from 'module';
import { join } from 'path';
import * as ts from 'typescript';
import { CLI_ERRORS } from '../../ui/index.js';
import { ReadonlyVisitor } from '../interfaces/readonly-visitor.interface.js';
import {
  type TypeScriptReplacement,
  withTypeScriptRedirect,
} from './typescript-redirect.js';

const require = createRequire(import.meta.url);

const PLUGIN_ENTRY_FILENAME = 'plugin';

type Transformer = ts.TransformerFactory<any> | ts.CustomTransformerFactory;
type PluginEntry = string | PluginAndOptions;
type PluginOptions = Record<string, any>;

interface PluginAndOptions {
  name: string;
  options: PluginOptions;
}

export interface NestCompilerPlugin {
  before?: (options?: PluginOptions, program?: ts.Program) => Transformer;
  after?: (options?: PluginOptions, program?: ts.Program) => Transformer;
  afterDeclarations?: (
    options?: PluginOptions,
    program?: ts.Program,
  ) => Transformer;
  ReadonlyVisitor?: { new (options: PluginOptions): ReadonlyVisitor };
}

export interface MultiNestCompilerPlugins {
  beforeHooks: Array<(program?: ts.Program) => Transformer>;
  afterHooks: Array<(program?: ts.Program) => Transformer>;
  afterDeclarationsHooks: Array<(program?: ts.Program) => Transformer>;
  readonlyVisitors: Array<ReadonlyVisitor>;
}

export class PluginsLoader {
  /**
   * `typescript` is what the plugins should import when the TypeScript the
   * project installed has no classic API.
   */
  public load(
    plugins: PluginEntry[] = [],
    extras: { pathToSource?: string } = {},
    typescript?: TypeScriptReplacement,
  ): MultiNestCompilerPlugins {
    const pluginNames = plugins.map((entry) =>
      typeof entry === 'object'
        ? (entry as PluginAndOptions).name
        : (entry as string),
    );
    const resolveReferences = () => this.resolvePluginReferences(pluginNames);
    const pluginRefs = typescript
      ? withTypeScriptRedirect(typescript, resolveReferences)
      : resolveReferences();
    const multiCompilerPlugins: MultiNestCompilerPlugins = {
      afterHooks: [],
      afterDeclarationsHooks: [],
      beforeHooks: [],
      readonlyVisitors: [],
    };

    pluginRefs.forEach((plugin, index) => {
      if (!plugin.before && !plugin.after && !plugin.afterDeclarations) {
        throw new Error(CLI_ERRORS.WRONG_PLUGIN(pluginNames[index]));
      }
      const options =
        typeof plugins[index] === 'object'
          ? (plugins[index] as PluginAndOptions).options || {}
          : {};

      if (plugin.before) {
        multiCompilerPlugins.beforeHooks.push(
          plugin.before.bind(plugin.before, options),
        );
      }

      if (plugin.after) {
        multiCompilerPlugins.afterHooks.push(
          plugin.after.bind(plugin.after, options),
        );
      }

      if (plugin.afterDeclarations) {
        multiCompilerPlugins.afterDeclarationsHooks.push(
          plugin.afterDeclarations.bind(plugin.afterDeclarations, options),
        );
      }

      if (plugin.ReadonlyVisitor) {
        const instance = new plugin.ReadonlyVisitor({
          ...options,
          ...extras,
          readonly: true,
        });
        instance.key = pluginNames[index];
        multiCompilerPlugins.readonlyVisitors.push(instance);
      }
    });
    return multiCompilerPlugins;
  }

  private resolvePluginReferences(pluginNames: string[]): NestCompilerPlugin[] {
    const nodeModulePaths = [
      join(process.cwd(), 'node_modules'),
      ...(require.resolve.paths('typescript') ?? []),
    ];

    return pluginNames.map((item) => {
      const binaryPath = this.resolvePluginPath(item, nodeModulePaths);
      try {
        return require(binaryPath);
      } catch (e) {
        // Resolution succeeded, so the plugin IS installed — it crashed while
        // being evaluated (e.g. its own imports are incompatible with the
        // TypeScript version it ended up resolving). Surface the real reason
        // instead of falling through to a misleading "not compatible" error.
        throw new Error(
          `"${item}" plugin failed to load: ${(e as Error)?.message ?? e}`,
          { cause: e },
        );
      }
    });
  }

  private resolvePluginPath(item: string, nodeModulePaths: string[]): string {
    try {
      return require.resolve(`${item}/${PLUGIN_ENTRY_FILENAME}`, {
        paths: nodeModulePaths,
      });
    } catch {
      // entry-point resolution failed, try bare module resolve
    }

    try {
      return require.resolve(item, { paths: nodeModulePaths });
    } catch (e) {
      throw new Error(`"${item}" plugin is not installed.`, { cause: e });
    }
  }
}
