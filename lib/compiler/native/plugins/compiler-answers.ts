import type {
  NativePluginModules,
  NativePluginSession,
} from './classic-typescript.js';

/** A question to the compiler process, for `api.batch()` of TypeScript 7. */
type Question = Generator<any, any, any>;

/** Limits for one batch, so that a large project does not end up in one. */
const FILES_PER_BATCH = 200;
const QUESTIONS_PER_BATCH = 5000;

/** Deeper type arguments and unions are asked about when a plugin does. */
const MAX_TYPE_DEPTH = 3;

/**
 * What the compiler process answered about types and symbols of one program.
 *
 * Every question is a round trip to that process, and a plugin asks about 15
 * per class. So answers are kept, and `prefetch()` asks what the plugins are
 * going to ask of many files at once. It only fills the cache: anything it
 * leaves out, or fails at, is asked at the moment a plugin wants to know.
 */
export class CompilerAnswers {
  private readonly answers = new Map<string, Map<unknown, any>>();
  private readonly describedTypes = new Set<number>();
  private readonly checker: any;
  /** The flags with which the plugins turn a type into text. */
  private readonly textFlags: number;

  constructor(
    private readonly modules: NativePluginModules,
    private readonly program: any,
    checker: any,
    private readonly session?: NativePluginSession,
  ) {
    const { TypeFormatFlags } = modules.api;
    this.checker = checker;
    this.textFlags =
      TypeFormatFlags.UseTypeOfFunction |
      TypeFormatFlags.NoTruncation |
      TypeFormatFlags.UseFullyQualifiedType |
      TypeFormatFlags.WriteTypeArgumentsOfSignature;
  }

  /** `key` identifies the arguments among those of the same method. */
  public get(method: string, key: unknown, ...args: unknown[]): any {
    const answers = this.getAnswers(method);
    if (!answers.has(key)) {
      answers.set(key, this.checker[method](...args));
    }
    return answers.get(key);
  }

  public getTypeText(type: any, flags: number | undefined): string {
    const key = `${type.id}:${flags}`;
    return this.get('typeToString', key, type, undefined, flags);
  }

  public getIndexInfo(type: any, kind: number): any {
    return this.get('getIndexInfoOfType', `${type.id}:${kind}`, type, kind);
  }

  public prefetch(
    fileNames: readonly string[],
    needsMetadata: (fileName: string) => boolean,
  ) {
    try {
      for (const names of chunk(fileNames, FILES_PER_BATCH)) {
        const files: any[] = [];
        this.ask(
          names.flatMap((name) => [
            this.fetchFile(name, files),
            ...(needsMetadata(name) ? [this.fetchMetadata(name)] : []),
          ]),
        );
        this.ask(files.flatMap((file) => [...this.getQuestions(file)]));
      }
    } catch {
      // The build only takes longer without this.
    }
  }

  private ask(questions: Question[]) {
    for (const items of chunk(questions, QUESTIONS_PER_BATCH)) {
      this.session?.batch(...items.map(attempt));
    }
  }

  private *fetchFile(name: string, files: any[]): Question {
    const file = yield* this.program.getSourceFile.gen(name);
    if (file) {
      files.push(file);
    }
  }

  private *fetchMetadata(name: string): Question {
    yield* this.program.getSourceFileMetadata.gen(name);
  }

  private *getQuestions(file: any): Iterable<Question> {
    const { ast } = this.modules;
    for (const statement of file.statements) {
      if (ast.isImportDeclaration(statement)) {
        for (const name of this.getImportedNames(statement)) {
          yield this.fetchImport(name);
        }
      } else if (ast.isClassDeclaration(statement)) {
        for (const member of statement.members) {
          if (ast.isPropertyDeclaration(member)) {
            yield this.fetchDeclaredType(member);
          } else if (ast.isMethodDeclaration(member)) {
            yield this.fetchReturnType(member);
          }
          for (const parameter of member.parameters ?? []) {
            yield this.fetchDeclaredType(parameter);
          }
        }
      }
    }
  }

  /** The plugins want to know what is imported from packages. */
  private getImportedNames({ moduleSpecifier, importClause }: any): any[] {
    const { ast } = this.modules;
    if (!importClause || moduleSpecifier.text?.startsWith('.')) {
      return [];
    }
    const { name, namedBindings } = importClause;
    return [
      ...(name ? [name] : []),
      ...(namedBindings && ast.isNamedImports(namedBindings)
        ? [...namedBindings.elements].map((element: any) => element.name)
        : []),
    ];
  }

  private *fetchImport(name: any): Question {
    const { SymbolFlags } = this.modules.api;
    let symbol = yield* this.fetch('getSymbolAtLocation', name, name);
    if (symbol && symbol.flags & SymbolFlags.Alias) {
      symbol = yield* this.fetch('getAliasedSymbol', symbol.id, symbol);
    }
    if (symbol) {
      const type = yield* this.fetch(
        'getDeclaredTypeOfSymbol',
        symbol.id,
        symbol,
      );
      yield* this.fetchTypeText(type);
    }
  }

  private *fetchDeclaredType(node: any): Question {
    yield* this.describe(yield* this.fetch('getTypeAtLocation', node, node));
    if (node.type) {
      yield* this.describe(
        yield* this.fetch('getTypeFromTypeNode', node.type, node.type),
      );
      for (const member of [node.type, ...(node.type.types ?? [])]) {
        yield* this.describe(
          yield* this.fetch('getTypeAtLocation', member, member),
        );
      }
    }
  }

  private *fetchReturnType(node: any): Question {
    const signature = yield* this.fetch(
      'getSignatureFromDeclaration',
      node,
      node,
    );
    yield* this.describe(
      yield* this.fetch('getReturnTypeOfSignature', signature, signature),
    );
  }

  /** What decides how a plugin writes down a type. */
  private *describe(type: any, depth = 0): Question {
    const { IndexKind, ObjectFlags, SymbolFlags, TypeFlags } = this.modules.api;
    if (this.describedTypes.has(type.id) || depth > MAX_TYPE_DEPTH) {
      return;
    }
    this.describedTypes.add(type.id);
    const symbol = yield* type.getSymbol.gen();
    if (symbol && symbol.flags & SymbolFlags.EnumMember) {
      const parent = yield* symbol.getParent.gen();
      yield* this.fetch('getDeclaredTypeOfSymbol', parent.id, parent);
    }
    if (symbol) {
      yield* this.fetch('getFullyQualifiedName', symbol.id, symbol);
    }
    yield* type.getAliasSymbol.gen();
    yield* this.fetchTypeText(type);
    for (const kind of [IndexKind.String, IndexKind.Number]) {
      const key = `${type.id}:${kind}`;
      const info = yield* this.fetch('getIndexInfoOfType', key, type, kind);
      if (info) {
        yield* type.getProperties.gen();
        yield* this.describe(info.valueType, depth + 1);
        break;
      }
    }
    if (type.flags & TypeFlags.UnionOrIntersection) {
      for (const member of yield* type.getTypes.gen()) {
        yield* this.describe(member, depth + 1);
      }
    } else if (type.objectFlags & ObjectFlags.Reference) {
      yield* type.getTarget.gen();
      const typeArguments = yield* this.fetch(
        'getTypeArguments',
        type.id,
        type,
      );
      for (const argument of typeArguments) {
        yield* this.describe(argument, depth + 1);
      }
    }
  }

  private fetchTypeText(type: any): Question {
    const key = `${type.id}:${this.textFlags}`;
    return this.fetch('typeToString', key, type, undefined, this.textFlags);
  }

  /** `get()` as part of a batch. */
  private *fetch(method: string, key: unknown, ...args: unknown[]): Question {
    const answers = this.getAnswers(method);
    if (!answers.has(key)) {
      answers.set(key, yield* this.checker[method].gen(...args));
    }
    return answers.get(key);
  }

  private getAnswers(method: string): Map<unknown, any> {
    let answers = this.answers.get(method);
    if (!answers) {
      answers = new Map();
      this.answers.set(method, answers);
    }
    return answers;
  }
}

/** One question that fails would end the batch with all the others. */
function* attempt(question: Question): Question {
  try {
    yield* question;
  } catch {
    // Asked again, and reported if need be, when a plugin wants to know.
  }
}

function* chunk<T>(items: readonly T[], size: number): Iterable<T[]> {
  for (let i = 0; i < items.length; i += size) {
    yield items.slice(i, i + size);
  }
}
