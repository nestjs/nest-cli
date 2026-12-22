import { ChildProcess, fork } from 'child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { FOUND_NO_ISSUES_METADATA_GENERATION_SKIPPED } from '../../lib/compiler/swc/constants.js';
import { createTempDir, npmInstall, removeTempDir } from './helpers.js';

// Remembers every class it has seen, like the visitors of "@nestjs/swagger" and
// "@nestjs/graphql", and throws on a class without a name, as the Swagger one
// does. With "broken", the generated file never passes the check and each
// visitor instance writes a different one.
const PLUGIN = `
const ts = require('typescript');
const { basename } = require('path');
const { factory } = ts;
const object = (name, value) => factory.createObjectLiteralExpression([
  factory.createPropertyAssignment(name, factory.createIdentifier(value)),
]);
let instances = 0;
exports.before = () => () => (sourceFile) => sourceFile;
exports.ReadonlyVisitor = class {
  constructor({ broken }) {
    this.extra = broken ? { ['Run' + instances++]: object('type', 'missing') } : {};
    this.files = {};
    this.typeImports = {};
  }
  visit(program, sourceFile) {
    if (!sourceFile.fileName.endsWith('.dto.ts')) return;
    const path = './' + basename(sourceFile.fileName, '.ts');
    this.typeImports[path] = 'await import("' + path + '")';
    this.files[path] ??= {};
    for (const { name } of sourceFile.statements.filter(ts.isClassDeclaration)) {
      if (!name) throw new Error('Found a class without a name');
      this.files[path][name.text] = object('type', 't["' + path + '"].' + name.text);
    }
  }
  collect() {
    return {
      models: Object.entries(this.files).map(([path, classes]) => [
        factory.createCallExpression(
          factory.createToken(ts.SyntaxKind.ImportKeyword),
          undefined,
          [factory.createStringLiteral(path)],
        ),
        { ...classes, ...this.extra },
      ]),
    };
  }
};
`;

describe('Forked Type-Checker E2E', () => {
  let child: ChildProcess | undefined;
  let tempDir: string | undefined;

  afterEach(() => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    child = undefined;
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it('exits with code 0 when the parent IPC channel disconnects while watching', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nest-forked-tc-'));
    mkdirSync(join(tempDir, 'src'));
    const tsconfigPath = join(tempDir, 'tsconfig.json');
    writeFileSync(
      tsconfigPath,
      JSON.stringify({
        compilerOptions: {
          target: 'ES2021',
          module: 'commonjs',
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        include: ['src/**/*'],
      }),
    );
    writeFileSync(join(tempDir, 'src/main.ts'), 'export const ready = true;\n');

    child = fork(
      resolve('lib/compiler/swc/forked-type-checker.js'),
      [tsconfigPath, 'undefined', 'src', '[]'],
      { cwd: tempDir, silent: true },
    );

    await new Promise<void>((resolveReady, rejectReady) => {
      let output = '';
      const timer = setTimeout(() => {
        rejectReady(
          new Error(`Timed out waiting for watcher startup. Output: ${output}`),
        );
      }, 15_000);

      const onData = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes(FOUND_NO_ISSUES_METADATA_GENERATION_SKIPPED)) {
          clearTimeout(timer);
          child?.stdout?.off('data', onData);
          child?.stderr?.off('data', onData);
          resolveReady();
        }
      };

      child?.stdout?.on('data', onData);
      child?.stderr?.on('data', onData);
      child?.once('error', (err) => {
        clearTimeout(timer);
        rejectReady(err);
      });
    });

    const exitPromise = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        rejectExit(new Error('Timed out waiting for child process to exit'));
      }, 5_000);

      child?.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolveExit({ code, signal });
      });
    });

    child.disconnect();
    await expect(exitPromise).resolves.toEqual({ code: 0, signal: null });
  });

  it('does not report zero issues on initial startup when compilation has type errors', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nest-forked-tc-err-'));
    mkdirSync(join(tempDir, 'src'));
    const tsconfigPath = join(tempDir, 'tsconfig.json');
    writeFileSync(
      tsconfigPath,
      JSON.stringify({
        compilerOptions: {
          target: 'ES2021',
          module: 'commonjs',
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        include: ['src/**/*'],
      }),
    );
    writeFileSync(
      join(tempDir, 'src/main.ts'),
      "export const broken: number = 'oops';\n",
    );

    child = fork(
      resolve('lib/compiler/swc/forked-type-checker.js'),
      [tsconfigPath, 'undefined', 'src', '[]'],
      { cwd: tempDir, silent: true },
    );

    let output = '';
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => {
        rejectReady(
          new Error(`Timed out waiting for error output. Output: ${output}`),
        );
      }, 15_000);

      const onData = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('Found 1 error')) {
          clearTimeout(timer);
          setTimeout(() => {
            child?.stdout?.off('data', onData);
            child?.stderr?.off('data', onData);
            resolveReady();
          }, 250);
        }
      };

      child?.stdout?.on('data', onData);
      child?.stderr?.on('data', onData);
      child?.once('error', (err) => {
        clearTimeout(timer);
        rejectReady(err);
      });
    });

    expect(output).toContain('Found 1 error');
    expect(output).not.toContain(FOUND_NO_ISSUES_METADATA_GENERATION_SKIPPED);
    expect(output).not.toContain('Found 0 issues');

    const exitPromise = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        rejectExit(new Error('Timed out waiting for child process to exit'));
      }, 5_000);

      child?.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolveExit({ code, signal });
      });
    });

    child.disconnect();
    await expect(exitPromise).resolves.toEqual({ code: 0, signal: null });
  });

  // With TypeScript 7 alone, only the plugins of Nest are allowed.
  describe.each([
    { version: 6, pluginName: 'dto-plugin' },
    { version: 7, pluginName: '@nestjs/swagger' },
  ])('plugin metadata (TypeScript $version)', ({ version, pluginName }) => {
    let output: string;
    let typescriptDir = resolve('node_modules/typescript');
    let installDir: string | undefined;

    beforeAll(() => {
      if (version === 7) {
        installDir = createTempDir('nest-forked-tc-ts7-');
        writeFileSync(join(installDir, 'package.json'), '{}');
        npmInstall(installDir, 'typescript@^7.1');
        typescriptDir = join(installDir, 'node_modules/typescript');
      }
    });

    afterAll(() => {
      if (installDir) {
        removeTempDir(installDir);
      }
    });

    const write = (file: string, content: string) =>
      writeFileSync(join(tempDir!, 'src', file), content);
    const readMetadata = () =>
      readFileSync(join(tempDir!, 'src/metadata.ts'), 'utf8');
    const countFailedChecks = () =>
      (output.match(/Found \d+ errors?\./g) ?? []).length;
    const waitFor = <T>(callback: () => T | Promise<T>) =>
      vi.waitFor(callback, { timeout: 20_000, interval: 100 });
    // The check after a write to the metadata must not change it back.
    const expectMetadataToSettle = async (
      assert: (metadata: string) => void,
    ) => {
      await waitFor(() => assert(readMetadata()));
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      assert(readMetadata());
    };

    async function startChecker(pluginOptions = {}) {
      tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'nest-forked-tc-')));
      const pluginDir = join(tempDir, 'node_modules', pluginName);
      mkdirSync(pluginDir, { recursive: true });
      symlinkSync(
        typescriptDir,
        join(tempDir, 'node_modules/typescript'),
        'junction',
      );
      writeFileSync(join(pluginDir, 'plugin.js'), PLUGIN);
      writeFileSync(
        join(tempDir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2021',
            module: 'commonjs',
            skipLibCheck: true,
            types: [],
          },
          include: ['src/**/*'],
        }),
      );
      mkdirSync(join(tempDir, 'src'));
      write('cat.dto.ts', 'export class CatDto {}\n');
      write('dog.dto.ts', 'export class DogDto {}\n');
      write(
        'metadata.ts',
        `export default async () => [
          (await import('./cat.dto')).CatDto,
          (await import('./dog.dto')).DogDto,
        ];\n`,
      );

      output = '';
      child = fork(
        resolve('lib/compiler/swc/forked-type-checker.js'),
        [
          join(tempDir, 'tsconfig.json'),
          'undefined',
          'src',
          JSON.stringify([{ name: pluginName, options: pluginOptions }]),
        ],
        { cwd: tempDir, silent: true },
      );
      child.stdout?.on('data', (chunk) => (output += chunk));
      child.stderr?.on('data', (chunk) => (output += chunk));

      await waitFor(() => expect(readMetadata()).toContain('eslint-disable'));
    }

    it('regenerates the metadata after a class is renamed', async () => {
      await startChecker();

      write('cat.dto.ts', 'export class KittenDto {}\n');

      await expectMetadataToSettle((metadata) => {
        expect(metadata).toContain('KittenDto');
        expect(metadata).not.toContain('CatDto');
      });
    });

    it('keeps regenerating the metadata after a plugin throws on code being edited', async () => {
      await startChecker();

      write('cat.dto.ts', 'export class {}\n');
      await waitFor(() =>
        expect(output).toContain('Found a class without a name'),
      );

      write('cat.dto.ts', 'export class KittenDto {}\n');

      await expectMetadataToSettle((metadata) => {
        expect(metadata).toContain('KittenDto');
        expect(metadata).not.toContain('CatDto');
      });
    });

    it('regenerates the metadata after files are renamed and removed', async () => {
      await startChecker();

      renameSync(
        join(tempDir!, 'src/cat.dto.ts'),
        join(tempDir!, 'src/kitten.dto.ts'),
      );

      await expectMetadataToSettle((metadata) => {
        expect(metadata).toContain('./kitten.dto');
        expect(metadata).not.toContain('./cat.dto');
      });

      rmSync(join(tempDir!, 'src/dog.dto.ts'));

      await expectMetadataToSettle((metadata) => {
        expect(metadata).toContain('./kitten.dto');
        expect(metadata).not.toContain('./dog.dto');
      });
    });

    it('keeps the metadata while only other files have errors', async () => {
      await startChecker();
      const metadata = readMetadata();

      write(
        'cat.dto.ts',
        'export class CatDto {}\nexport class CowDto {}\nexport const port: number = "3000";\n',
      );

      await waitFor(() => expect(countFailedChecks()).toBeGreaterThan(0));
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(readMetadata()).toBe(metadata);
    });

    it('does not keep rewriting metadata that cannot pass the type check', async () => {
      await startChecker({ broken: true });

      for (const name of ['KittenDto', 'CowDto']) {
        write('cat.dto.ts', `export class ${name} {}\n`);

        await waitFor(async () => {
          expect(readMetadata()).toContain(name);
          const failedChecks = countFailedChecks();
          await new Promise((resolve) => setTimeout(resolve, 1_500));
          expect(countFailedChecks()).toBe(failedChecks);
        });
      }
      expect(child!.exitCode).toBeNull();
    });
  });
});
