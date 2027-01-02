import * as ts from 'typescript';
import { beforeEach, describe, expect, it } from 'vitest';
import { CompilerAnswers } from '../../../../../lib/compiler/native/plugins/compiler-answers.js';

/**
 * A compiler process that writes down what it is asked. The e2e suite
 * compares complete builds of both plugins with TypeScript 6.
 */
describe('CompilerAnswers', () => {
  let asked: string[];
  let batches: number;
  let failing: string | undefined;
  let batchFails: boolean;
  let file: ts.SourceFile;
  let answers: CompilerAnswers;

  const answer = (method: string, result: (...args: any[]) => unknown) => {
    const ask = (...args: any[]) => {
      asked.push(method);
      if (method === failing) {
        throw new Error('failed');
      }
      return result(...args);
    };
    return Object.assign(ask, {
      gen: function* (...args: any[]): Generator<any, any, any> {
        yield;
        return ask(...args);
      },
    });
  };
  const type = {
    id: 1,
    flags: ts.TypeFlags.String,
    getSymbol: answer('getSymbol', () => undefined),
    getAliasSymbol: answer('getAliasSymbol', () => undefined),
  };

  beforeEach(() => {
    asked = [];
    batches = 0;
    failing = undefined;
    batchFails = false;
    file = ts.createSourceFile(
      'a.dto.ts',
      `import { B } from 'b';
       import { C } from './c.js';
       export class A { name: string; find(id: string): string {} }`,
      ts.ScriptTarget.ES2022,
      true,
    );
    const symbol = { id: 1, flags: ts.SymbolFlags.Class };
    const signature = {};
    answers = new CompilerAnswers(
      {
        api: { ...ts },
        ast: ts,
      },
      {
        getSourceFile: answer('getSourceFile', () => file),
        getSourceFileMetadata: answer('getSourceFileMetadata', () => ({})),
      },
      {
        getTypeAtLocation: answer('getTypeAtLocation', () => type),
        getTypeFromTypeNode: answer('getTypeFromTypeNode', () => type),
        getSymbolAtLocation: answer('getSymbolAtLocation', () => symbol),
        getDeclaredTypeOfSymbol: answer('getDeclaredTypeOfSymbol', () => type),
        getSignatureFromDeclaration: answer(
          'getSignatureFromDeclaration',
          () => signature,
        ),
        getReturnTypeOfSignature: answer(
          'getReturnTypeOfSignature',
          () => type,
        ),
        getIndexInfoOfType: answer('getIndexInfoOfType', () => undefined),
        typeToString: answer('typeToString', () => 'string'),
      },
      {
        batch: (...requests) => {
          if (batchFails) {
            throw new TypeError('batch is not a function');
          }
          batches++;
          requests.forEach((request) => {
            while (!request.next().done);
          });
          return [];
        },
        printer: { printNode: () => '' },
      },
    );
  });

  const getProperty = () =>
    (file.statements[2] as ts.ClassDeclaration)
      .members[0] as ts.PropertyDeclaration;
  const askLikePlugins = () => {
    const property = getProperty();
    const node = property.type!;
    return [
      answers.get('getTypeAtLocation', property, property),
      answers.get('getTypeAtLocation', node, node),
      answers.get('getTypeFromTypeNode', node, node),
      answers.getIndexInfo(type, ts.IndexKind.String),
      answers.getIndexInfo(type, ts.IndexKind.Number),
    ];
  };

  it('asks only once, also when there is no answer', () => {
    expect(answers.getIndexInfo(type, 0)).toBeUndefined();
    expect(answers.getIndexInfo(type, 0)).toBeUndefined();
    expect(answers.getIndexInfo(type, 1)).toBeUndefined();
    expect(asked).toEqual(['getIndexInfoOfType', 'getIndexInfoOfType']);
  });

  it('asks nothing again that it has fetched', () => {
    answers.prefetch(['a.dto.ts'], () => true);
    expect(batches).toBe(2);
    expect(asked).toContain('getSourceFileMetadata');
    expect(asked).toContain('getReturnTypeOfSignature');
    asked = [];
    expect(askLikePlugins()).toEqual([type, type, type, undefined, undefined]);
    expect(asked).toEqual([]);
  });

  it('asks about imports from packages only', () => {
    answers.prefetch(['a.dto.ts'], () => false);
    expect(asked.filter((item) => item === 'getSymbolAtLocation')).toHaveLength(
      1,
    );
    expect(asked).not.toContain('getSourceFileMetadata');
  });

  it('asks again what failed, and fetches the rest', () => {
    failing = 'getTypeFromTypeNode';
    answers.prefetch(['a.dto.ts'], () => false);
    expect(asked).toContain('getReturnTypeOfSignature');
    const node = getProperty().type;
    expect(() => answers.get('getTypeFromTypeNode', node, node)).toThrow(
      'failed',
    );
    failing = undefined;
    expect(answers.get('getTypeFromTypeNode', node, node)).toBe(type);
  });

  it('goes on without a compiler that can answer in batches', () => {
    batchFails = true;
    answers.prefetch(['a.dto.ts'], () => true);
    expect(asked).toEqual([]);
    expect(askLikePlugins()).toEqual([type, type, type, undefined, undefined]);
  });

  it('limits how many files it fetches at once', () => {
    const names = Array.from({ length: 401 }, (_, index) => `${index}.dto.ts`);
    answers.prefetch(names, () => false);
    expect(batches).toBe(6);
  });
});
