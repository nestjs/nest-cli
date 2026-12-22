import {
  NativeEmitOutputFile,
  NativeFileNotifications,
  NativeProgram,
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

const DECLARATION = /\.d\.[cm]?ts$/;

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
  /**
   * JavaScript by source file, for the files the plugins have seen; empty
   * for those they do not change.
   */
  private readonly outputs = new Map<string, OutputFiles>();
  private readonly changedFiles = new Set<string>();
  /** Declarations of files that were changed, to see if their types did. */
  private readonly declarations = new Map<string, string>();
  private readonly imports = new Map<string, string[]>();

  constructor(
    private readonly configPath: string,
    private readonly plugins: MultiNestCompilerPlugins,
    private readonly classicTypeScript: ClassicTypeScript,
    private readonly modules: NativePluginModules & { fs: any },
  ) {
    this.editor = new SourceEditor(modules.ast);
  }

  /** Forgets what is known about the changed files, or about every file. */
  public invalidate(changes?: NativeFileNotifications) {
    const changed = changes?.changed ?? [];
    if (
      !changes ||
      changes.invalidateAll ||
      changes.created?.length ||
      changes.deleted?.length ||
      changed.some((file) => /\.json$|\.d\.[cm]?ts$/.test(file))
    ) {
      this.outputs.clear();
      this.changedFiles.clear();
      this.imports.clear();
      return;
    }
    changed.forEach((file) => this.changedFiles.add(file.replace(/\\/g, '/')));
  }

  /** Replaces the JavaScript of the files the plugins add something to. */
  public emit(snapshot: NativeSnapshot, outputFiles: OutputFiles): OutputFiles {
    const project = snapshot.getConfiguredProject(this.configPath)!;
    const program = snapshot.getProgram(project.id)!;
    const files = new Set<string>();
    for (const { sourceFileName } of outputFiles.values()) {
      if (sourceFileName) {
        files.add(sourceFileName);
      }
    }
    try {
      this.forgetOutdatedOutputs(program, files);
      const edited = this.runPlugins(project, files);
      if (edited.size > 0) {
        this.emitEditedSources(snapshot, edited);
      }
    } catch (error) {
      // In watch mode, the next build must not take unfinished files as done.
      this.invalidate();
      throw error;
    }

    const result = new Map(outputFiles);
    for (const outputs of this.outputs.values()) {
      for (const [file, output] of outputs) {
        // With "emitDeclarationOnly" there is no JavaScript to replace.
        if (result.has(file)) {
          result.set(file, output);
        }
      }
    }
    return result;
  }

  /** Returns the files that are new or outdated and that a plugin changes. */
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
    for (const file of files) {
      if (this.outputs.has(file)) {
        continue;
      }
      this.outputs.set(file, new Map());
      if (!isTransformed(file, transformers)) {
        continue;
      }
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
  ) {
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
        for (const [file, { text, sourceFileName }] of emitted) {
          const source = edited.get(sourceFileName!)!;
          const outputs = this.outputs.get(sourceFileName!)!;
          this.outputs.set(
            sourceFileName!,
            new Map(outputs).set(file, {
              text: correctSourceMap(file, text, source),
              sourceFileName,
            }),
          );
        }
      } finally {
        updated.dispose();
      }
    } finally {
      layered.dispose();
    }
  }

  /**
   * The JavaScript of a file, and what a plugin adds to it, depends on the
   * file itself and on the types in every file it imports.
   */
  private forgetOutdatedOutputs(
    program: NativeProgram,
    files: ReadonlySet<string>,
  ) {
    for (const file of this.outputs.keys()) {
      if (!files.has(file)) {
        this.outputs.delete(file);
      }
    }
    if (this.changedFiles.size === 0) {
      return;
    }
    const changed = [...this.changedFiles].filter((file) => files.has(file));
    this.changedFiles.clear();
    changed.forEach((file) => {
      this.outputs.delete(file);
      this.imports.delete(file);
    });
    const changedTypes = changed.filter((file) =>
      this.haveTypesChanged(program, file),
    );
    if (changedTypes.some((file) => affectsOtherModules(program, file))) {
      this.outputs.clear();
      return;
    }
    for (const file of this.findDependents(program, files, changedTypes)) {
      this.outputs.delete(file);
    }
  }

  private haveTypesChanged(program: NativeProgram, file: string): boolean {
    const { outputFiles } = program.getDeclarationEmit([file]);
    const declaration = [...outputFiles]
      .filter(([output]) => DECLARATION.test(output))
      .map(([, { text }]) => text)
      .join();
    const isSame = this.declarations.get(file) === declaration;
    this.declarations.set(file, declaration);
    return !isSame;
  }

  private findDependents(
    program: NativeProgram,
    files: ReadonlySet<string>,
    changed: readonly string[],
  ): Set<string> {
    const dependents = new Set(changed);
    if (changed.length === 0) {
      return dependents;
    }
    const importers = new Map<string, string[]>();
    for (const file of files) {
      for (const imported of this.getImports(program, file)) {
        const list = importers.get(imported);
        if (list) {
          list.push(file);
        } else {
          importers.set(imported, [file]);
        }
      }
    }
    // A set also visits what is added to it on the way.
    for (const file of dependents) {
      importers.get(file)?.forEach((importer) => dependents.add(importer));
    }
    return dependents;
  }

  private getImports(program: NativeProgram, file: string): string[] {
    let imports = this.imports.get(file);
    if (!imports) {
      imports = [...(program.getSourceFile(file)?.imports ?? [])].flatMap(
        (specifier) =>
          program.getResolvedModuleFromModuleSpecifier(specifier, file)
            ?.resolvedFileName ?? [],
      );
      this.imports.set(file, imports);
    }
    return imports;
  }
}

/** Whether a file declares types that others can use without importing it. */
function affectsOtherModules(program: NativeProgram, file: string): boolean {
  const sourceFile = program.getSourceFile(file);
  return (
    !sourceFile?.externalModuleIndicator ||
    // Also contains "declare global".
    sourceFile.moduleAugmentations.length > 0
  );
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
