import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import * as ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginEmitter } from '../../../../lib/compiler/native/plugin-emitter.js';

/**
 * A transformer-only plugin that, like the Swagger one, asks the type checker
 * about a type another file declares: it appends the type of every class
 * property to the emitted file.
 */
const typesPlugin = (program?: ts.Program) => () => (file: ts.SourceFile) => {
  const checker = program!.getTypeChecker();
  const types: string[] = [];
  ts.forEachChild(file, (node) => {
    if (ts.isClassDeclaration(node)) {
      node.members.filter(ts.isPropertyDeclaration).forEach((member) => {
        const type = checker.getTypeAtLocation(member);
        const names = type.isUnion()
          ? type.types.map((t) => checker.typeToString(t)).join('|')
          : checker.typeToString(type);
        types.push(`${member.name.getText()}:${names}`);
      });
    }
  });
  if (types.length === 0) {
    return file;
  }
  return ts.factory.updateSourceFile(file, [
    ...file.statements,
    ts.factory.createExpressionStatement(
      ts.factory.createStringLiteral(types.join(',').replace(/"/g, '')),
    ),
  ]);
};

describe('PluginEmitter (compiler plugins next to TypeScript 7)', () => {
  let dir: string;
  let compilerOptions: Record<string, unknown>;

  const write = (file: string, text: string) => {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  const writeConfig = () =>
    write(
      'tsconfig.json',
      JSON.stringify({ compilerOptions, include: ['src', 'libs'] }),
    );
  const createEmitter = (plugins = {}) =>
    new PluginEmitter(ts, writeConfig(), {
      beforeHooks: [typesPlugin as any],
      afterHooks: [],
      afterDeclarationsHooks: [],
      readonlyVisitors: [],
      ...plugins,
    });
  const read = (emitter: PluginEmitter, file: string) => {
    const { outputs, errors } = emitter.emit();
    expect(errors).toBeUndefined();
    return outputs!.get(join(dir, 'dist', file));
  };

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'nest-plugin-emitter-')));
    compilerOptions = {
      module: 'commonjs',
      moduleResolution: 'bundler',
      target: 'es2022',
      outDir: 'dist',
      rootDir: '.',
      declaration: true,
      strict: true,
      strictPropertyInitialization: false,
      isolatedModules: true,
      incremental: true,
      types: [],
    };
    write('src/size.ts', "export type Size = 's' | 'l';\n");
    write(
      'src/cat.ts',
      "import type { Size } from './size';\nexport class Cat { size: Size; }\n",
    );
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('runs transformers with type information, and writes nothing itself', () => {
    const { outputs, errors } = createEmitter().emit();

    expect(errors).toBeUndefined();
    expect(outputs!.get(join(dir, 'dist/src/cat.js'))).toContain('size:s|l');
    // No build info: it would claim that TypeScript 6 checked the project.
    expect([...outputs!.keys()].sort()).toEqual(
      ['cat.d.ts', 'cat.js', 'size.d.ts', 'size.js'].map((file) =>
        join(dir, 'dist/src', file),
      ),
    );
    expect(ts.sys.directoryExists(join(dir, 'dist'))).toBe(false);
  });

  it('gives the output of a regular TypeScript 6 build', () => {
    write('src/bad.ts', "export const bad: number = 'text';\n");
    const { outputs, errors } = createEmitter().emit();
    const parsed = ts.getParsedCommandLineOfConfigFile(
      join(dir, 'tsconfig.json'),
      { incremental: false },
      ts.sys as any,
    )!;
    const program = ts.createProgram(parsed.fileNames, parsed.options);
    const expected = new Map<string, string>();
    program.emit(
      undefined,
      (file, text) => expected.set(file, text),
      undefined,
      false,
      { before: [typesPlugin(program) as any] },
    );

    expect(outputs).toEqual(expected);
    // The type error is for TypeScript 7 to report.
    expect(errors).toBeUndefined();
  });

  it('skips the type check, which TypeScript 7 has done', () => {
    const before = vi.fn((_program?: ts.Program) => () => (file: any) => file);
    createEmitter({ beforeHooks: [before] }).emit();

    const options = before.mock.calls[0][0]!.getCompilerOptions();
    expect(options.noCheck).toBe(true);
  });

  it('passes "after" and "afterDeclarations" transformers on', () => {
    const after = vi.fn(() => () => (file: ts.SourceFile) => file);
    const afterDeclarations = vi.fn(() => () => (file: ts.SourceFile) => file);
    createEmitter({
      afterHooks: [after],
      afterDeclarationsHooks: [afterDeclarations],
    }).emit();

    expect(after).toHaveBeenCalledTimes(1);
    expect(afterDeclarations).toHaveBeenCalledTimes(1);
  });

  it('rewrites "paths" aliases', () => {
    compilerOptions.paths = { '@app/common': ['./libs/common/index'] };
    write('libs/common/index.ts', 'export const a = 1;\n');
    write('src/main.ts', "import { a } from '@app/common';\nexport { a };\n");

    expect(read(createEmitter(), 'src/main.js')).toContain(
      'require("../libs/common/index")',
    );
  });

  describe('after a change', () => {
    it.each([
      [true, true],
      [true, false],
      [false, true],
    ])(
      'updates files that depend on it (isolatedModules: %s, declaration: %s)',
      (isolatedModules, declaration) => {
        Object.assign(compilerOptions, { isolatedModules, declaration });
        const emitter = createEmitter();
        emitter.emit();

        const changed = write(
          'src/size.ts',
          "export type Size = 'm' | 'xl';\n",
        );
        emitter.invalidate({ changed: [changed] });

        expect(read(emitter, 'src/cat.js')).toContain('size:m|xl');
      },
    );

    it('emits only what changed when no types did', () => {
      const emitter = createEmitter();
      const visited: string[] = [];
      write('src/other.ts', 'export const other = 1;\n');
      const tracing = createEmitter({
        beforeHooks: [
          () => () => (file: ts.SourceFile) => {
            visited.push(file.fileName);
            return file;
          },
        ],
      });
      emitter.emit();
      tracing.emit();
      visited.length = 0;

      const changed = write(
        'src/size.ts',
        "export type Size = 's' | 'l';\nconsole.log(1);\n",
      );
      tracing.invalidate({ changed: [changed] });

      expect(read(tracing, 'src/size.js')).toContain('console.log(1)');
      expect(new Set(visited)).toEqual(new Set([changed]));
    });

    it('keeps the outputs of untouched files and drops those of deleted ones', () => {
      const extra = write('src/extra.ts', 'export const extra = 1;\n');
      const emitter = createEmitter();
      expect(read(emitter, 'src/extra.js')).toBeDefined();

      rmSync(extra);
      emitter.invalidate({ deleted: [extra] });
      const { outputs } = emitter.emit();

      expect(outputs!.has(join(dir, 'dist/src/extra.js'))).toBe(false);
      expect(outputs!.has(join(dir, 'dist/src/cat.js'))).toBe(true);
    });

    it('resolves an import once the file it names is created', () => {
      rmSync(join(dir, 'src/size.ts'));
      const emitter = createEmitter();
      expect(read(emitter, 'src/cat.js')).toContain('size:Size');

      const created = write('src/size.ts', "export type Size = 's' | 'l';\n");
      emitter.invalidate({ created: [created] });

      expect(read(emitter, 'src/cat.js')).toContain('size:s|l');
    });

    it('resolves such an import outside the "include" folders too', () => {
      write(
        'src/cat.ts',
        "import type { Size } from '../shared/size';\nexport class Cat { size: Size; }\n",
      );
      const emitter = createEmitter();
      expect(read(emitter, 'src/cat.js')).toContain('size:Size');

      const created = write('shared/size.ts', 'export type Size = 1 | 2;\n');
      emitter.invalidate({ created: [created] });

      expect(read(emitter, 'src/cat.js')).toContain('size:1|2');
    });

    it('starts over when the tsconfig changes, or on a manual restart', () => {
      const emitter = createEmitter();
      emitter.emit();
      compilerOptions.declaration = false;
      emitter.invalidate({ changed: [writeConfig()] });

      expect(read(emitter, 'src/cat.d.ts')).toBeUndefined();

      write('src/size.ts', 'export type Size = 1 | 2;\n');
      emitter.invalidate();
      expect(read(emitter, 'src/cat.js')).toContain('size:1|2');

      write('src/size.ts', 'export type Size = 3 | 4;\n');
      emitter.invalidate({ invalidateAll: true });
      expect(read(emitter, 'src/cat.js')).toContain('size:3|4');
    });
  });

  it('emits nothing when TypeScript 6 does not know an option or syntax', () => {
    compilerOptions.target = 'es2099';
    const config = createEmitter().emit();
    expect(config.outputs).toBeUndefined();
    expect(config.errors!.count).toBe(1);
    expect(config.errors!.text).toContain('--target');

    compilerOptions.target = 'es2022';
    write('src/new.ts', 'export const x = = 1;\n');
    const syntax = createEmitter().emit();
    expect(syntax.outputs).toBeUndefined();
    expect(syntax.errors!.text).toContain('new.ts');
  });
});
