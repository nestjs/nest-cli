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
  });
  const program = classic.createProgram({
    checker: {
      getTypeAtLocation: (node: any) => types[node.getText()](type),
      getAnyType: () => type(1, { flags: ts.TypeFlags.Any }),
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
