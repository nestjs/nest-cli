import { createHash } from 'crypto';
import { resolve } from 'path';
import { fileURLToPath } from 'url';
import type webpack from 'webpack';
import { getConfiguredProgram } from '../native/native-check.js';
import { NativePluginEmitter } from '../native/native-plugin-emitter.js';
import { getClassicTypeScript } from '../native/plugins/classic-typescript.js';
import type { MultiNestCompilerPlugins } from '../plugins/plugins-loader.js';
import type { TypeScriptBinaryLoader } from '../typescript-loader.js';

const NAME = 'NativeWebpackPlugins';
const LOADER = fileURLToPath(
  new URL('./native-plugins-loader.js', import.meta.url),
);

export interface CompiledSource {
  code: string;
  sourceMap?: string;
}

/**
 * Runs the plugins of Nest in a webpack build with TypeScript 7 alone, where
 * ts-loader accepts no transformers. It compiles and checks the real sources;
 * its output for the files that plugins add something to is then replaced.
 *
 * It could compile the edited sources instead, but takes seconds for each
 * hundred files that differ from the ones on disk.
 */
export class NativeWebpackPlugins {
  private readonly emitter: NativePluginEmitter;
  private outputs?: ReadonlyMap<string, CompiledSource>;
  private error?: Error;

  constructor(
    private readonly typescriptLoader: TypeScriptBinaryLoader,
    private readonly configPath: string,
    plugins: MultiNestCompilerPlugins,
  ) {
    const modules = typescriptLoader.loadNativePluginModules();
    this.emitter = new NativePluginEmitter(
      configPath,
      plugins,
      getClassicTypeScript(modules),
      modules,
    );
  }

  /** The rule to add to the one of ts-loader, to run after it. */
  public getRule({ test, exclude }: webpack.RuleSetRule): webpack.RuleSetRule {
    return {
      test,
      exclude,
      enforce: 'post',
      loader: LOADER,
      options: { host: this },
    };
  }

  public apply(compiler: webpack.Compiler) {
    const { NormalModule } = compiler.webpack;
    compiler.hooks.compile.tap(NAME, () => this.refresh());
    compiler.hooks.compilation.tap(NAME, (compilation) => {
      if (compilation.compiler !== compiler) {
        return;
      }
      // What plugins add to a file also depends on the types it imports.
      NormalModule.getCompilationHooks(compilation).needBuild.tap(
        NAME,
        ({ resource, buildInfo }) =>
          // Any other value than `undefined` skips the hooks after this one.
          buildInfo &&
          NAME in buildInfo &&
          buildInfo[NAME] !== this.getVersion(resource.split('?')[0])
            ? true
            : undefined,
      );
      if (this.error) {
        compilation.errors.push(this.error);
      }
    });
    compiler.hooks.shutdown.tap(NAME, () =>
      this.typescriptLoader.closeNativeApi(),
    );
  }

  /** The output for a file that plugins add something to. */
  public getOutput(path: string): CompiledSource | undefined {
    if (!this.outputs) {
      throw new Error(
        'The compiler plugins of Nest did not run. Please keep the "plugins" of the webpack configuration that the Nest CLI passes to yours.',
      );
    }
    return this.outputs.get(resolve(path));
  }

  /** Remembers in the module what it was built with. */
  public setVersion(buildInfo: Record<string, any>, path: string) {
    buildInfo[NAME] = this.getVersion(path);
  }

  private getVersion(path: string): string {
    const code = this.getOutput(path)?.code;
    return code ? createHash('sha256').update(code).digest('hex') : '';
  }

  /** Runs before every build, as any file may have changed. */
  private refresh() {
    const outputs = new Map<string, CompiledSource>();
    this.outputs = outputs;
    this.error = undefined;
    try {
      const snapshot = this.typescriptLoader
        .loadNativeApi()
        .createSnapshot({ openProjects: [this.configPath] });
      try {
        const files = getConfiguredProgram(snapshot, this.configPath)
          .getSourceFileNames()
          .filter((file) => !/\.d\.(?:.+\.)?[cm]?ts$/.test(file));
        const emitted = this.emitter.emitEdited(snapshot, files);
        for (const [file, { text, sourceFileName }] of emitted) {
          if (!file.endsWith('.map')) {
            outputs.set(resolve(sourceFileName!), {
              code: text,
              sourceMap: emitted.get(`${file}.map`)?.text,
            });
          }
        }
      } finally {
        snapshot.dispose();
      }
    } catch (error) {
      this.error = error instanceof Error ? error : new Error(String(error));
    }
  }
}
