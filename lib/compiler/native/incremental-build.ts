import {
  NativeDiagnostic,
  NativeFileNotifications,
  NativeProgram,
} from '../interfaces/native-typescript.interface.js';

const DECLARATION = /\.d\.[cm]?ts$/;

/** What a finished build leaves for the next one. */
export interface BuildState {
  /** Problems found in source files, so not those of the compiler options. */
  diagnostics: readonly NativeDiagnostic[];
  outputs?: ReadonlyMap<string, string>;
}

export interface PreviousBuild extends BuildState {
  /** The files to check and emit again. `diagnostics` has none of these. */
  outdated: string[];
}

interface FileInfo {
  imports: string[];
  /** It declares types that others can use without importing it. */
  isGlobal: boolean;
}

/** What the changed files looked like in the previous program. */
interface PendingChange {
  file: string;
  /** Its declarations; `undefined` when they cannot be compared. */
  types: string | undefined;
  isGlobal: boolean;
}

/**
 * Finds the files a change in watch mode can affect, so that a rebuild only
 * checks and emits those: the changed files and, when their types changed,
 * every file that imports them, directly or not. Types are compared through
 * the declarations of a file, like TypeScript itself does it.
 *
 * Whenever that is not certain to be enough, the whole program is built.
 */
export class IncrementalBuild {
  private lastBuild?: BuildState & { files: readonly string[] };
  private pending?: PendingChange[];
  private partial = false;
  private files: readonly string[] = [];
  private readonly fileInfo = new Map<string, FileInfo>();

  /** Whether the last build left out files it did not need to check. */
  public get isPartial(): boolean {
    return this.partial;
  }

  /** Makes the next build a full one. */
  public reset() {
    this.lastBuild = undefined;
    this.pending = undefined;
  }

  /**
   * Call before the program is updated. `program` is the previous one, which
   * is the last chance to see what the types were.
   */
  public prepare(
    program: NativeProgram | undefined,
    changes: NativeFileNotifications,
  ) {
    this.pending = undefined;
    const changed = (changes.changed ?? []).map((file) =>
      file.replace(/\\/g, '/'),
    );
    if (
      !program ||
      !this.lastBuild ||
      changes.invalidateAll ||
      changes.created?.length ||
      changes.deleted?.length ||
      // A tsconfig, a JSON module, or a declaration that has no output.
      changed.some((file) => file.endsWith('.json') || DECLARATION.test(file))
    ) {
      return;
    }
    const files = new Set(this.lastBuild.files);
    if (!changed.every((file) => files.has(file))) {
      return;
    }
    this.pending = changed.map((file) => ({
      file,
      types: getTypes(program, file),
      isGlobal: this.getFileInfo(program, file).isGlobal,
    }));
  }

  /**
   * Adds a file that was generated since. Comparing its types could take as
   * long as checking it, so they count as changed.
   */
  public addGenerated(file: string) {
    const name = file.replace(/\\/g, '/');
    if (this.lastBuild?.files.includes(name)) {
      this.pending?.push({ file: name, types: undefined, isGlobal: false });
    } else {
      this.pending = undefined;
    }
  }

  /** Returns `undefined` when the whole program has to be built. */
  public start(program: NativeProgram): PreviousBuild | undefined {
    const { lastBuild, pending } = this;
    // Only a build that finishes counts, see `finish`.
    this.reset();
    this.files = program.getSourceFileNames();

    const outdated =
      lastBuild && pending && isSameSet(lastBuild.files, this.files)
        ? this.findOutdatedFiles(program, pending)
        : undefined;
    this.partial = !!outdated;
    if (!outdated) {
      this.fileInfo.clear();
      return undefined;
    }
    return {
      outdated: [...outdated],
      outputs: lastBuild!.outputs,
      diagnostics: lastBuild!.diagnostics.filter(
        ({ fileName }) => !outdated.has(fileName!),
      ),
    };
  }

  public finish(state: BuildState) {
    // A problem without a file could disappear with any change.
    if (state.diagnostics.every(({ fileName }) => fileName)) {
      this.lastBuild = { ...state, files: this.files };
    }
  }

  private findOutdatedFiles(
    program: NativeProgram,
    pending: readonly PendingChange[],
  ): Set<string> | undefined {
    const outdated = new Set(pending.map(({ file }) => file));
    outdated.forEach((file) => this.fileInfo.delete(file));

    const changedTypes = pending.filter(({ file, types }) => {
      return types === undefined || types !== getTypes(program, file);
    });
    if (changedTypes.length === 0) {
      return outdated;
    }
    if (changedTypes.some(({ isGlobal }) => isGlobal)) {
      return undefined;
    }
    const importers = this.getImporters(program);
    // A set also visits what is added to it on the way.
    const dependents = new Set(changedTypes.map(({ file }) => file));
    for (const file of dependents) {
      if (this.getFileInfo(program, file).isGlobal) {
        return undefined;
      }
      importers.get(file)?.forEach((importer) => dependents.add(importer));
      outdated.add(file);
    }
    return outdated;
  }

  private getImporters(program: NativeProgram): Map<string, string[]> {
    const importers = new Map<string, string[]>();
    for (const file of this.files) {
      // Packages do not import from the project.
      if (file.includes('/node_modules/')) {
        continue;
      }
      for (const imported of this.getFileInfo(program, file).imports) {
        const list = importers.get(imported);
        if (list) {
          list.push(file);
        } else {
          importers.set(imported, [file]);
        }
      }
    }
    return importers;
  }

  private getFileInfo(program: NativeProgram, file: string): FileInfo {
    let info = this.fileInfo.get(file);
    if (!info) {
      const sourceFile = program.getSourceFile(file);
      info = {
        imports: [...(sourceFile?.imports ?? [])].flatMap(
          (specifier) =>
            program.getResolvedModuleFromModuleSpecifier(specifier, file)
              ?.resolvedFileName ?? [],
        ),
        isGlobal:
          !sourceFile?.externalModuleIndicator ||
          // Also contains "declare global".
          sourceFile.moduleAugmentations.length > 0,
      };
      this.fileInfo.set(file, info);
    }
    return info;
  }
}

function getTypes(program: NativeProgram, file: string): string | undefined {
  const { outputFiles, diagnostics } = program.getDeclarationEmit([file]);
  const declarations = [...outputFiles]
    .filter(([output]) => DECLARATION.test(output))
    .map(([, { text }]) => text);
  // Declarations with an error can lack the type it is about.
  return declarations.length > 0 && diagnostics.length === 0
    ? declarations.join()
    : undefined;
}

/** The order can change along with the imports of a file. */
function isSameSet(a: readonly string[], b: readonly string[]): boolean {
  const items = new Set(a);
  return a.length === b.length && b.every((item) => items.has(item));
}
