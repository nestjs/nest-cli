/**
 * Minimal view of the programmatic API that TypeScript 7.1+ exposes through
 * the `typescript/sync` entry point (the Go-native compiler,
 * see https://github.com/microsoft/typescript-go).
 *
 * The CLI itself is compiled against TypeScript 6, whose package does not ship
 * these declarations, so only the members the CLI actually calls are described
 * here. Everything is resolved at runtime from the project's own `typescript`
 * installation; nothing in this file is imported from the package.
 */
export interface NativeDiagnostic {
  code?: number;
  /** `DiagnosticCategory`: 0 = Warning, 1 = Error, 2 = Suggestion, 3 = Message. */
  category?: number;
  /** The file the problem is in, if it is in one. */
  fileName?: string;
}

export interface NativeFormatDiagnosticsHost {
  getCurrentDirectory(): string;
  getCanonicalFileName(fileName: string): string;
  getNewLine(): string;
}

export interface NativeCompilerOptions {
  outDir?: string;
  rootDir?: string;
  paths?: Record<string, string[]>;
  declaration?: boolean;
  composite?: boolean;
  configFilePath?: string;
  [option: string]: unknown;
}

export interface NativeProjectReference {
  path: string;
  originalPath?: string;
  circular?: boolean;
}

export interface NativeParsedCommandLine {
  options: NativeCompilerOptions;
  fileNames: string[];
  projectReferences?: NativeProjectReference[];
  errors: NativeDiagnostic[];
  raw?: Record<string, unknown>;
}

export interface NativeCreateProgramOptions {
  projectReferences?: NativeProjectReference[];
  configFileParsingDiagnostics?: readonly NativeDiagnostic[];
}

export interface NativeEmitResult {
  emitSkipped: boolean;
  diagnostics: readonly NativeDiagnostic[];
  emittedFiles: readonly string[];
}

export interface NativeProgram extends NativeFormatDiagnosticsHost {
  getCompilerOptions(): NativeCompilerOptions;
  getSourceFileNames(): readonly string[];
  /** The tsconfig and the files it extends. */
  getConfigFileNames(): readonly string[];
  /** Invalid compiler options, and problems with files as a whole. */
  getProgramDiagnostics(): readonly NativeDiagnostic[];
  /**
   * Type errors without a file, such as a global type that is missing. Checks
   * the whole program to find them.
   */
  getGlobalDiagnostics(): readonly NativeDiagnostic[];
  /** These four are for every file unless told which. */
  getSyntacticDiagnostics(
    files?: readonly string[],
  ): readonly NativeDiagnostic[];
  getBindDiagnostics(files?: readonly string[]): readonly NativeDiagnostic[];
  getSemanticDiagnostics(
    files?: readonly string[],
  ): readonly NativeDiagnostic[];
  getDeclarationDiagnostics(
    files?: readonly string[],
  ): readonly NativeDiagnostic[];
  /** Syntax errors and the like found while reading the tsconfig itself. */
  getConfigFileParsingDiagnostics(): readonly NativeDiagnostic[];
  emit(): NativeEmitResult;
  /** Emits the program in memory, keyed by output path, without writing. */
  emitToString(): NativeEmitOutput;
  /** JavaScript or declarations of single files, whatever the options say. */
  getJavaScriptEmit(files: readonly string[]): NativeEmitOutput;
  getDeclarationEmit(files: readonly string[]): NativeEmitOutput;
  getSourceFile(file: string): NativeSourceFile | undefined;
  getResolvedModuleFromModuleSpecifier(
    specifier: unknown,
    file: string,
  ): { resolvedFileName: string } | undefined;
  dispose(): void;
}

export interface NativeSourceFile {
  imports: readonly unknown[];
  /** What makes the file a module; absent for a script. */
  externalModuleIndicator?: unknown;
  /** `declare module "x"` and `declare global` inside a module. */
  moduleAugmentations: readonly unknown[];
}

export interface NativeEmitOutput {
  emitSkipped: boolean;
  diagnostics: readonly NativeDiagnostic[];
  outputFiles: ReadonlyMap<string, NativeEmitOutputFile>;
}

export interface NativeEmitOutputFile {
  text: string;
  /** The source the file was emitted from; absent for `.tsbuildinfo`. */
  sourceFileName?: string;
}

/**
 * Changes to files on disk since the snapshot was taken. The native compiler
 * caches what it reads and only reloads a file once told it changed.
 */
export interface NativeFileNotifications {
  changed?: string[];
  created?: string[];
  deleted?: string[];
  invalidateAll?: boolean;
}

export interface NativeSnapshotUpdate {
  openProjects?: string[];
  fileNotifications?: NativeFileNotifications;
  /** `true` rebuilds every dirty project; ids rebuild only those. */
  ensurePrograms?: true | readonly string[];
  /** Files to read from memory, see `createFileSystemLayer`. */
  fileSystem?: unknown;
}

export interface NativeProject {
  readonly id: string;
  /** Some file the program read has changed since the program was built. */
  readonly dirty: boolean;
}

/**
 * An immutable view of the compiler state. `update()` derives a new snapshot
 * that reuses whatever the change did not affect; the old one stays valid
 * until disposed.
 */
export interface NativeSnapshot {
  getConfiguredProject(configFileName: string): NativeProject | undefined;
  getProgram(projectId: string): NativeProgram | undefined;
  update(params: NativeSnapshotUpdate): NativeSnapshot;
  dispose(): void;
}

export interface NativeApi extends NativeFormatDiagnosticsHost {
  createSnapshot(params: NativeSnapshotUpdate): NativeSnapshot;
  parseConfigFile(file: string): NativeParsedCommandLine;
  createProgram(
    rootFiles: readonly string[],
    compilerOptions: NativeCompilerOptions,
    options?: NativeCreateProgramOptions,
  ): NativeProgram;
  /** Sends the requests of all generators together. */
  batch(...requests: Array<Generator<any, any, any>>): unknown[];
  printer: { printNode(node: unknown): string };
  close(): void;
}

export interface NativeApiOptions {
  cwd?: string;
}

export interface NativeTypeScriptModule {
  API: new (options?: NativeApiOptions) => NativeApi;
  DiagnosticCategory: { Warning: number; Error: number };
  sortAndDeduplicateDiagnostics(
    diagnostics: readonly NativeDiagnostic[],
  ): NativeDiagnostic[];
  formatDiagnostics(
    diagnostics: readonly NativeDiagnostic[],
    host: NativeFormatDiagnosticsHost,
  ): string;
  formatDiagnosticsWithColorAndContext(
    diagnostics: readonly NativeDiagnostic[],
    host: NativeFormatDiagnosticsHost,
  ): string;
}

/** What the CLI uses of `typescript/ast`. */
export interface NativeScannerModule {
  SyntaxKind: Record<string, number>;
  createScanner(
    skipTrivia: boolean,
    languageVariant?: number,
    text?: string,
  ): NativeScanner;
}

export interface NativeScanner {
  scan(): number;
  reScanSlashToken(): number;
  reScanTemplateToken(isTaggedTemplate: boolean): number;
  resetTokenState(position: number): void;
  isUnterminated(): boolean;
  getTokenValue(): string;
  getTokenStart(): number;
  getTokenEnd(): number;
}
