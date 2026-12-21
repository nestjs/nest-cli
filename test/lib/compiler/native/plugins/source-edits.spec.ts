import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  SourceEditor,
  toText,
} from '../../../../../lib/compiler/native/plugins/source-edits.js';

const { factory } = ts;

/** The classic syntax tree is close enough to the one of TypeScript 7. */
function edit(source: string, transform: ts.TransformerFactory<ts.SourceFile>) {
  const file = ts.createSourceFile(
    'a.ts',
    source,
    ts.ScriptTarget.ES2022,
    true,
  );
  const {
    transformed: [result],
  } = ts.transform(file, [transform]);
  return toText(new SourceEditor(ts).getPieces(result), source);
}

const forEachClass =
  (
    update: (node: ts.ClassDeclaration) => ts.Node,
  ): ts.TransformerFactory<ts.SourceFile> =>
  (context) => {
    const visit = (node: ts.Node): ts.Node =>
      ts.isClassDeclaration(node)
        ? update(node)
        : ts.visitEachChild(node, visit, context);
    return (file) => ts.visitNode(file, visit) as ts.SourceFile;
  };

const addMethod = forEachClass((node) =>
  factory.updateClassDeclaration(
    node,
    node.modifiers,
    node.name,
    node.typeParameters,
    node.heritageClauses,
    [
      ...node.members,
      factory.createMethodDeclaration(
        [factory.createModifier(ts.SyntaxKind.StaticKeyword)],
        undefined,
        'meta',
        undefined,
        undefined,
        [],
        undefined,
        factory.createBlock([
          factory.createReturnStatement(
            factory.createObjectLiteralExpression([
              factory.createPropertyAssignment(
                'a',
                factory.createStringLiteral('"ż"'),
              ),
            ]),
          ),
        ]),
      ),
    ],
  ),
);

const addImports =
  (...statements: ts.Statement[]): ts.TransformerFactory<ts.SourceFile> =>
  () =>
  (file) =>
    factory.updateSourceFile(file, [...statements, ...file.statements]);

const namespaceImport = (name: string, from: string) =>
  factory.createImportDeclaration(
    undefined,
    factory.createImportClause(
      false,
      undefined,
      factory.createNamespaceImport(factory.createIdentifier(name)),
    ),
    factory.createStringLiteral(from),
  );

describe('SourceEditor', () => {
  it('leaves everything but the added member as it was written', () => {
    expect(edit('class A {\n  b  =  1 // no semicolon\n}\nfoo( )', addMethod))
      .toBe(`class A {
  b  =  1 // no semicolon

static meta() {
return { a: "\\"\\u017C\\"" };
}
}
foo( )`);
  });

  it('adds a member to a class without any', () => {
    expect(edit('class A {}', addMethod)).toContain('class A {\nstatic meta()');
  });

  it('edits a class inside other nodes', () => {
    const text = edit('if (x) { /* 1 */ class A {} } // 2', addMethod);
    expect(text).toMatch(/^if \(x\) \{ \/\* 1 \*\/ class A \{\nstatic meta/);
    expect(text).toMatch(/\} \} \/\/ 2$/);
  });

  it('adds decorators, and moves and changes the existing ones', () => {
    const text = edit(
      '@One() @Two(x /* y */) export class A {}',
      forEachClass((node) => {
        const [one, two, ...modifiers] = node.modifiers!;
        const call = (two as ts.Decorator).expression as ts.CallExpression;
        return factory.updateClassDeclaration(
          node,
          [
            factory.updateDecorator(
              two as ts.Decorator,
              factory.updateCallExpression(call, call.expression, undefined, [
                ...call.arguments,
                factory.createNumericLiteral(3),
              ]),
            ),
            one,
            factory.createDecorator(factory.createIdentifier('three')),
            ...modifiers,
          ],
          node.name,
          node.typeParameters,
          node.heritageClauses,
          node.members,
        );
      }),
    );
    expect(text).toBe('@Two(x, 3 /* y */) @One() @three export class A {}');
  });

  describe('imports', () => {
    const add = addImports(namespaceImport('lib', './lib.js'));

    it('go below a "#!" line and the comment at the top of the file', () => {
      expect(edit('#!/bin/node\n// license\n\n/** A */\nlib.a;', add)).toBe(
        '#!/bin/node\n// license\nimport "./lib.js";\n\n/** A */\nlib.a;',
      );
    });

    it('go above a comment that belongs to the first statement', () => {
      expect(edit('/** A */\nfoo;', add)).toBe(
        'import "./lib.js";\n/** A */\nfoo;',
      );
    });

    it('keep their name only if the plugin uses it', () => {
      const use = factory.createExpressionStatement(
        factory.createIdentifier('lib.a'),
      );
      const statement = factory.createReturnStatement(use.expression);
      expect(
        edit('foo;', addImports(namespaceImport('lib', './lib.js'), statement)),
      ).toBe('import * as lib from "./lib.js";\nreturn lib.a;\nfoo;');
    });
  });

  it('reports what it cannot write instead of leaving it out', () => {
    const statement = factory.createDebuggerStatement();
    const run = () =>
      edit(
        'foo;',
        addImports(
          factory.createWithStatement(factory.createIdentifier('a'), statement),
        ),
      );
    expect(run).toThrow('"WithStatement"');
  });
});
