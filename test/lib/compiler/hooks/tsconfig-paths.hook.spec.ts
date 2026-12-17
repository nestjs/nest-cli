import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { dirname } from 'path';
import * as ts from 'typescript';
import { JsxEmit } from 'typescript';
import { fileURLToPath } from 'url';
import { runInNewContext } from 'vm';
import { describe, expect, it } from 'vitest';
import { tsconfigPathsBeforeHookFactory } from '../../../../lib/compiler/hooks/tsconfig-paths.hook.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function createSpec(
  baseUrl: string,
  fileNames: string[],
  compilerOptions?: ts.CompilerOptions,
) {
  const options: ts.CompilerOptions = {
    baseUrl,
    outDir: path.join(baseUrl, 'dist'),
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.CommonJS,
    ...compilerOptions,
  };

  const program = ts.createProgram({
    rootNames: fileNames.map((name) => path.join(baseUrl, name)),
    options,
  });
  const output = new Map<string, string>();
  const transformer = tsconfigPathsBeforeHookFactory(options);
  program.emit(
    undefined,
    (fileName, data) => {
      output.set(path.relative(baseUrl, fileName), data);
    },
    undefined,
    undefined,
    {
      before: transformer ? [transformer] : [],
    },
  );
  return output;
}

function createSpecWithDeclarations(
  baseUrl: string,
  fileNames: string[],
  compilerOptions?: ts.CompilerOptions,
) {
  const options: ts.CompilerOptions = {
    baseUrl,
    outDir: path.join(baseUrl, 'dist'),
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.CommonJS,
    declaration: true,
    ...compilerOptions,
  };

  const program = ts.createProgram({
    rootNames: fileNames.map((name) => path.join(baseUrl, name)),
    options,
  });
  const output = new Map<string, string>();
  const transformer = tsconfigPathsBeforeHookFactory(options);
  program.emit(
    undefined,
    (fileName, data) => {
      // Store with forward-slash keys so assertions work on Windows too.
      const relativePath = path
        .relative(baseUrl, fileName)
        .split(path.sep)
        .join('/');
      output.set(relativePath, data);
    },
    undefined,
    undefined,
    {
      before: transformer ? [transformer] : [],
      afterDeclarations: transformer ? [transformer] : [],
    },
  );
  return output;
}

/**
 * Runs the transformer over an import whose module specifier is a *synthetic*
 * string literal — one produced by another transformer rather than parsed from
 * source. Those nodes have no position in the file, so calling `getText()` on
 * them throws; the transformer must read `.text` instead.
 */
function transformSyntheticImport(
  baseUrl: string,
  compilerOptions?: ts.CompilerOptions,
) {
  const options: ts.CompilerOptions = {
    baseUrl,
    outDir: path.join(baseUrl, 'dist'),
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.CommonJS,
    ...compilerOptions,
  };

  const sourceFile = ts.createSourceFile(
    path.join(baseUrl, 'src/synthetic-main.ts'),
    'import value from "~/foo";',
    ts.ScriptTarget.ESNext,
    true,
    ts.ScriptKind.TS,
  );
  const originalImport = sourceFile.statements[0] as ts.ImportDeclaration;
  const syntheticSpecifier = ts.factory.createStringLiteral('~/foo');
  syntheticSpecifier.getText = () => {
    throw new Error('getText should not be called for synthetic literals');
  };
  (syntheticSpecifier as any).parent = originalImport.moduleSpecifier.parent;

  const updatedImport = ts.factory.updateImportDeclaration(
    originalImport,
    originalImport.modifiers,
    originalImport.importClause,
    syntheticSpecifier,
    originalImport.assertClause,
  );
  const updatedSourceFile = ts.factory.updateSourceFile(sourceFile, [
    updatedImport,
  ]);
  const transformer = tsconfigPathsBeforeHookFactory(options);
  const transformed = ts.transform(updatedSourceFile, [transformer])
    .transformed[0] as ts.SourceFile;

  return (transformed.statements[0] as ts.ImportDeclaration)
    .moduleSpecifier as ts.StringLiteral;
}

describe('tsconfig paths hooks', () => {
  describe('synthetic module specifiers', () => {
    it('should rewrite aliased synthetic module specifiers without reading getText()', () => {
      const moduleSpecifier = transformSyntheticImport(
        path.join(__dirname, './fixtures/aliased-imports'),
        { paths: { '~/*': ['./src/*'] } },
      );

      expect(moduleSpecifier.text).toBe('./foo');
    });
  });

  describe('CJS output (module: CommonJS)', () => {
    it('should emit aliased re-exports beside a self-referencing decorated class', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/decorated-re-export'),
        ['src/main.ts', 'src/value.ts'],
        {
          target: ts.ScriptTarget.ES2023,
          experimentalDecorators: true,
          emitDecoratorMetadata: true,
          paths: { '~/*': ['./src/*'] },
          types: [],
        },
      );
      const valueExports = {};
      runInNewContext(output.get(path.join('dist', 'value.js'))!, {
        exports: valueExports,
      });
      const mainExports = {} as {
        value: number;
        Client: new () => { name: string };
      };
      runInNewContext(output.get(path.join('dist', 'main.js'))!, {
        exports: mainExports,
        require: (specifier: string) => {
          expect(specifier).toBe('./value');
          return valueExports;
        },
      });

      expect(mainExports.value).toBe(42);
      expect(new mainExports.Client().name).toBe('Client');
    });

    it('should remove type imports', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/type-imports'),
        [
          'src/main.ts',
          'src/type-a.ts',
          'src/type-b.ts',
          'src/type-c.ts',
          'src/type-d.ts',
        ],
      );
      output.forEach((value) => {
        expect(value).toEqual(
          `"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\n`,
        );
      });
    });

    it('should remove unused imports', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/unused-imports'),
        ['src/main.ts', 'src/foo.ts', 'src/bar.ts'],
      );
      const mainJs = output.get('dist/main.js')!;
      expect(mainJs).not.toContain('require');
    });

    it('should replace aliased imports with relative paths', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/aliased-imports'),
        ['src/main.ts', 'src/foo.ts', 'src/bar.ts'],
        {
          paths: { '~/*': ['./src/*'] },
          jsx: JsxEmit.Preserve,
          allowJs: true,
        },
      );
      const mainJs = output.get('dist/main.js')!;
      expect(mainJs).toContain('require("./foo")');
      expect(mainJs).toContain('require("./bar")');
      expect(mainJs).toContain('require("./baz")');
      expect(mainJs).toContain('require("./qux")');
      expect(mainJs).not.toContain('~/');
    });

    it('should replace aliased dynamic imports with relative paths', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/aliased-imports'),
        ['src/lazy.ts', 'src/foo.ts'],
        { paths: { '~/*': ['./src/*'] } },
      );
      const lazyJs = output.get('dist/lazy.js')!;
      expect(lazyJs).toContain('require("./foo")');
      expect(lazyJs).not.toContain('~/');
    });

    it('should keep a relative path to a dot-prefixed file relative', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/dot-prefixed-imports'),
        [
          'src/sub/main.ts',
          'src/sub/.client.ts',
          'src/.config.ts',
          'src/index.ts',
        ],
        { paths: { '~/*': ['./src/*'] } },
      );
      const mainJs = output.get(path.join('dist', 'sub', 'main.js'))!;
      expect(mainJs).toContain('require("../.config")');
      expect(mainJs).toContain('require("./.client")');
      expect(mainJs).toContain('require("../index")');
    });

    it('should replace aliased imports when paths is set without baseUrl', () => {
      // TypeScript 6 deprecates "baseUrl"; tsc then resolves "paths" relative
      // to the directory of the tsconfig that declared them, which the parser
      // reports as "pathsBasePath". That directory is not the process working
      // directory the test runner starts in.
      const projectRoot = path.join(__dirname, './fixtures/aliased-imports');
      const output = createSpec(
        projectRoot,
        ['src/main.ts', 'src/foo.ts', 'src/bar.ts'],
        {
          baseUrl: undefined,
          pathsBasePath: projectRoot,
          paths: { '~/*': ['./src/*'] },
          jsx: JsxEmit.Preserve,
          allowJs: true,
        },
      );
      const mainJs = output.get('dist/main.js')!;
      expect(mainJs).toContain('require("./foo")');
      expect(mainJs).toContain('require("./bar")');
      expect(mainJs).toContain('require("./baz")');
      expect(mainJs).toContain('require("./qux")');
      expect(mainJs).not.toContain('~/');
    });

    it('should not rewrite bare non-aliased specifiers when baseUrl is unset', () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'nest-paths-baseurl-'));
      try {
        mkdirSync(path.join(tempDir, 'src'), { recursive: true });
        writeFileSync(
          path.join(tempDir, 'src/foo.ts'),
          'export const foo = 1;\n',
        );
        writeFileSync(
          path.join(tempDir, 'src/main.ts'),
          [
            "import { foo as bare } from 'src/foo';",
            "import { foo as aliased } from '~/foo';",
            'export const values = [bare, aliased];',
          ].join('\n'),
        );

        const output = createSpec(tempDir, ['src/main.ts', 'src/foo.ts'], {
          baseUrl: undefined,
          pathsBasePath: tempDir,
          paths: { '~/*': ['./src/*'] },
        });
        const mainJs = output.get(path.join('dist', 'main.js'))!;
        expect(mainJs).toContain('require("src/foo")');
        expect(mainJs).toContain('require("./foo")');
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  }, 15000);

  describe('ESM output (module: ESNext)', () => {
    const esmOptions: ts.CompilerOptions = {
      module: ts.ModuleKind.ESNext,
    };

    it('should remove type imports', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/type-imports'),
        [
          'src/main.ts',
          'src/type-a.ts',
          'src/type-b.ts',
          'src/type-c.ts',
          'src/type-d.ts',
        ],
        esmOptions,
      );
      output.forEach((value) => {
        expect(value).toEqual('export {};\n');
      });
    });

    it('should remove unused imports', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/unused-imports'),
        ['src/main.ts', 'src/foo.ts', 'src/bar.ts'],
        esmOptions,
      );
      const mainJs = output.get('dist/main.js')!;
      expect(mainJs).not.toContain('import');
    });

    it('should replace aliased imports with relative paths', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/aliased-imports'),
        ['src/main.ts', 'src/foo.ts', 'src/bar.ts'],
        {
          ...esmOptions,
          paths: { '~/*': ['./src/*'] },
          jsx: JsxEmit.Preserve,
          allowJs: true,
        },
      );
      const mainJs = output.get('dist/main.js')!;
      expect(mainJs).toContain('from "./foo"');
      expect(mainJs).toContain('from "./bar"');
      expect(mainJs).toContain('from "./baz"');
      expect(mainJs).toContain('from "./qux"');
      expect(mainJs).not.toContain('~/');
    });
  }, 15000);

  describe('declaration files (afterDeclarations)', () => {
    it('should replace path aliases in emitted .d.ts files', () => {
      const output = createSpecWithDeclarations(
        path.join(__dirname, './fixtures/aliased-dts-imports'),
        ['src/main.ts', 'src/foo.ts', 'src/bar.ts'],
        { paths: { '~/*': ['./src/*'] } },
      );

      const dtsEntries = Array.from(output.entries()).filter(([key]) =>
        key.endsWith('.d.ts'),
      );
      expect(dtsEntries.length).toBeGreaterThan(0);

      const mainDts = output.get('dist/main.d.ts')!;
      expect(mainDts).toBeDefined();
      expect(mainDts).not.toContain('~/foo');
      expect(mainDts).not.toContain('~/bar');
      expect(mainDts).toContain('./foo');
      expect(mainDts).toContain('./bar');
    });

    it('should not leave any path aliases in .d.ts files', () => {
      const output = createSpecWithDeclarations(
        path.join(__dirname, './fixtures/aliased-dts-imports'),
        ['src/main.ts', 'src/foo.ts', 'src/bar.ts'],
        { paths: { '~/*': ['./src/*'] } },
      );

      const dtsEntries = Array.from(output.entries()).filter(([key]) =>
        key.endsWith('.d.ts'),
      );

      for (const [, content] of dtsEntries) {
        expect(content).not.toMatch(/from\s+['"]~\//);
      }
    });

    it('should replace path aliases in import types in .d.ts files', () => {
      const output = createSpecWithDeclarations(
        path.join(__dirname, './fixtures/aliased-dts-imports'),
        ['src/lazy.ts', 'src/foo.ts', 'src/bar.ts'],
        { paths: { '~/*': ['./src/*'] } },
      );

      const lazyDts = output.get('dist/lazy.d.ts')!;
      expect(lazyDts).toContain('typeof import("./foo")');
      expect(lazyDts).toContain('import("./bar").Bar');
      expect(lazyDts).not.toContain('~/');
    });
  }, 15000);

  describe('ESM output (module: NodeNext)', () => {
    const esmOptions: ts.CompilerOptions = {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
    };

    it('should point a directory alias at its index file', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/esm-imports'),
        ['src/main.ts'],
        { ...esmOptions, paths: { '~lib': ['./src/lib'] } },
      );

      expect(output.get('dist/main.js')).toContain('from "./lib/index.js"');
    });

    it('should resolve an alias written with the emitted extension', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/esm-imports'),
        ['src/main.ts'],
        { ...esmOptions, paths: { '~lib/*': ['./src/lib/*'] } },
      );

      expect(output.get('dist/main.js')).toContain('from "./lib/service.js"');
    });

    it('should resolve an alias written with the emitted extension when moduleResolution is omitted', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/esm-imports'),
        ['src/main.ts'],
        {
          module: ts.ModuleKind.NodeNext,
          paths: { '~lib/*': ['./src/lib/*'] },
        },
      );

      expect(output.get('dist/main.js')).toContain('from "./lib/service.js"');
    });

    it('should replace aliased dynamic imports with loadable paths', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/esm-imports'),
        ['src/lazy.ts'],
        {
          ...esmOptions,
          paths: { '~lib': ['./src/lib'], '~lib/*': ['./src/lib/*'] },
        },
      );
      const lazyJs = output.get('dist/lazy.js')!;

      expect(lazyJs).toContain('import("./lib/index.js")');
      expect(lazyJs).toContain('import("./lib/service.js")');
      expect(lazyJs).not.toContain('~lib');
    });

    it('should give an .mts source the extension it is emitted with', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/esm-imports'),
        ['src/uses-mts.mts'],
        { ...esmOptions, paths: { '~mod': ['./src/mod.mts'] } },
      );

      expect(output.get('dist/uses-mts.mjs')).toContain('from "./mod.mjs"');
    });

    it('should keep the extension on a dotted file name', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/esm-imports'),
        ['src/dotted.ts'],
        { ...esmOptions, paths: { '~lib/*': ['./src/lib/*'] } },
      );

      expect(output.get('dist/dotted.js')).toContain(
        'from "./lib/users.service.js"',
      );
    });

    it('should resolve an .mjs alias through a wildcard path', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/esm-imports'),
        ['src/deep-mts.mts'],
        { ...esmOptions, paths: { '~lib/*': ['./src/lib/*'] } },
      );

      expect(output.get('dist/deep-mts.mjs')).toContain('from "./lib/mod.mjs"');
    });

    it('should follow the jsx setting for a .tsx source', () => {
      const preserved = createSpec(
        path.join(__dirname, './fixtures/esm-imports'),
        ['src/uses-tsx.ts'],
        {
          ...esmOptions,
          jsx: JsxEmit.Preserve,
          paths: { '~lib/*': ['./src/lib/*'] },
        },
      );

      expect(preserved.get('dist/uses-tsx.js')).toContain(
        'from "./lib/cmp.jsx"',
      );

      const compiled = createSpec(
        path.join(__dirname, './fixtures/esm-imports'),
        ['src/uses-tsx.ts'],
        {
          ...esmOptions,
          jsx: JsxEmit.ReactJSX,
          paths: { '~lib/*': ['./src/lib/*'] },
        },
      );

      expect(compiled.get('dist/uses-tsx.js')).toContain('from "./lib/cmp.js"');
    });

    it('should rewrite a .jsx alias to a .tsx source under jsx: Preserve', () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'nest-paths-jsx-'));
      try {
        mkdirSync(path.join(tempDir, 'src/lib'), { recursive: true });
        writeFileSync(
          path.join(tempDir, 'package.json'),
          JSON.stringify({ type: 'module' }),
        );
        writeFileSync(
          path.join(tempDir, 'src/lib/cmp.tsx'),
          'export const Cmp = () => null;\n',
        );
        writeFileSync(
          path.join(tempDir, 'src/main.ts'),
          "import { Cmp } from '~lib/cmp.jsx';\nexport const App = Cmp;\n",
        );

        const output = createSpec(tempDir, ['src/main.ts', 'src/lib/cmp.tsx'], {
          ...esmOptions,
          jsx: JsxEmit.Preserve,
          paths: { '~lib/*': ['./src/lib/*'] },
        });

        expect(output.get(path.join('dist', 'main.js'))).toContain(
          'from "./lib/cmp.jsx"',
        );
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should map .cts and .js sources to their emitted extensions', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/esm-imports'),
        ['src/uses-others.ts'],
        { ...esmOptions, allowJs: true, paths: { '~lib/*': ['./src/lib/*'] } },
      );

      const emitted = output.get('dist/uses-others.js');
      expect(emitted).toContain('from "./lib/legacy.cjs"');
      expect(emitted).toContain('from "./lib/plain.js"');
    });

    it('should leave commonjs output untouched', () => {
      const output = createSpec(
        path.join(__dirname, './fixtures/esm-imports'),
        ['src/main.ts'],
        { paths: { '~lib': ['./src/lib'] } },
      );

      expect(output.get('dist/main.js')).toContain('require("./lib")');
    });

    it('should strip the alias from declaration output too', () => {
      const output = createSpecWithDeclarations(
        path.join(__dirname, './fixtures/esm-imports'),
        ['src/main.ts'],
        { ...esmOptions, paths: { '~lib': ['./src/lib'] } },
      );

      expect(output.get('dist/main.d.ts')).not.toMatch(/from\s+['"]~lib/);
    });
  }, 15000);
});
