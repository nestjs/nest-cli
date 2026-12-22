import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTempDir,
  fileExists,
  npmInstall,
  readFileContent,
  removeLocalCli,
  removeTempDir,
  runNest,
  runNestRaw,
  scaffoldAppWithDeps,
  writeFileContent,
} from './helpers.js';

/**
 * Runs the `tsc` builder against the native TypeScript compiler
 * (`typescript@^7.1`). The suite skips itself only when TypeScript 7
 * cannot be installed (offline CI). If it installs but no longer
 * exposes the program API, the suite fails, so an upstream API change
 * cannot pass CI as a silent skip.
 */
describe('Build Command with TypeScript 7 (e2e)', () => {
  let tmpDir: string;
  let appPath: string;
  let supported = false;

  beforeAll(() => {
    tmpDir = createTempDir('nest-e2e-ts7-');
    appPath = scaffoldAppWithDeps(tmpDir, 'ts7-app');
    try {
      npmInstall(appPath, '--save-dev typescript@^7.1 @nestjs/swagger');
    } catch (error) {
      console.warn(
        `TypeScript 7 e2e skipped: typescript@^7.1 install failed: ${error}`,
      );
      return;
    }
    // The scaffolded app ships the published CLI; the one under test must
    // run, so the local copy goes after the last `npm install`.
    removeLocalCli(appPath);
    // TypeScript 7 requires an explicit rootDir (TS5011).
    const tsconfigPath = path.join(appPath, 'tsconfig.json');
    const tsconfig = JSON.parse(readFileContent(tsconfigPath));
    tsconfig.compilerOptions.rootDir = './src';
    delete tsconfig.compilerOptions.baseUrl;
    writeFileContent(tsconfigPath, JSON.stringify(tsconfig, null, 2));

    // Throws (ERR_PACKAGE_PATH_NOT_EXPORTED) when the entry point is gone,
    // which fails the suite on purpose.
    const hasProgramApi = execSync(
      `node -e "const m = require('typescript/sync'); process.stdout.write(String('createProgram' in m.API.prototype))"`,
      { cwd: appPath, encoding: 'utf-8', stdio: 'pipe' },
    ).includes('true');
    if (!hasProgramApi) {
      throw new Error(
        'typescript@^7.1 installed, but typescript/sync no longer exposes API.prototype.createProgram',
      );
    }
    supported = true;
  });

  afterAll(() => {
    removeTempDir(tmpDir);
  });

  it('builds through the native API and produces runnable output', (ctx) => {
    if (!supported) {
      return ctx.skip();
    }
    fs.rmSync(path.join(appPath, 'dist'), { recursive: true, force: true });

    runNest('build', appPath);

    const main = path.join(appPath, 'dist', 'main.js');
    expect(fileExists(main)).toBe(true);
    expect(fileExists(path.join(appPath, 'dist', 'app.module.js'))).toBe(true);
    expect(readFileContent(main)).toContain('NestFactory');
    // Syntax-check the emitted entry point without starting the server.
    expect(() =>
      execSync(`node --check "${main}"`, { cwd: appPath, stdio: 'pipe' }),
    ).not.toThrow();
  });

  it('reports type errors and exits with 1', (ctx) => {
    if (!supported) {
      return ctx.skip();
    }
    const badFile = path.join(appPath, 'src', 'bad.ts');
    writeFileContent(badFile, 'export const bad: number = "x";\n');
    try {
      const { exitCode, stderr } = runNestRaw('build', appPath);
      expect(exitCode).toBe(1);
      expect(stderr).toContain('TS2322');
    } finally {
      fs.rmSync(badFile, { force: true });
    }
  });

  it('reports a compiler option that TypeScript 7 rejects', (ctx) => {
    if (!supported) {
      return ctx.skip();
    }
    const configPath = path.join(appPath, 'tsconfig.es5.json');
    writeFileContent(
      configPath,
      JSON.stringify({
        extends: './tsconfig.json',
        compilerOptions: { target: 'es5' },
      }),
    );
    try {
      const { exitCode, stderr } = runNestRaw(
        'build --path tsconfig.es5.json',
        appPath,
      );
      expect(exitCode).toBe(1);
      expect(stderr).toContain('TS5108');
    } finally {
      fs.rmSync(configPath, { force: true });
    }
  });

  it('rewrites "paths" aliases in imports only, and prints paths relative to the working directory', (ctx) => {
    if (!supported) {
      return ctx.skip();
    }
    const configPath = path.join(appPath, 'config', 'tsconfig.json');
    writeFileContent(
      configPath,
      JSON.stringify({
        extends: '../tsconfig.json',
        compilerOptions: {
          rootDir: '../src',
          outDir: '../dist',
          paths: { '@alias/*': ['../src/*'] },
        },
        include: ['../src'],
      }),
    );
    const file = path.join(appPath, 'src', 'aliased.ts');
    const text = "import { AppService } from '@alias/app.service.js';";
    writeFileContent(
      file,
      `${text}\nexport const text = ${JSON.stringify(text)};\nexport const service = new AppService();\n`,
    );
    try {
      runNest('build --path config/tsconfig.json', appPath);
      const output = readFileContent(path.join(appPath, 'dist', 'aliased.js'));
      expect(output).toMatch(/["']\.\/app\.service(\.js)?["']/);
      expect(output).toContain(JSON.stringify(text));

      writeFileContent(file, 'export const bad: number = "x";\n');
      const { stderr } = runNestRaw(
        'build --path config/tsconfig.json',
        appPath,
      );
      expect(stderr.replace(/\x1b\[\d+m/g, '')).toContain(
        'src/aliased.ts:1:14',
      );
      expect(stderr).not.toContain('../src/aliased.ts');
    } finally {
      fs.rmSync(file, { force: true });
      fs.rmSync(path.dirname(configPath), { recursive: true, force: true });
    }
  });

  it('rejects the webpack builder before ts-loader crashes', (ctx) => {
    if (!supported) {
      return ctx.skip();
    }
    const { exitCode, stderr } = runNestRaw('build --webpack', appPath);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('which the "webpack" builder cannot use');
  });

  it('runs compiler plugins through TypeScript 6 and still type-checks', (ctx) => {
    if (!supported) {
      return ctx.skip();
    }
    const cliConfigPath = path.join(appPath, 'nest-cli.json');
    const original = readFileContent(cliConfigPath);
    const cliConfig = JSON.parse(original);
    cliConfig.compilerOptions = {
      ...cliConfig.compilerOptions,
      plugins: ['@nestjs/swagger'],
    };
    writeFileContent(cliConfigPath, JSON.stringify(cliConfig, null, 2));
    const dtoPath = path.join(appPath, 'src', 'cat.dto.ts');
    writeFileContent(dtoPath, 'export class CatDto {\n  name: string;\n}\n');
    try {
      runNest('build', appPath);
      expect(
        readFileContent(path.join(appPath, 'dist', 'cat.dto.js')),
      ).toContain('_OPENAPI_METADATA_FACTORY');

      writeFileContent(dtoPath, 'export const bad: number = "x";\n');
      const { exitCode, stderr } = runNestRaw('build', appPath);
      expect(exitCode).toBe(1);
      expect(stderr).toContain('TS2322');
    } finally {
      fs.rmSync(dtoPath, { force: true });
      writeFileContent(cliConfigPath, original);
    }
  });
});
