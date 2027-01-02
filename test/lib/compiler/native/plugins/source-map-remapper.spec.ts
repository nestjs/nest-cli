import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  type SourcePiece,
  toText,
} from '../../../../../lib/compiler/native/plugins/source-edits.js';
import {
  remapInlineSourceMap,
  remapSourceMap,
} from '../../../../../lib/compiler/native/plugins/source-map-remapper.js';

const original = 'const first = 1;\r\nconst second = first;\nthrow second;\n';
const from = original.indexOf('const second');
const pieces: SourcePiece[] = [
  'const added = {\n  a: 1,\n};\n',
  { start: 0, end: from },
  'added.a++;\n',
  { start: from, end: original.length },
];
const edited = toText(pieces, original);

const compile = (text: string, options: ts.CompilerOptions) =>
  ts.transpileModule(text, {
    fileName: 'a.ts',
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      ...options,
    },
  });

/** Original position of the start of a piece of generated code. */
function locate(code: string, map: string, search: string) {
  const { mappings } = JSON.parse(map);
  const offset = code.indexOf(search);
  const line = code.slice(0, offset).split('\n').length - 1;
  const column = offset - (code.lastIndexOf('\n', offset - 1) + 1);
  const found = (ts as any)
    .arrayFrom((ts as any).decodeMappings(mappings))
    .find(
      (item: any) =>
        item.generatedLine === line && item.generatedCharacter === column,
    );
  return found && `${found.sourceLine}:${found.sourceCharacter}`;
}

describe('remapSourceMap', () => {
  it('points at the original source, and drops generated code', () => {
    const { outputText, sourceMapText } = compile(edited, { sourceMap: true });
    const map = remapSourceMap(sourceMapText!, original, edited, pieces);

    expect(locate(outputText, map, 'const first')).toBe('0:0');
    expect(locate(outputText, map, 'second = first')).toBe('1:6');
    expect(locate(outputText, map, 'throw')).toBe('2:0');
    expect(locate(outputText, map, 'const added')).toBeUndefined();
    expect(locate(outputText, map, 'added.a++')).toBeUndefined();
  });

  it('corrects an inline source map with its sources', () => {
    const { outputText } = compile(edited, {
      inlineSourceMap: true,
      inlineSources: true,
    });
    const code = remapInlineSourceMap(outputText, original, edited, pieces);
    const map = Buffer.from(/base64,(.*)/.exec(code)![1], 'base64').toString();

    expect(JSON.parse(map).sourcesContent).toEqual([original]);
    expect(locate(code, map, 'throw')).toBe('2:0');
  });
});
