import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { createClassicTypeScript } from '../../../../../lib/compiler/native/plugins/classic-typescript.js';

/**
 * Only the parts that need no TypeScript 7; the e2e suite compares complete
 * builds of both plugins with TypeScript 6.
 */
function setup(types: Record<string, any> = {}) {
  class Identifier {}
  const classic = createClassicTypeScript({
    api: ts,
    ast: { ...ts, factory: { createIdentifier: () => new Identifier() } },
  });
  const type = (id: number, value: any) => ({
    id,
    ...value,
    getTypes: () => value.types,
    getAliasSymbol: () => undefined,
    getSymbol: () => value.symbol,
    getTarget: () => value.target,
  });
  const program = classic.createProgram({
    checker: {
      getTypeAtLocation: (node: any) => types[node.getText()](type),
      getAnyType: () => type(1, { flags: ts.TypeFlags.Any }),
      getTypeArguments: ({ typeArguments }: any) => typeArguments,
      getIndexInfoOfType: ({ elementType }: any) =>
        elementType && { valueType: elementType },
      getFullyQualifiedName: ({ fullName }: any) => fullName,
      getSignaturesOfType: ({ signatures }: any, kind: number) =>
        kind === ts.SignatureKind.Call ? signatures : [],
    },
    program: { getCompilerOptions: () => ({}) },
  });
  return { classic, checker: program.getTypeChecker() };
}

function getTypeNode(text: string): any {
  const file = ts.createSourceFile(
    'a.ts',
    `type T = ${text};`,
    ts.ScriptTarget.ES2022,
    true,
  );
  return (file.statements[0] as ts.TypeAliasDeclaration).type;
}

describe('createClassicTypeScript', () => {
  it('gives the members of a union in the order of TypeScript 6', () => {
    const literal = (value: any) => ({
      flags:
        typeof value === 'string'
          ? ts.TypeFlags.StringLiteral
          : ts.TypeFlags.NumberLiteral,
      value,
    });
    const union =
      (...values: any[]) =>
      (type: any) =>
        type(100, {
          flags: ts.TypeFlags.Union,
          types: values.map((value, index) => type(index + 2, literal(value))),
        });
    const values = (text: string, ...sorted: any[]) =>
      setup({ [text]: union(...sorted) })
        .checker.getTypeAtLocation(getTypeNode(text))
        .types.map((item: any) => item.value);

    expect(values(`'small' | ('large' | 'a')`, 'a', 'large', 'small')).toEqual([
      'small',
      'large',
      'a',
    ]);
    expect(values('-1 | 0 | 1', -1, 0, 1)).toEqual([0, 1, -1]);
  });

  it('gives the literals of an array in the order of TypeScript 6', () => {
    const getArray = (type: any) => {
      const literal = (id: number, value: string) =>
        type(id, { flags: ts.TypeFlags.StringLiteral, value });
      const element = type(4, {
        flags: ts.TypeFlags.Union,
        types: [literal(2, 'a'), literal(3, 'z')],
      });
      return type(5, {
        flags: ts.TypeFlags.Object,
        objectFlags: ts.ObjectFlags.Reference,
        typeArguments: [element],
      });
    };
    for (const text of [
      `('z' | 'a')[]`,
      `readonly ('z' | 'a')[]`,
      `Array<'z' | 'a'>`,
    ]) {
      const { checker } = setup({ [text]: getArray });
      const [element] = checker.getTypeAtLocation(
        getTypeNode(text),
      ).typeArguments;
      expect(element.types.map((item: any) => item.value)).toEqual(['z', 'a']);
    }
  });

  it('gives the elements of a tuple', () => {
    const { checker } = setup({
      '[string]': (type: any) => {
        const target = type(3, {
          flags: ts.TypeFlags.Object,
          objectFlags: ts.ObjectFlags.Tuple | ts.ObjectFlags.Reference,
        });
        return type(2, {
          flags: ts.TypeFlags.Object,
          objectFlags: ts.ObjectFlags.Reference,
          target,
          elementType: type(4, { flags: ts.TypeFlags.String }),
        });
      },
      string: (type: any) => type(4, { flags: ts.TypeFlags.String }),
    });
    const tuple = checker.getTypeAtLocation(getTypeNode('[string]'));
    const element = checker.getTypeAtLocation(getTypeNode('string'));

    expect(tuple.target.objectFlags & ts.ObjectFlags.Tuple).toBeTruthy();
    expect(checker.getIndexTypeOfType(tuple, ts.IndexKind.Number)).toBe(
      element,
    );
    expect(element.target).toBeUndefined();
    expect(
      checker.getIndexTypeOfType(element, ts.IndexKind.Number),
    ).toBeUndefined();
  });

  it('gives the full name and the call signatures of a type', () => {
    const { checker } = setup({
      'Temporal.Instant': (type: any) =>
        type(2, {
          flags: ts.TypeFlags.Object,
          symbol: { id: 1, fullName: 'Temporal.Instant' },
          signatures: [{}],
        }),
    });
    const type = checker.getTypeAtLocation(getTypeNode('Temporal.Instant'));

    expect(checker.getFullyQualifiedName(type.symbol)).toBe('Temporal.Instant');
    expect(type.getCallSignatures()).toHaveLength(1);
  });

  it('returns the same object for the same type', () => {
    const { checker } = setup({
      string: (type: any) => type(7, { flags: ts.TypeFlags.String }),
    });
    expect(checker.getTypeAtLocation(getTypeNode('string'))).toBe(
      checker.getTypeAtLocation(getTypeNode('string')),
    );
  });

  it('takes a property without a type annotation as "any"', () => {
    expect(setup().checker.getTypeAtLocation(undefined).flags).toBe(
      ts.TypeFlags.Any,
    );
  });

  it('reports a missing member even if the plugin catches the error', () => {
    const { classic, checker } = setup();
    expect(() => classic.assertSupported()).not.toThrow();
    try {
      checker.getSomethingNew();
    } catch {
      // Both plugins leave the property out and go on.
    }
    expect(() => classic.assertSupported()).toThrow(
      '"typeChecker.getSomethingNew"',
    );
  });

  it('knows a type that a file declares but does not export', () => {
    const file = ts.createSourceFile(
      'a.ts',
      `class Local {}\nexport class Exported {}`,
      ts.ScriptTarget.ES2022,
      true,
    );
    const moduleSymbol = { id: 1, name: '"a"', declarations: [] };
    const getSymbol = (index: number, parent?: object) => ({
      id: index + 2,
      declarations: [{ resolve: () => file.statements[index] }],
      getParent: () => parent,
    });
    const symbols = [getSymbol(0), getSymbol(1, moduleSymbol)];
    const classic = createClassicTypeScript({
      api: ts,
      ast: { ...ts, factory: { createIdentifier: () => new (class {})() } },
    });
    const checker = classic
      .createProgram({
        checker: {
          getSymbolAtLocation: (node: any) =>
            symbols[file.statements.indexOf(node)],
        },
        program: { getCompilerOptions: () => ({}) },
      })
      .getTypeChecker();
    const isReferenced = () =>
      file.statements.map(
        (node) => checker.getSymbolAtLocation(node).isReferenced,
      );

    expect(isReferenced()).toEqual([true, false]);
  });
});
