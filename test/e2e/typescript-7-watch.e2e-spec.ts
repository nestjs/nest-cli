import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTempDir,
  fileExists,
  freePort,
  httpGet,
  npmInstall,
  readFileContent,
  removeLocalCli,
  removeTempDir,
  scaffoldAppWithDeps,
  spawnNest,
  waitFor,
  writeFileContent,
} from './helpers.js';

/**
 * The result of every build so far. Do not wait for an exact number of them:
 * files saved right before the start are built a second time, see
 * `CATCH_UP_SCAN_DELAYS`.
 */
const getStatuses = (proc: { output: () => string }) =>
  proc.output().match(/Found \d+ errors?/g) ?? [];
const lastStatus = (proc: { output: () => string }) => getStatuses(proc).at(-1);

/**
 * Watch mode of the `tsc` builder against the native TypeScript compiler
 * (`typescript@^7.1`). Same skip policy as typescript-7.e2e-spec.ts: skip
 * only when TypeScript 7 cannot be installed; fail when it installs
 * but no longer exposes the program API.
 */
describe('Watch mode with TypeScript 7 (e2e)', () => {
  let tmpDir: string;
  let appPath: string;
  let supported = false;

  let servicePath: string;
  let tsconfigPath: string;
  let cliConfigPath: string;
  let originalService: string;
  let originalTsconfig: string;
  let originalCliConfig: string;

  const distFile = (name: string) => path.join(appPath, 'dist', name);
  const cleanDist = () =>
    fs.rmSync(path.join(appPath, 'dist'), { recursive: true, force: true });
  const isRunning = (child: { exitCode: number | null }) =>
    child.exitCode === null;

  beforeAll(() => {
    tmpDir = createTempDir('nest-e2e-ts7-watch-');
    appPath = scaffoldAppWithDeps(tmpDir, 'ts7-watch-app');
    try {
      npmInstall(appPath, '--save-dev typescript@^7.1 @nestjs/swagger');
    } catch (error) {
      console.warn(
        `TypeScript 7 watch e2e skipped: typescript@^7.1 install failed: ${error}`,
      );
      return;
    }
    removeLocalCli(appPath);
    // TypeScript 7 requires an explicit rootDir (TS5011).
    tsconfigPath = path.join(appPath, 'tsconfig.json');
    const tsconfig = JSON.parse(readFileContent(tsconfigPath));
    tsconfig.compilerOptions.rootDir = './src';
    delete tsconfig.compilerOptions.baseUrl;
    writeFileContent(tsconfigPath, JSON.stringify(tsconfig, null, 2));

    // Throws when the entry point is gone, which fails the suite on purpose.
    const hasProgramApi = execSync(
      `node -e "const m = require('typescript/sync'); process.stdout.write(String('createProgram' in m.API.prototype))"`,
      { cwd: appPath, encoding: 'utf-8', stdio: 'pipe' },
    ).includes('true');
    if (!hasProgramApi) {
      throw new Error(
        'typescript@^7.1 installed, but typescript/sync no longer exposes API.prototype.createProgram',
      );
    }

    servicePath = path.join(appPath, 'src', 'app.service.ts');
    cliConfigPath = path.join(appPath, 'nest-cli.json');
    originalService = readFileContent(servicePath);
    originalTsconfig = readFileContent(tsconfigPath);
    originalCliConfig = readFileContent(cliConfigPath);
    expect(originalService).toContain("'Hello World!'");
    supported = true;
  });

  afterAll(() => {
    removeTempDir(tmpDir);
  });

  // Every test edits files; put them back so tests stay independent.
  const restoreFiles = () => {
    if (!supported) return;
    writeFileContent(servicePath, originalService);
    writeFileContent(tsconfigPath, originalTsconfig);
    writeFileContent(cliConfigPath, originalCliConfig);
    fs.rmSync(path.join(appPath, 'src', 'bad.ts'), { force: true });
    fs.rmSync(path.join(appPath, 'src', 'orphan.ts'), { force: true });
  };

  it('start --watch rebuilds and serves the edited code', async (ctx) => {
    if (!supported) {
      return ctx.skip();
    }
    const port = 4101;
    freePort(port);
    cleanDist();
    const proc = spawnNest('start --watch', appPath, { PORT: String(port) });
    try {
      await waitFor(
        () => proc.output().includes('Nest application successfully started'),
        120_000,
      );
      await waitFor(
        async () => {
          const res = await httpGet(`http://127.0.0.1:${port}`, 2000);
          return res.status === 200 && res.body.includes('Hello World!');
        },
        30_000,
        1000,
      );

      writeFileContent(
        servicePath,
        originalService.replace("'Hello World!'", "'Hello TS7 Watch!'"),
      );

      await waitFor(
        async () => {
          const res = await httpGet(`http://127.0.0.1:${port}`, 2000);
          return res.body.includes('Hello TS7 Watch!');
        },
        90_000,
        1000,
      );
      const res = await httpGet(`http://127.0.0.1:${port}`);
      expect(res.status).toBe(200);
      expect(res.body).toBe('Hello TS7 Watch!');
    } finally {
      proc.kill();
      restoreFiles();
    }
  });

  it('build --watch emits dist, keeps running and updates dist on edit', async (ctx) => {
    if (!supported) {
      return ctx.skip();
    }
    cleanDist();
    const proc = spawnNest('build --watch', appPath);
    try {
      await waitFor(() => fileExists(distFile('main.js')), 120_000);
      expect(readFileContent(distFile('app.service.js'))).toContain(
        'Hello World!',
      );

      writeFileContent(
        servicePath,
        originalService.replace("'Hello World!'", "'Built Again!'"),
      );

      await waitFor(
        () =>
          readFileContent(distFile('app.service.js')).includes('Built Again!'),
        90_000,
      );
      expect(readFileContent(distFile('app.service.js'))).not.toContain(
        'Hello World!',
      );
      // exitCode stays null while the watcher is alive.
      expect(proc.child.exitCode).toBeNull();
    } finally {
      proc.kill();
      restoreFiles();
    }
  });

  it('build --watch reports a type error (TS2322), keeps running, and rebuilds after the fix', async (ctx) => {
    if (!supported) {
      return ctx.skip();
    }
    cleanDist();
    const badFile = path.join(appPath, 'src', 'bad.ts');
    const proc = spawnNest('build --watch', appPath);
    try {
      await waitFor(() => fileExists(distFile('main.js')), 120_000);
      expect(proc.output()).not.toContain('TS2322');

      writeFileContent(badFile, 'export const bad: number = "x";\n');
      await waitFor(() => proc.output().includes('TS2322'), 90_000);
      expect(proc.child.exitCode).toBeNull();

      // Fix the error and make a visible change in the same step.
      fs.rmSync(badFile, { force: true });
      writeFileContent(
        servicePath,
        originalService.replace("'Hello World!'", "'Fixed!'"),
      );
      await waitFor(
        () => readFileContent(distFile('app.service.js')).includes('Fixed!'),
        90_000,
      );
      expect(proc.child.exitCode).toBeNull();
    } finally {
      proc.kill();
      restoreFiles();
    }
  });

  it('build --watch rebuilds with the new config after tsconfig.json changes', async (ctx) => {
    if (!supported) {
      return ctx.skip();
    }
    // Start with declaration output off, so main.d.ts is absent.
    const tsconfig = JSON.parse(originalTsconfig);
    tsconfig.compilerOptions.declaration = false;
    writeFileContent(tsconfigPath, JSON.stringify(tsconfig, null, 2));
    cleanDist();
    const proc = spawnNest('build --watch', appPath);
    try {
      await waitFor(() => fileExists(distFile('main.js')), 120_000);
      expect(fileExists(distFile('main.d.ts'))).toBe(false);

      tsconfig.compilerOptions.declaration = true;
      writeFileContent(tsconfigPath, JSON.stringify(tsconfig, null, 2));

      await waitFor(() => fileExists(distFile('main.d.ts')), 90_000);
      expect(fileExists(distFile('main.d.ts'))).toBe(true);
      expect(proc.child.exitCode).toBeNull();
    } finally {
      proc.kill();
      restoreFiles();
    }
  });

  it('build --watch notices files outside the working directory and installed packages', async (ctx) => {
    if (!supported) {
      return ctx.skip();
    }
    const shared = path.join(tmpDir, 'shared', 'options.d.ts');
    const usesShared = path.join(appPath, 'src', 'bad.ts');
    const packages = path.join(appPath, 'node_modules');
    writeFileContent(shared, 'export declare const option: number;\n');
    writeFileContent(
      usesShared,
      "import { option } from '../../shared/options.js';\nexport const a: number = option;\n",
    );
    cleanDist();
    const proc = spawnNest('build --watch', appPath);
    try {
      await waitFor(() => proc.output().includes('Found 0 errors'), 120_000);

      writeFileContent(shared, 'export declare const option: string;\n');
      await waitFor(() => proc.output().includes('TS2322'), 90_000);

      writeFileContent(
        usesShared,
        "import { b } from 'late-package';\nexport const a: number = b;\n",
      );
      await waitFor(() => proc.output().includes('TS2307'), 90_000);

      writeFileContent(
        path.join(packages, 'late-package', 'package.json'),
        JSON.stringify({ name: 'late-package', types: 'index.d.ts' }),
      );
      writeFileContent(
        path.join(packages, 'late-package', 'index.d.ts'),
        'export declare const b: number;\n',
      );
      const record = path.join(packages, '.package-lock.json');
      writeFileContent(record, readFileContent(record));
      await waitFor(() => lastStatus(proc) === 'Found 0 errors', 90_000);
      expect(proc.child.exitCode).toBeNull();
    } finally {
      proc.kill();
      restoreFiles();
      fs.rmSync(path.join(packages, 'late-package'), {
        recursive: true,
        force: true,
      });
    }
  });

  it('build --watch finds errors in files that were not saved', async (ctx) => {
    if (!supported) {
      return ctx.skip();
    }
    const types = path.join(appPath, 'src', 'types.ts');
    const user = path.join(appPath, 'src', 'user.ts');
    writeFileContent(types, 'export type Id = number;\n');
    writeFileContent(
      user,
      "import type { Id } from './types.js';\nexport const id: Id = 1;\n",
    );
    const proc = spawnNest('build --watch', appPath);
    try {
      await waitFor(() => lastStatus(proc) === 'Found 0 errors', 90_000);

      writeFileContent(types, 'export type Id = string;\n');
      await waitFor(() => lastStatus(proc) === 'Found 1 error', 90_000);
      expect(proc.output()).toContain('src/user.ts');

      // Same types, so `user.ts` is not checked again. Its error is kept.
      const builds = getStatuses(proc).length;
      writeFileContent(types, 'export type Id = string;\nconsole.log(1);\n');
      await waitFor(
        () =>
          readFileContent(distFile('types.js')).includes('console.log(1)') &&
          getStatuses(proc).length > builds,
        90_000,
      );
      expect(lastStatus(proc)).toBe('Found 1 error');

      writeFileContent(types, 'export type Id = number;\n');
      await waitFor(() => lastStatus(proc) === 'Found 0 errors', 90_000);
    } finally {
      proc.kill();
      fs.rmSync(types, { force: true });
      fs.rmSync(user, { force: true });
    }
  });

  it('build --watch survives deleting a source file nothing imports', async (ctx) => {
    if (!supported) {
      return ctx.skip();
    }
    const orphan = path.join(appPath, 'src', 'orphan.ts');
    writeFileContent(orphan, 'export const orphan = 1;\n');
    cleanDist();
    const proc = spawnNest('build --watch', appPath);
    try {
      await waitFor(() => fileExists(distFile('orphan.js')), 120_000);

      fs.rmSync(orphan, { force: true });
      // A later edit must still be picked up: proves the watcher did not die.
      writeFileContent(
        servicePath,
        originalService.replace("'Hello World!'", "'After Delete!'"),
      );
      await waitFor(
        () =>
          readFileContent(distFile('app.service.js')).includes('After Delete!'),
        90_000,
      );
      expect(proc.child.exitCode).toBeNull();
    } finally {
      proc.kill();
      restoreFiles();
    }
  });

  it('build --watch applies compiler plugins on every rebuild', async (ctx) => {
    if (!supported) {
      return ctx.skip();
    }
    const cliConfig = JSON.parse(originalCliConfig);
    cliConfig.compilerOptions = {
      ...cliConfig.compilerOptions,
      plugins: ['@nestjs/swagger'],
    };
    writeFileContent(cliConfigPath, JSON.stringify(cliConfig, null, 2));
    const dtoPath = path.join(appPath, 'src', 'cat.dto.ts');
    writeFileContent(dtoPath, 'export class CatDto {\n  name: string;\n}\n');
    cleanDist();
    const proc = spawnNest('build --watch', appPath);
    try {
      await waitFor(() => fileExists(distFile('cat.dto.js')), 120_000);
      expect(readFileContent(distFile('cat.dto.js'))).toContain(
        'name: { required: true, type: () => String }',
      );

      writeFileContent(dtoPath, 'export class CatDto {\n  age: number;\n}\n');
      await waitFor(
        () =>
          readFileContent(distFile('cat.dto.js')).includes(
            'age: { required: true, type: () => Number }',
          ),
        90_000,
      );
      expect(proc.child.exitCode).toBeNull();
    } finally {
      proc.kill();
      fs.rmSync(dtoPath, { force: true });
      restoreFiles();
    }
  });

  it('start --watch exits on SIGTERM and leaves no app process or bound port', async (ctx) => {
    if (!supported) {
      return ctx.skip();
    }
    const port = 4102;
    freePort(port);
    cleanDist();
    const proc = spawnNest('start --watch', appPath, { PORT: String(port) });
    const pgid = proc.child.pid!;
    // pgrep/lsof exit 1 when nothing matches, which is the "clean" outcome.
    const output = (cmd: string) => {
      try {
        return execSync(cmd, { encoding: 'utf-8' }).trim();
      } catch {
        return '';
      }
    };
    try {
      await waitFor(
        () => proc.output().includes('Nest application successfully started'),
        120_000,
      );
      const res = await httpGet(`http://127.0.0.1:${port}`);
      expect(res.status).toBe(200);

      const exited = new Promise<void>((resolve) =>
        proc.child.once('exit', () => resolve()),
      );
      // A terminal delivers the signal to the whole foreground group, which
      // is what this simulates. Signalling the CLI pid alone is not covered:
      // with the default shell: true on Linux the CLI forwards it to the
      // wrapping /bin/sh, not to the app.
      process.kill(-pgid, 'SIGTERM');
      await Promise.race([
        exited,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('CLI did not exit on SIGTERM')),
            30_000,
          ),
        ),
      ]);

      try {
        await waitFor(() => output(`pgrep -g ${pgid}`) === '', 15_000);
      } catch (error) {
        // Name the survivors (executable name only) so a CI failure says
        // which process outlived the CLI.
        throw new Error(
          `${(error as Error).message}; left in the group:\n${output(`ps -A -o pid=,ppid=,pgid=,stat=,comm= | awk '$3 == ${pgid}'`)}\nCLI output:\n${proc.output().slice(-2000)}`,
        );
      }
      await waitFor(() => output(`lsof -ti :${port}`) === '', 15_000);
    } finally {
      proc.kill();
      restoreFiles();
    }
  });

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    it(`exits on ${signal} without leaving processes in its group`, async (ctx) => {
      if (!supported) {
        return ctx.skip();
      }
      cleanDist();
      const proc = spawnNest('build --watch', appPath);
      const pgid = proc.child.pid!;
      try {
        await waitFor(() => fileExists(distFile('main.js')), 120_000);
        expect(proc.child.exitCode).toBeNull();

        const exited = new Promise<void>((resolve) =>
          proc.child.once('exit', () => resolve()),
        );
        // Signal only the CLI process, as a user's Ctrl+C / `kill` would.
        process.kill(pgid, signal);
        await Promise.race([
          exited,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error(`CLI did not exit on ${signal}`)),
              30_000,
            ),
          ),
        ]);

        // `pgrep -g` prints one pid per surviving group member; none expected.
        await waitFor(() => {
          try {
            return (
              execSync(`pgrep -g ${pgid}`, { encoding: 'utf-8' }).trim() === ''
            );
          } catch {
            // pgrep exits 1 when nothing matches.
            return true;
          }
        }, 15_000);
      } finally {
        proc.kill();
        restoreFiles();
      }
    });
  }
});
