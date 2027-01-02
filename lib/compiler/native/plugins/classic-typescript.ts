import { CLI_ERRORS } from '../../../ui/index.js';
import type { NativeApi } from '../../interfaces/native-typescript.interface.js';
import { requiresExplicitImportExtensions } from '../../helpers/requires-explicit-import-extensions.js';
import { CompilerAnswers } from './compiler-answers.js';

/**
 * The part of the classic compiler API that `@nestjs/swagger` and
 * `@nestjs/graphql` use in their compiler plugins, on top of TypeScript 7.
 *
 * TypeScript 7 has nearly everything a plugin needs (syntax tree, node
 * factory, type checker), but under other names, with other parameters, and
 * with types and symbols whose details are fetched through methods. Plugins
 * get the object built here in place of the `typescript` package.
 *
 * Nodes are the ones of TypeScript 7. Types and symbols are wrapped, one
 * wrapper per type and symbol, since plugins compare them by identity.
 */

/** `typescript/sync` and `typescript/ast` of the installed TypeScript 7. */
export interface NativePluginModules {
  api: any;
  ast: any;
}

/** The connection to the compiler process, as far as plugins need it. */
export type NativePluginSession = Pick<NativeApi, 'batch' | 'printer'>;

export interface ClassicProgram {
  getCompilerOptions(): Record<string, any>;
  getTypeChecker(): any;
  getSourceFile(fileName: string): any;
  getSourceFileNames(): readonly string[];
  getSemanticDiagnostics(sourceFile: any): readonly unknown[];
  /** `ClassicTypeScript.namespace` with what it takes to print a file. */
  typescript: Record<string, any>;
  assertSupported(): void;
  /** Fetches what plugins are going to ask about these files. */
  prefetch(fileNames: readonly string[]): void;
}

export interface ClassicTypeScript {
  /** What `import * as ts from 'typescript'` gives a plugin. */
  namespace: Record<string, any>;
  createProgram(project: any, session?: NativePluginSession): ClassicProgram;
  /**
   * Throws if a plugin has used something that is not here. The plugins
   * catch errors and leave the property out, which nobody would notice.
   */
  assertSupported(): void;
}

/** Makes the use of a member that `target` does not have an error. */
type Strict = <T extends object>(name: string, target: T) => T;

/**
 * Used by the plugins to generate a `metadata.ts` only, which the `tsc`
 * builder does not do.
 */
const METADATA_ONLY = [
  'createProgram',
  'flattenDiagnosticMessageText',
  'getImpliedNodeFormatForFile',
  'getParsedCommandLineOfConfigFile',
  'resolveProjectReferencePath',
];

/** Plugins compare this with versions they no longer support. */
const CLASSIC_VERSION = '6.0';

const instances = new WeakMap<object, ClassicTypeScript>();

/**
 * The one all plugins of this process share: Node.js loads a plugin only
 * once, so it keeps the `typescript` it was loaded with.
 */
export function getClassicTypeScript(
  modules: NativePluginModules,
): ClassicTypeScript {
  let instance = instances.get(modules.api);
  if (!instance) {
    instance = createClassicTypeScript(modules);
    instances.set(modules.api, instance);
  }
  return instance;
}

export function createClassicTypeScript(
  modules: NativePluginModules,
): ClassicTypeScript {
  const { api, ast } = modules;
  const { SyntaxKind } = ast;
  let unsupported: Error | undefined;
  const strict: Strict = (name, target) =>
    new Proxy(target, {
      get(object, key, receiver) {
        if (typeof key === 'string' && !(key in object)) {
          unsupported ??= createUnsupportedError(`${name}.${key}`);
          throw unsupported;
        }
        return Reflect.get(object, key, receiver);
      },
    });
  const factory = strict('factory', createFactory(ast));
  addClassicNodeProperties(factory.createIdentifier('_'), SyntaxKind);

  const decoratable = new Set([
    SyntaxKind.Parameter,
    SyntaxKind.PropertyDeclaration,
    SyntaxKind.MethodDeclaration,
    SyntaxKind.GetAccessor,
    SyntaxKind.SetAccessor,
    SyntaxKind.ClassExpression,
    SyntaxKind.ClassDeclaration,
  ]);
  const parameterPropertyModifiers = new Set([
    SyntaxKind.PublicKeyword,
    SyntaxKind.PrivateKeyword,
    SyntaxKind.ProtectedKeyword,
    SyntaxKind.ReadonlyKeyword,
    SyntaxKind.OverrideKeyword,
  ]);
  const isDecorator = (node: any) => node.kind === SyntaxKind.Decorator;

  const namespace = {
    ...ast,
    SymbolFlags: api.SymbolFlags,
    TypeFlags: api.TypeFlags,
    ObjectFlags: api.ObjectFlags,
    TypeFormatFlags: api.TypeFormatFlags,
    ModuleKind: api.ModuleKind,
    ModuleResolutionKind: api.ModuleResolutionKind,
    IndexKind: api.IndexKind,
    SignatureKind: api.SignatureKind,
    version: `${CLASSIC_VERSION}.0`,
    versionMajorMinor: CLASSIC_VERSION,
    sys: {},
    factory,

    visitNode: (node: any, visitor: any, test?: any) =>
      ast.visitNode(node, visitor, test),
    visitEachChild: (node: any, visitor: any) =>
      keepNodeFormat(ast.visitEachChild(node, visitor), node),
    forEachChild: (node: any, visitNode: any, visitNodes?: any) =>
      node.forEachChild(visitNode, visitNodes),

    canHaveDecorators: (node: any) => decoratable.has(node.kind),
    canHaveModifiers: (node: any) => 'modifiers' in node,
    getDecorators: (node: any) => nonEmpty(node.modifiers?.filter(isDecorator)),
    getModifiers: (node: any) =>
      nonEmpty(node.modifiers?.filter((item: any) => !isDecorator(item))),
    getNameOfDeclaration: (node: any) => node.name,
    getLeadingCommentRanges: (text: string, pos: number) =>
      nonEmpty(ast.getLeadingCommentRanges(text, pos)),
    // No text is `undefined` in TypeScript 6.
    getTextOfJSDocComment: (comment: any) =>
      ast.getTextOfJSDocComment(comment) || undefined,
    getJSDocDeprecatedTag: (node: any) =>
      [...ast.getJSDocTags(node)].find(ast.isJSDocDeprecatedTag),

    isStringLiteralLike: (node: any) =>
      ast.isStringLiteral(node) || ast.isNoSubstitutionTemplateLiteral(node),
    isPropertySignature: ast.isPropertySignatureDeclaration,
    isMethodSignature: ast.isMethodSignatureDeclaration,
    isGetAccessor: ast.isGetAccessorDeclaration,
    isSetAccessor: ast.isSetAccessorDeclaration,
    isParameter: ast.isParameterDeclaration,
    isTypeAssertionExpression: ast.isTypeAssertion,
    isParameterPropertyDeclaration: (node: any, parent: any) =>
      ast.isParameterDeclaration(node) &&
      parent.kind === SyntaxKind.Constructor &&
      !!node.modifiers?.some((item: any) =>
        parameterPropertyModifiers.has(item.kind),
      ),

    ...Object.fromEntries(
      METADATA_ONLY.map((name) => [
        name,
        () => {
          throw createUnsupportedError(name);
        },
      ]),
    ),
  };

  const assertSupported = () => {
    if (unsupported) {
      throw unsupported;
    }
  };
  return {
    namespace,
    createProgram: (project, session) =>
      strict('program', {
        ...createProgram(modules, project, session, strict),
        typescript: { ...namespace, ...createPrinting(session) },
        assertSupported,
      }),
    assertSupported,
  };
}

/** TypeScript 7 prints in the compiler process, and needs no file for it. */
function createPrinting(session?: NativePluginSession) {
  return {
    NewLineKind: {},
    EmitHint: {},
    ScriptTarget: {},
    ScriptKind: {},
    createSourceFile: () => undefined,
    createPrinter: () => ({
      printNode: (_hint: unknown, node: unknown) =>
        session!.printer.printNode(node),
    }),
  };
}

export function createUnsupportedError(member: string): Error {
  return new Error(CLI_ERRORS.PLUGIN_API_UNSUPPORTED(member));
}

function nonEmpty<T>(items: Iterable<T> | undefined): T[] | undefined {
  const array = items ? [...items] : [];
  return array.length > 0 ? array : undefined;
}

/** The node factory with the parameters TypeScript 6 has. */
function createFactory({ factory, SyntaxKind }: any): any {
  const toName = (name: any) =>
    typeof name === 'string' ? factory.createIdentifier(name) : name;
  const keyword = (kind: number) => () => factory.createKeywordExpression(kind);
  return {
    ...factory,
    createNodeArray: (items: any[] = []) => factory.createNodeArray(items),
    createStringLiteral: (text: string) => factory.createStringLiteral(text, 0),
    createNumericLiteral: (value: string | number) =>
      factory.createNumericLiteral(String(value), 0),
    createTrue: keyword(SyntaxKind.TrueKeyword),
    createFalse: keyword(SyntaxKind.FalseKeyword),
    createNull: keyword(SyntaxKind.NullKeyword),
    createModifier: (kind: number) => factory.createToken(kind),
    createPropertyAssignment: (name: any, initializer: any) =>
      factory.createPropertyAssignment(
        undefined,
        toName(name),
        undefined,
        undefined,
        initializer,
      ),
    createCallExpression: (callee: any, typeArguments: any, args: any[] = []) =>
      factory.createCallExpression(
        toName(callee),
        undefined,
        typeArguments,
        args,
        0,
      ),
    updateCallExpression: (
      node: any,
      callee: any,
      typeArguments: any,
      args: any,
    ) =>
      factory.updateCallExpression(
        node,
        callee,
        node.questionDotToken,
        typeArguments,
        args,
      ),
    createPropertyAccessExpression: (expression: any, name: any) =>
      factory.createPropertyAccessExpression(
        toName(expression),
        undefined,
        toName(name),
        0,
      ),
    createImportEqualsDeclaration: (
      modifiers: any,
      isTypeOnly: boolean,
      name: any,
      reference: any,
    ) =>
      factory.createImportEqualsDeclaration(
        modifiers,
        isTypeOnly,
        toName(name),
        reference,
      ),
    createExportAssignment: (
      modifiers: any,
      isExportEquals: boolean | undefined,
      expression: any,
    ) =>
      factory.createExportAssignment(
        modifiers,
        isExportEquals,
        undefined,
        expression,
      ),
    createImportClause: (isTypeOnly: boolean, name: any, bindings: any) =>
      factory.createImportClause(
        isTypeOnly ? SyntaxKind.TypeKeyword : undefined,
        name,
        bindings,
      ),
    updateSourceFile: (node: any, statements: any[]) =>
      keepNodeFormat(
        factory.updateSourceFile(node, statements, node.endOfFileToken),
        node,
      ),
  };
}

/** For a second plugin, which gets the source file the first one returned. */
function keepNodeFormat(updated: any, node: any): any {
  if (updated !== node && 'impliedNodeFormat' in node) {
    const { impliedNodeFormat: value } = node;
    Object.defineProperty(updated, 'impliedNodeFormat', { value });
  }
  return updated;
}

const extendedPrototypes = new WeakSet<object>();

/**
 * TypeScript 7 keeps the "?" or "!" after a name in one `postfixToken`, and
 * calls the text of an identifier only `text`. Parsed and created nodes are
 * of different classes, so this runs once for each of them.
 */
function addClassicNodeProperties(node: any, SyntaxKind: any) {
  const prototype = Object.getPrototypeOf(node);
  if (extendedPrototypes.has(prototype)) {
    return;
  }
  extendedPrototypes.add(prototype);
  const { get: getQuestionToken } =
    findProperty(prototype, 'questionToken') ?? {};
  Object.defineProperties(prototype, {
    questionToken: {
      configurable: true,
      get(this: any) {
        const token = getQuestionToken?.call(this) ?? this.postfixToken;
        return token?.kind === SyntaxKind.QuestionToken ? token : undefined;
      },
    },
    escapedText: {
      configurable: true,
      get(this: any) {
        return this.text;
      },
    },
  });
}

function findProperty(prototype: any, name: string) {
  for (let item = prototype; item; item = Object.getPrototypeOf(item)) {
    const property = Object.getOwnPropertyDescriptor(item, name);
    if (property) {
      return property;
    }
  }
  return undefined;
}

function createProgram(
  modules: NativePluginModules,
  project: any,
  session: NativePluginSession | undefined,
  strict: Strict,
): Omit<ClassicProgram, 'typescript' | 'assertSupported'> {
  const { ast } = modules;
  const { program } = project;
  const answers = new CompilerAnswers(
    modules,
    program,
    project.checker,
    session,
  );
  const checker = createTypeChecker(modules, project, answers, strict);
  const files = new Map<string, any>();
  return {
    getCompilerOptions: () => program.getCompilerOptions(),
    getTypeChecker: () => checker,
    getSourceFile: (fileName) => {
      if (!files.has(fileName)) {
        const file = program.getSourceFile(fileName);
        if (file) {
          addClassicNodeProperties(file, ast.SyntaxKind);
          if (file.statements.length > 0) {
            addClassicNodeProperties(file.statements[0], ast.SyntaxKind);
          }
          Object.defineProperty(file, 'impliedNodeFormat', {
            configurable: true,
            value: getImpliedNodeFormat(program, fileName),
          });
        }
        files.set(fileName, file);
      }
      return files.get(fileName);
    },
    prefetch: (fileNames) => {
      const options = program.getCompilerOptions();
      answers.prefetch(fileNames, (name) => hasNodeFormat(options, name));
    },
    getSourceFileNames: () => program.getSourceFileNames(),
    getSemanticDiagnostics: ({ fileName }) =>
      program.getSemanticDiagnostics([fileName]),
  };
}

/**
 * TypeScript 6 sets the format only where Node.js decides it: by extension,
 * or by the nearest package.json with a Node.js module resolution.
 */
function getImpliedNodeFormat(
  program: any,
  fileName: string,
): number | undefined {
  return hasNodeFormat(program.getCompilerOptions(), fileName)
    ? program.getSourceFileMetadata(fileName)?.impliedNodeFormat || undefined
    : undefined;
}

function hasNodeFormat(options: any, fileName: string): boolean {
  return (
    requiresExplicitImportExtensions(options) || /\.[cm]ts$/.test(fileName)
  );
}

function createTypeChecker(
  { api, ast }: NativePluginModules,
  project: any,
  answers: CompilerAnswers,
  strict: Strict,
) {
  const { checker } = project;
  const { SyntaxKind } = ast;
  const { TypeFlags, ObjectFlags, SymbolFlags } = api;

  const types = new Map<number, ClassicType>();
  const symbols = new Map<number, ClassicSymbol>();
  const typesOfNodes = new WeakMap<object, ClassicType>();

  const wrapType = (type: any): ClassicType =>
    type &&
    getOrCreate(types, type.id, () => strict('type', new ClassicType(type)));
  const wrapSymbol = (symbol: any): ClassicSymbol =>
    symbol &&
    getOrCreate(symbols, symbol.id, () =>
      strict('symbol', new ClassicSymbol(symbol)),
    );
  const wrapTable = (table: ReadonlyMap<string, any>) =>
    new Map([...table].map(([name, symbol]) => [name, wrapSymbol(symbol)]));

  class ClassicSymbol {
    public readonly flags: number;
    public readonly name: string;
    public readonly escapedName: string;

    constructor(public readonly native: any) {
      this.flags = native.flags;
      this.name = native.name;
      this.escapedName = native.escapedName;
    }

    get parent() {
      return memoize(this, 'parent', wrapSymbol(this.native.getParent()));
    }
    get exports() {
      return memoize(this, 'exports', wrapTable(this.native.getExports()));
    }
    get members() {
      return memoize(this, 'members', wrapTable(this.native.getMembers()));
    }
    get valueDeclaration() {
      return memoize(
        this,
        'valueDeclaration',
        this.native.valueDeclaration?.resolve(project),
      );
    }
    get declarations(): any[] {
      return memoize(
        this,
        'declarations',
        this.native.declarations.map((item: any) => item.resolve(project)),
      );
    }
    /**
     * TypeScript 6 sets it when the checker finds a symbol by its name and
     * the symbol is not a global one. Plugins only ask about the type of a
     * property, to know a type that its file declares but does not export.
     */
    get isReferenced() {
      const [declaration] = this.declarations;
      return (
        !!declaration?.name &&
        !this.parent &&
        !!declaration.getSourceFile().externalModuleIndicator
      );
    }
    getName() {
      return this.name;
    }
    getEscapedName() {
      return this.escapedName;
    }
    getDeclarations() {
      return this.declarations;
    }
  }

  class ClassicType {
    public readonly flags: number;
    public readonly objectFlags: number;
    public readonly value: string | number | undefined;
    public readonly intrinsicName: string | undefined;
    /** Where the type was written, for the order of its literals. */
    public typeNode?: any;

    constructor(public readonly native: any) {
      this.flags = native.flags;
      this.objectFlags = native.objectFlags ?? 0;
      this.value = native.value;
      this.intrinsicName = native.intrinsicName;
    }

    get symbol() {
      return memoize(this, 'symbol', wrapSymbol(this.native.getSymbol()));
    }
    get aliasSymbol() {
      return memoize(
        this,
        'aliasSymbol',
        wrapSymbol(this.native.getAliasSymbol()),
      );
    }
    get aliasTypeArguments() {
      return memoize(
        this,
        'aliasTypeArguments',
        nonEmpty(this.native.getAliasTypeArguments())?.map(wrapType),
      );
    }
    get typeArguments(): ClassicType[] | undefined {
      return memoize(
        this,
        'typeArguments',
        this.objectFlags & ObjectFlags.Reference
          ? withTypeNodes(
              answers
                .get('getTypeArguments', this.native.id, this.native)
                .map(wrapType),
              getWrittenTypeArguments(
                this.typeNode ?? getAliasedTypeNode(this.aliasSymbol),
              ),
            )
          : undefined,
      );
    }
    /** The generic type or the tuple type this one is an instance of. */
    get target(): ClassicType | undefined {
      return memoize(
        this,
        'target',
        this.objectFlags & ObjectFlags.Reference
          ? wrapType(this.native.getTarget())
          : undefined,
      );
    }
    get types(): ClassicType[] | undefined {
      return memoize(
        this,
        'types',
        this.isUnionOrIntersection()
          ? inWrittenOrder(this, this.native.getTypes().map(wrapType))
          : undefined,
      );
    }
    getSymbol() {
      return this.symbol;
    }
    getProperties() {
      return this.native.getProperties().map(wrapSymbol);
    }
    getCallSignatures(): readonly any[] {
      return checker.getSignaturesOfType(this.native, api.SignatureKind.Call);
    }
    isClass() {
      return !!(this.objectFlags & ObjectFlags.Class);
    }
    isClassOrInterface() {
      return !!(this.objectFlags & ObjectFlags.ClassOrInterface);
    }
    isIntersection() {
      return !!(this.flags & TypeFlags.Intersection);
    }
    isStringLiteral() {
      return !!(this.flags & TypeFlags.StringLiteral);
    }
    isNumberLiteral() {
      return !!(this.flags & TypeFlags.NumberLiteral);
    }
    isLiteral() {
      return !!(this.flags & TypeFlags.StringOrNumberLiteral);
    }
    isUnion() {
      return !!(this.flags & TypeFlags.Union);
    }
    isUnionOrIntersection() {
      return !!(this.flags & (TypeFlags.Union | TypeFlags.Intersection));
    }
  }

  /**
   * TypeScript 7 sorts the members of a union, TypeScript 6 has literals in
   * the order they were written. That order ends up in the `enum` of an
   * OpenAPI schema, so it is taken from the source again.
   */
  const inWrittenOrder = (
    union: ClassicType,
    members: ClassicType[],
  ): ClassicType[] => {
    const literals = members.filter(
      ({ value, flags }) =>
        value !== undefined && !(flags & TypeFlags.EnumLiteral),
    );
    if (!union.isUnion() || literals.length < 2) {
      return members;
    }
    const written = [
      // These two exist in TypeScript 6 before it reads any source.
      '',
      0,
      ...getWrittenLiterals(
        union.typeNode ?? getAliasedTypeNode(union.aliasSymbol),
      ),
    ];
    const rank = ({ value }: ClassicType) => {
      const index = written.indexOf(value!);
      return index < 0 ? written.length : index;
    };
    return [...members].sort((a, b) => rank(a) - rank(b));
  };

  /** The literals of a type or of a constant, in the order of the source. */
  const getWrittenLiterals = (
    node: any,
    seen = new Set<any>(),
  ): Array<string | number> => {
    if (!node || seen.has(node)) {
      return [];
    }
    seen.add(node);
    const visit = (...nodes: any[]) =>
      nodes.flatMap((item) => getWrittenLiterals(item, seen));
    const visitDeclaration = (symbol: ClassicSymbol | undefined) => {
      const { type, initializer } = getValueDeclaration(symbol) ?? {};
      return visit(type, initializer);
    };

    switch (node.kind) {
      case SyntaxKind.StringLiteral:
      case SyntaxKind.NoSubstitutionTemplateLiteral:
        return [node.text];
      case SyntaxKind.NumericLiteral:
        return [Number(node.text)];
      case SyntaxKind.PrefixUnaryExpression:
        // TypeScript 6 comes across the positive number first.
        return visit(node.operand).flatMap((value) => [value, -value]);
      case SyntaxKind.LiteralType:
        return visit(node.literal);
      case SyntaxKind.UnionType:
        return visit(...node.types);
      case SyntaxKind.TupleType:
      case SyntaxKind.ArrayLiteralExpression:
        return visit(...node.elements);
      case SyntaxKind.TypeLiteral:
        return visit(...node.members);
      case SyntaxKind.ObjectLiteralExpression:
        return visit(...node.properties);
      case SyntaxKind.ParenthesizedType:
      case SyntaxKind.NamedTupleMember:
      case SyntaxKind.PropertySignature:
        return visit(node.type);
      case SyntaxKind.PropertyAssignment:
        return visit(node.initializer);
      case SyntaxKind.AsExpression:
      case SyntaxKind.SatisfiesExpression:
        return visit(node.expression, node.type);
      case SyntaxKind.ParenthesizedExpression:
      case SyntaxKind.SpreadElement:
      case SyntaxKind.SpreadAssignment:
        return visit(node.expression);
      case SyntaxKind.Identifier:
      case SyntaxKind.PropertyAccessExpression:
        return visitDeclaration(getSymbol(node));
      case SyntaxKind.TypeQuery:
        return visitDeclaration(getSymbol(node.exprName));
      case SyntaxKind.TypeReference:
        return visit(
          getAliasedTypeNode(getSymbol(node.typeName)),
          ...(node.typeArguments ?? []),
        );
      case SyntaxKind.TypeOperator:
        return node.operator === SyntaxKind.KeyOfKeyword
          ? getPropertyKeys(node.type)
          : visit(node.type);
      case SyntaxKind.IndexedAccessType: {
        const keys = visit(node.indexType);
        const properties = keys.length
          ? getProperties(node.objectType).filter(({ name }) =>
              keys.some((key) => String(key) === name),
            )
          : [];
        return properties.length
          ? properties.flatMap(visitDeclaration)
          : visit(node.objectType);
      }
      default:
        return [];
    }
  };

  const getProperties = (node: any): ClassicSymbol[] =>
    typeChecker.getTypeFromTypeNode(node).getProperties();

  const getPropertyKeys = (node: any): Array<string | number> =>
    getProperties(node).flatMap(({ name }) =>
      String(Number(name)) === name ? [Number(name), name] : [name],
    );

  const getSymbol = (node: any): ClassicSymbol | undefined =>
    resolveAlias(typeChecker.getSymbolAtLocation(node));

  /** A type and a constant can share a name, and so a symbol. */
  const getAliasedTypeNode = (symbol: ClassicSymbol | undefined): any =>
    symbol?.declarations.find(
      ({ kind }: any) => kind === SyntaxKind.TypeAliasDeclaration,
    )?.type;

  const getValueDeclaration = (symbol: ClassicSymbol | undefined): any =>
    symbol?.declarations.find(
      ({ kind }: any) => kind !== SyntaxKind.TypeAliasDeclaration,
    );

  /** The nodes between "<" and ">", or the one before "[]". */
  const getWrittenTypeArguments = (node: any): any[] => {
    switch (node?.kind) {
      case SyntaxKind.ParenthesizedType:
      case SyntaxKind.TypeOperator:
        return getWrittenTypeArguments(node.type);
      case SyntaxKind.ArrayType:
        return [node.elementType];
      case SyntaxKind.TypeReference:
        return node.typeArguments
          ? [...node.typeArguments]
          : getWrittenTypeArguments(
              getAliasedTypeNode(getSymbol(node.typeName)),
            );
      default:
        return [];
    }
  };

  const withTypeNodes = (types: ClassicType[], nodes: any[]) => {
    types.forEach((type, index) => {
      type.typeNode ??= nodes[index];
    });
    return types;
  };

  const resolveAlias = (symbol: ClassicSymbol | undefined) =>
    symbol && symbol.flags & SymbolFlags.Alias
      ? typeChecker.getAliasedSymbol(symbol)
      : symbol;

  const wrapTypeOfNode = (type: any, node: any) => {
    const wrapped = wrapType(type);
    if (
      wrapped?.isUnion() ||
      (wrapped && wrapped.objectFlags & ObjectFlags.Reference)
    ) {
      wrapped.typeNode ??= isTypeNode(node) ? node : node.type;
    }
    return wrapped;
  };
  const isTypeNode = ({ kind }: any) =>
    kind === SyntaxKind.UnionType ||
    kind === SyntaxKind.ArrayType ||
    kind === SyntaxKind.TypeOperator ||
    kind === SyntaxKind.TypeReference ||
    kind === SyntaxKind.IndexedAccessType ||
    kind === SyntaxKind.TypeQuery ||
    kind === SyntaxKind.ParenthesizedType;

  const typeChecker = strict('typeChecker', {
    getTypeAtLocation: (node: any) => {
      if (!node) {
        // A property without a type annotation. TypeScript 6 gives its error
        // type for no node, which is "any" to plugins.
        return wrapType(answers.get('getAnyType', undefined));
      }
      return getOrCreate(typesOfNodes, node, () =>
        wrapTypeOfNode(answers.get('getTypeAtLocation', node, node), node),
      );
    },
    getTypeFromTypeNode: (node: any) =>
      wrapTypeOfNode(answers.get('getTypeFromTypeNode', node, node), node),
    getSymbolAtLocation: (node: any) => {
      // A plugin also asks about a file it has edited.
      const parsed = ast.getOriginalNode(node);
      return wrapSymbol(answers.get('getSymbolAtLocation', parsed, parsed));
    },
    getAliasedSymbol: (symbol: ClassicSymbol) =>
      wrapSymbol(
        answers.get('getAliasedSymbol', symbol.native.id, symbol.native),
      ),
    getDeclaredTypeOfSymbol: (symbol: ClassicSymbol) =>
      wrapType(
        answers.get('getDeclaredTypeOfSymbol', symbol.native.id, symbol.native),
      ),
    getSignatureFromDeclaration: (node: any) =>
      answers.get('getSignatureFromDeclaration', node, node),
    getReturnTypeOfSignature: (signature: any) =>
      wrapType(answers.get('getReturnTypeOfSignature', signature, signature)),
    getNonNullableType: (type: ClassicType) =>
      wrapType(answers.get('getNonNullableType', type.native.id, type.native)),
    getApparentType: (type: ClassicType) =>
      wrapType(answers.get('getApparentType', type.native.id, type.native)),
    getIndexInfoOfType: (type: ClassicType, kind: number) => {
      const info = answers.getIndexInfo(type.native, kind);
      return info && { ...info, type: wrapType(info.valueType) };
    },
    getIndexTypeOfType: (type: ClassicType, kind: number) =>
      wrapType(answers.getIndexInfo(type.native, kind)?.valueType),
    getFullyQualifiedName: ({ native }: ClassicSymbol): string =>
      answers.get('getFullyQualifiedName', native.id, native),
    getExportsOfModule: (symbol: ClassicSymbol) =>
      checker.getExportsOfModule(symbol.native).map(wrapSymbol),
    getConstantValue: (node: any) => checker.getConstantValue(node),
    typeToString: (type: ClassicType, node?: any, flags?: number) =>
      node
        ? checker.typeToString(type.native, node, flags)
        : answers.getTypeText(type.native, flags),
  });
  return typeChecker;
}

function getOrCreate<K, V>(
  cache: { get(key: K): V | undefined; set(key: K, value: V): unknown },
  key: K,
  create: () => V,
): V {
  let value = cache.get(key);
  if (value === undefined) {
    value = create();
    cache.set(key, value);
  }
  return value;
}

/** Each of these is a request to the compiler process, so ask only once. */
function memoize<T>(target: object, name: string, value: T): T {
  Object.defineProperty(target, name, { value });
  return value;
}
