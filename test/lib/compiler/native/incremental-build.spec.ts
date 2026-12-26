import * as ts from 'typescript';
import { beforeEach, describe, expect, it } from 'vitest';
import { IncrementalBuild } from '../../../../lib/compiler/native/incremental-build.js';

/** The TypeScript 6 syntax tree stands in for the one of TypeScript 7. */
describe('IncrementalBuild', () => {
  let sources: Record<string, string>;
  let failing: string[];
  let build: IncrementalBuild;

  /** A program of the sources as they are now. */
  const createProgram = (): any => {
    const texts = { ...sources };
    return {
      getSourceFileNames: () => Object.keys(texts),
      getSourceFile: (file: string) => {
        const { statements }: any = ts.createSourceFile(
          file,
          texts[file],
          ts.ScriptTarget.ES2022,
          true,
        );
        return {
          imports: statements.flatMap((item: any) =>
            item.moduleSpecifier ? [item.moduleSpecifier] : [],
          ),
          externalModuleIndicator: /^(import|export|declare)/m.test(
            texts[file],
          ),
          moduleAugmentations: statements.filter(ts.isModuleDeclaration),
        };
      },
      getResolvedModuleFromModuleSpecifier: ({ text }: any) => ({
        resolvedFileName: text.replace('./', '/src/').replace('.js', '.ts'),
      }),
      // The types of a file are its lines with "type" in this test.
      getDeclarationEmit: ([file]: string[]) => ({
        diagnostics: failing.includes(file) ? [{ code: 4094 }] : [],
        outputFiles: new Map([
          [`${file}.map`, { text: texts[file] }],
          [
            file.replace(/\.ts$/, '.d.ts'),
            { text: texts[file].match(/.*type.*/g)?.join() ?? '' },
          ],
        ]),
      }),
    };
  };

  let program: any;
  const update = (changes: any, state: any = { diagnostics: [] }) => {
    build.prepare(program, changes);
    program = createProgram();
    const previous = build.start(program);
    build.finish(state);
    return previous;
  };
  const change = (files: Record<string, string>, state?: any) => {
    Object.assign(sources, files);
    return update({ changed: Object.keys(files) }, state)?.outdated.sort();
  };

  beforeEach(() => {
    sources = {
      '/src/kind.ts': 'export type Kind = 1;',
      '/src/barrel.ts': "export * from './kind.js';",
      '/src/a.ts': "import { Kind } from './barrel.js';",
      '/src/b.ts': 'export const b = 1;',
    };
    failing = [];
    build = new IncrementalBuild();
    program = createProgram();
    expect(build.start(program)).toBeUndefined();
    build.finish({ diagnostics: [] });
  });

  it('needs only the changed file when its types stay the same', () => {
    expect(change({ '/src/kind.ts': 'export type Kind = 1;\nrun();' })).toEqual(
      ['/src/kind.ts'],
    );
    expect(build.isPartial).toBe(true);
  });

  it('needs every importer when types change, also through other files', () => {
    expect(change({ '/src/kind.ts': 'export type Kind = 2;' })).toEqual([
      '/src/a.ts',
      '/src/barrel.ts',
      '/src/kind.ts',
    ]);
    // `a.ts` no longer imports it, `b.ts` does now.
    change({
      '/src/a.ts': 'export const a = 1;',
      '/src/b.ts': "import { Kind } from './kind.js';",
    });
    expect(change({ '/src/kind.ts': 'export type Kind = 3;' })).toEqual([
      '/src/b.ts',
      '/src/barrel.ts',
      '/src/kind.ts',
    ]);
  });

  it('accepts Windows paths', () => {
    build.prepare(program, { changed: ['\\src\\b.ts'] });
    expect(build.start(program)?.outdated).toEqual(['/src/b.ts']);
  });

  it.each([
    ['a script', "type G = 'a';"],
    ['"declare global"', "declare global { type G = 'a'; }"],
    ['an augmented module', "declare module './a' { type G = 'a'; }"],
  ])('needs every file when %s changes, starts or stops', (_, text) => {
    const file = '/src/b.ts';
    expect(change({ [file]: text })).toBeUndefined();
    expect(build.isPartial).toBe(false);
    expect(change({ [file]: text.replace("'a'", "'b'") })).toBeUndefined();
    expect(change({ [file]: 'export const b = 1;' })).toBeUndefined();
    expect(change({ [file]: 'export const b = 2;' })).toEqual([file]);
  });

  it('needs every file when a global type depends on the change', () => {
    change({
      '/src/b.ts':
        "import { Kind } from './kind.js';\ndeclare global { type G = Kind; }",
    });
    expect(change({ '/src/kind.ts': 'export type Kind = 2;' })).toBeUndefined();
  });

  it('does not compare declarations that have an error', () => {
    failing = ['/src/kind.ts'];
    expect(change({ '/src/kind.ts': 'export type Kind = 1;\nrun();' })).toEqual(
      ['/src/a.ts', '/src/barrel.ts', '/src/kind.ts'],
    );
  });

  it.each([
    ['a new file', { created: ['/src/c.ts'] }],
    ['a deleted file', { deleted: ['/src/c.ts'] }],
    ['a tsconfig', { changed: ['/tsconfig.json'] }],
    ['a declaration file', { changed: ['/src/types.d.ts'] }],
    ['a file it does not know', { changed: ['/src/b.ts', '/SRC/a.ts'] }],
    ['installed packages', { changed: ['/src/b.ts'], invalidateAll: true }],
  ])('needs every file after %s', (_, changes) => {
    expect(update(changes)).toBeUndefined();
    expect(update({ changed: ['/src/b.ts'] })).toBeDefined();
  });

  it('needs every file when a change adds one to the program', () => {
    sources['/src/c.ts'] = 'export const c = 1;';
    expect(
      change({ '/src/b.ts': "import { c } from './c.js';" }),
    ).toBeUndefined();
  });

  it('does not mind files in another order', () => {
    sources = Object.fromEntries(Object.entries(sources).reverse());
    expect(change({ '/src/b.ts': 'export const b = 2;' })).toEqual([
      '/src/b.ts',
    ]);
  });

  it('counts a generated file as changed, but only if it was there', () => {
    build.prepare(program, { changed: ['/src/a.ts'] });
    build.addGenerated('\\src\\b.ts');
    program = createProgram();
    expect(build.start(program)?.outdated.sort()).toEqual([
      '/src/a.ts',
      '/src/b.ts',
    ]);
    build.finish({ diagnostics: [] });

    build.prepare(program, { changed: ['/src/a.ts'] });
    build.addGenerated('/src/new.ts');
    expect(build.start(createProgram())).toBeUndefined();
  });

  it('needs every file after a build that did not finish', () => {
    build.prepare(program, { changed: ['/src/b.ts'] });
    build.start(program);
    expect(update({ changed: ['/src/b.ts'] })).toBeUndefined();
    build.reset();
    expect(update({ changed: ['/src/b.ts'] })).toBeUndefined();
  });

  it('keeps the outputs, and the problems in other files', () => {
    const inA = { code: 1, fileName: '/src/a.ts' };
    const inB = { code: 2, fileName: '/src/b.ts' };
    const outputs = new Map([['/dist/a.js', 'a']]);
    update({ changed: ['/src/b.ts'] }, { diagnostics: [inA, inB], outputs });
    expect(update({ changed: ['/src/b.ts'] })).toEqual({
      outdated: ['/src/b.ts'],
      diagnostics: [inA],
      outputs,
    });
  });

  it('needs every file while there is a problem without a file', () => {
    update({ changed: ['/src/b.ts'] }, { diagnostics: [{ code: 2318 }] });
    expect(update({ changed: ['/src/b.ts'] })).toBeUndefined();
  });
});
