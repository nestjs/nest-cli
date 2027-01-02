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
  let prefetched: string[];
  let fileSystems: Array<Array<[string, string]>>;
  let options: Record<string, unknown>;
  let emitter: NativePluginEmitter;

  const assertSupported = vi.fn();
  const { factory } = ts;
  const parse = (file: string) => {
    return ts.createSourceFile(
      file,
      sources[file],
      ts.ScriptTarget.ES2022,
      true,
    );
  };
  const snapshot: any = {
    getConfiguredProject: () => ({ id: 'p' }),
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
  const emit = (files = Object.keys(sources)) => {
    visited = [];
    prefetched = [];
    const outputs = files.map((file) => [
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
          prefetch: (files: string[]) => prefetched.push(...files),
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

  it('looks only at the files it is given', () => {
    expect(emit(['/src/b.dto.ts', '/src/kind.ts'])).toEqual({
      '/dist/b.dto.js': 'js of return "";\nbar;',
      '/dist/kind.js': 'plain',
    });
    expect(visited).toEqual(['/src/b.dto.ts']);
    expect(prefetched).toEqual(['/src/b.dto.ts']);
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
