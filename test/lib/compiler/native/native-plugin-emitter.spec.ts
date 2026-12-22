import * as ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NativePluginEmitter } from '../../../../lib/compiler/native/native-plugin-emitter.js';

/**
 * A project of `.dto.ts` files for a plugin that adds an import to each. The
 * TypeScript 6 syntax tree stands in for the one of TypeScript 7.
 */
describe('NativePluginEmitter', () => {
  const sources: Record<string, string> = {};
  let visited: string[];
  let fileSystems: Array<Array<[string, string]>>;
  let options: Record<string, unknown>;
  let emitter: NativePluginEmitter;

  const assertSupported = vi.fn();
  const { factory } = ts;
  const parse = (file: string) => {
    const node: any = ts.createSourceFile(
      file,
      sources[file],
      ts.ScriptTarget.ES2022,
      true,
    );
    node.imports = node.statements.flatMap((item: any) =>
      item.moduleSpecifier ? [item.moduleSpecifier] : [],
    );
    node.externalModuleIndicator = !sources[file].startsWith('type ');
    node.moduleAugmentations = node.statements.filter(ts.isModuleDeclaration);
    return node;
  };
  const program = {
    getSourceFile: parse,
    getResolvedModuleFromModuleSpecifier: ({ text }: any) => ({
      resolvedFileName: text.replace('./', '/src/').replace('.js', '.ts'),
    }),
    // The types of a file are its lines with "type" in this test.
    getDeclarationEmit: ([file]: string[]) => ({
      outputFiles: new Map([
        [file, { text: '' }],
        [
          file.replace('.ts', '.d.ts'),
          { text: sources[file].match(/type.*/g)?.join() ?? '' },
        ],
      ]),
    }),
  };
  const snapshot: any = {
    getConfiguredProject: () => ({ id: 'p' }),
    getProgram: () => program,
    update: vi.fn((params: any) => {
      if (params.fileSystem) {
        fileSystems.push(params.fileSystem);
      }
      const texts = new Map(fileSystems.at(-1));
      return {
        ...snapshot,
        getProgram: () => ({
          getJavaScriptEmit: (files: string[]) => ({
            outputFiles: new Map(
              files.map((file) => [
                toOutput(file),
                { text: `js of ${texts.get(file)}`, sourceFileName: file },
              ]),
            ),
          }),
        }),
      };
    }),
    dispose: vi.fn(),
  };
  const toOutput = (file: string) =>
    file.replace('/src/', '/dist/').replace('.ts', '.js');
  const emit = () => {
    visited = [];
    const outputs = Object.keys(sources).map((file) => [
      toOutput(file),
      { text: 'plain', sourceFileName: file },
    ]);
    const result = emitter.emit(snapshot, new Map(outputs as any));
    return Object.fromEntries(
      [...result].map(([file, { text }]) => [file, text]),
    );
  };

  beforeEach(() => {
    Object.keys(sources).forEach((file) => delete sources[file]);
    Object.assign(sources, {
      '/src/kind.ts': 'export type Kind = 1;',
      '/src/barrel.ts': "export * from './kind.js';",
      '/src/a.dto.ts': "import { Kind } from './barrel.js';\nfoo;",
      '/src/b.dto.ts': 'bar;',
    });
    fileSystems = [];
    options = {};
    const before = () => () => (file: any) => {
      if (!file.fileName.endsWith('.dto.ts')) {
        return file;
      }
      const specifiers = file.statements.flatMap(
        (item: any) => item.moduleSpecifier?.text ?? [],
      );
      visited.push(file.fileName);
      return factory.updateSourceFile(file, [
        factory.createReturnStatement(
          factory.createStringLiteral(specifiers.join()),
        ),
        ...file.statements,
      ]);
    };
    emitter = new NativePluginEmitter(
      '/tsconfig.json',
      { beforeHooks: [before] } as any,
      {
        namespace: { factory },
        assertSupported,
        createProgram: () => ({
          getCompilerOptions: () => options,
          getSourceFile: parse,
        }),
      } as any,
      {
        api: ts,
        ast: ts,
        fs: { createFileSystemLayer: (files: unknown) => files },
      },
    );
  });

  it('emits edited copies of the files a plugin changes', () => {
    expect(emit()).toEqual({
      '/dist/kind.js': 'plain',
      '/dist/barrel.js': 'plain',
      '/dist/a.dto.js': `js of return "./barrel.js";\n${sources['/src/a.dto.ts']}`,
      '/dist/b.dto.js': 'js of return "";\nbar;',
    });
    expect(fileSystems[0].map(([file]) => file)).toEqual([
      '/src/a.dto.ts',
      '/src/b.dto.ts',
    ]);
  });

  it('runs the plugins again only for files a change affects', () => {
    emit();
    const change = (file: string, text: string) => {
      sources[file] = text;
      emitter.invalidate({ changed: [file] });
      emit();
      return visited;
    };

    expect(change('/src/b.dto.ts', 'baz;')).toEqual(['/src/b.dto.ts']);
    // Through a file that exports it again.
    expect(change('/src/kind.ts', 'export type Kind = 2;')).toEqual([
      '/src/a.dto.ts',
    ]);
    expect(change('/src/kind.ts', 'export type Kind = 2; run();')).toEqual([
      '/src/a.dto.ts',
    ]);
    expect(change('/src/kind.ts', '\nexport type Kind = 2; run();')).toEqual(
      [],
    );
    emitter.invalidate({ created: ['/src/c.ts'] });
    emit();
    expect(visited).toHaveLength(2);
  });

  it.each([
    ['a script', "type Kind = 'a';"],
    ['"declare global"', "declare global { type Kind = 'a'; }"],
    ['an augmented module', "declare module './a' { type Kind = 'a'; }"],
  ])('runs the plugins again for every file when %s changes', (_, text) => {
    sources['/src/types.ts'] = text;
    emit();
    sources['/src/types.ts'] = text.replace("'a'", "'b'");
    emitter.invalidate({ changed: ['/src/types.ts'] });
    emit();

    expect(visited).toEqual(['/src/a.dto.ts', '/src/b.dto.ts']);
  });

  it('emits only those files again', () => {
    const first = emit();
    sources['/src/b.dto.ts'] = 'baz;';
    emitter.invalidate({ changed: ['/src/b.dto.ts'] });

    expect(emit()).toEqual({
      ...first,
      '/dist/b.dto.js': 'js of return "";\nbaz;',
    });
    expect(fileSystems[1].map(([file]) => file)).toEqual(['/src/b.dto.ts']);
  });

  it('starts over after a plugin has failed', () => {
    const expected = emit();
    emitter.invalidate();
    assertSupported.mockImplementationOnce(() => {
      throw new Error('unsupported');
    });
    expect(emit).toThrow('unsupported');
    expect(emit()).toEqual(expected);
  });

  it('shows plugins the path an alias stands for', () => {
    // Aliases resolve to files that exist, such as `lib/ui/errors.ts`.
    const root = process.cwd().replace(/\\/g, '/');
    options = {
      paths: { '@ui/*': ['./lib/ui/*'] },
      pathsBasePath: root,
      moduleResolution: 99,
    };
    const file = `${root}/lib/x.dto.ts`;
    sources[file] = "import { CLI_ERRORS } from '@ui/errors.js';";
    const text = emit()[toOutput(file)];

    expect(text).toContain('return "./ui/errors.js";');
    // The source itself is not changed.
    expect(text).toContain("from '@ui/errors.js'");
  });
});
