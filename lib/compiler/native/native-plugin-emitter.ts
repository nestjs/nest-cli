import {
  NativeEmitOutputFile,
  NativeSnapshot,
} from '../interfaces/native-typescript.interface.js';
import { MultiNestCompilerPlugins } from '../plugins/plugins-loader.js';
import {
  ClassicTypeScript,
  NativePluginModules,
} from './plugins/classic-typescript.js';
import { createNativePathAliasResolver } from './path-alias-rewriter.js';
import {
  SourceEditor,
  type SourcePiece,
  toText,
} from './plugins/source-edits.js';
import {
  remapInlineSourceMap,
  remapSourceMap,
} from './plugins/source-map-remapper.js';

/** The compiler plugins of Nest itself, which `NativePluginEmitter` runs. */
const NEST_PLUGIN = /^@nestjs\/(?:swagger|graphql)(?:\/plugin)?$/;

type OutputFiles = ReadonlyMap<string, NativeEmitOutputFile>;

interface EditedSource {
  original: string;
  text: string;
  pieces: SourcePiece[];
}

export function isNestPlugin(name: string): boolean {
  return NEST_PLUGIN.test(name);
}

/**
 * Runs the `@nestjs/swagger` and `@nestjs/graphql` plugins without
 * TypeScript 6.
 *
 * TypeScript 7 accepts no transformers. But these plugins only add code to a
 * source file, so what they add is put into a copy of the source that exists
 * in memory only, and TypeScript 7 emits the JavaScript of that copy.
 * Diagnostics and declarations come from the real sources, and source maps
 * are corrected to point at them.
 */
export class NativePluginEmitter {
  private readonly editor: SourceEditor;

  constructor(
    private readonly configPath: string,
    private readonly plugins: MultiNestCompilerPlugins,
    private readonly classicTypeScript: ClassicTypeScript,
    private readonly modules: NativePluginModules & { fs: any },
  ) {
    this.editor = new SourceEditor(modules.ast);
  }

  /** Replaces the JavaScript of the files the plugins add something to. */
  public emit(snapshot: NativeSnapshot, outputFiles: OutputFiles): OutputFiles {
    const files = new Set<string>();
    for (const { sourceFileName } of outputFiles.values()) {
      if (sourceFileName) {
        files.add(sourceFileName);
      }
    }
    const edited = this.runPlugins(
      snapshot.getConfiguredProject(this.configPath)!,
      files,
    );
    if (edited.size === 0) {
      return outputFiles;
    }
    const result = new Map(outputFiles);
    for (const [file, output] of this.emitEditedSources(snapshot, edited)) {
      // With "emitDeclarationOnly" there is no JavaScript to replace.
      if (result.has(file)) {
        result.set(file, output);
      }
    }
    return result;
  }

  /** Returns the files that a plugin changes. */
  private runPlugins(
    project: any,
    files: ReadonlySet<string>,
  ): Map<string, EditedSource> {
    const edited = new Map<string, EditedSource>();
    const program = this.classicTypeScript.createProgram(project);
    const options = program.getCompilerOptions();
    const context = {
      factory: this.classicTypeScript.namespace.factory,
      getCompilerOptions: () => options,
    };
    const transformers = this.plugins.beforeHooks.map((hook) =>
      (hook(program as any) as any)(context),
    );
    const resolveAlias = createNativePathAliasResolver(options);
    const transformedFiles = [...files].filter((file) =>
      isTransformed(file, transformers),
    );
    program.prefetch(transformedFiles);
    for (const file of transformedFiles) {
      const sourceFile = program.getSourceFile(file);
      const restoreAliases = resolveAlias
        ? replaceAliases(sourceFile, (alias) => resolveAlias(file, alias))
        : undefined;
      const transformed = transformers.reduce(
        (node, transform) => transform(node),
        sourceFile,
      );
      restoreAliases?.();
      this.classicTypeScript.assertSupported();
      if (transformed !== sourceFile) {
        const original: string = sourceFile.text;
        const pieces = this.editor.getPieces(transformed);
        const text = toText(pieces, original);
        edited.set(file, { original, pieces, text });
      }
    }
    return edited;
  }

  private emitEditedSources(
    snapshot: NativeSnapshot,
    edited: ReadonlyMap<string, EditedSource>,
  ): OutputFiles {
    const fileSystem = this.modules.fs.createFileSystemLayer(
      [...edited].map(([file, { text }]) => [file, text]),
    );
    const layered = snapshot.update({ fileSystem });
    try {
      const { id } = layered.getConfiguredProject(this.configPath)!;
      const updated = layered.update({ ensurePrograms: [id] });
      try {
        const emitted = updated
          .getProgram(id)!
          .getJavaScriptEmit([...edited.keys()]).outputFiles;
        return new Map(
          [...emitted].map(([file, { text, sourceFileName }]) => [
            file,
            {
              text: correctSourceMap(file, text, edited.get(sourceFileName!)!),
              sourceFileName,
            },
          ]),
        );
      } finally {
        updated.dispose();
      }
    } finally {
      layered.dispose();
    }
  }
}

/**
 * Whether any plugin does something with a file. They decide by its name, so
 * this avoids fetching the syntax tree of every file in the project.
 */
function isTransformed(
  fileName: string,
  transformers: Array<(node: any) => any>,
): boolean {
  const isRead = new Error();
  const placeholder = new Proxy(
    { fileName },
    {
      get: (target, key) => {
        if (key === 'fileName') {
          return target.fileName;
        }
        throw isRead;
      },
    },
  );
  try {
    return transformers.some(
      (transform) => transform(placeholder) !== placeholder,
    );
  } catch (error) {
    if (error === isRead) {
      return true;
    }
    throw error;
  }
}

/**
 * Shows the plugins real paths instead of "paths" aliases. TypeScript 6
 * replaces those before it runs a plugin, and a plugin that sees a package
 * name imports from it, rather than from the file that has the type.
 */
function replaceAliases(
  sourceFile: any,
  resolveAlias: (alias: string) => string | undefined,
): () => void {
  const replaced: any[] = [];
  for (const { moduleSpecifier } of sourceFile.statements) {
    const text: string | undefined = moduleSpecifier?.text;
    const value = text && !text.startsWith('.') && resolveAlias(text);
    if (value && value !== text) {
      Object.defineProperty(moduleSpecifier, 'text', {
        configurable: true,
        value,
      });
      replaced.push(moduleSpecifier);
    }
  }
  // The property is on the prototype, so this brings the alias back.
  return () => replaced.forEach((specifier) => delete specifier.text);
}

function correctSourceMap(
  file: string,
  text: string,
  { original, text: edited, pieces }: EditedSource,
): string {
  return file.endsWith('.map')
    ? remapSourceMap(text, original, edited, pieces)
    : remapInlineSourceMap(text, original, edited, pieces);
}
