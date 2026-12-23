import { execSync, spawnSync } from 'child_process';
import * as path from 'path';
import * as crypto from 'crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  convertToCjs,
  createCliSymlink,
  createTempDir,
  enableRspack,
  enableWebpack,
  freePort,
  httpGet,
  installWebpackDeps,
  readFileContent,
  removeLink,
  removeLocalCli,
  removeTempDir,
  runNest,
  runNestRaw,
  scaffoldAppWithDeps,
  scaffoldEsmAppWithDeps,
  scaffoldMonorepoWithDeps,
  spawnNest,
  waitFor,
  writeFileContent,
} from './helpers.js';

it.each(['explicit', 'composite', 'implicit'])(
  'starts a tsc application with %s root above sourceRoot',
  (rootKind) => {
    const dir = createTempDir('nest-e2e-start-root-');
    const write = (name: string, content: string) =>
      writeFileContent(path.join(dir, name), content);
    try {
      const configPath =
        rootKind === 'explicit' ? 'tsconfig.json' : 'workspace/tsconfig.json';
      write('nest-cli.json', JSON.stringify({ sourceRoot: 'workspace/src' }));
      write(
        configPath,
        JSON.stringify({
          compilerOptions: {
            ...(rootKind === 'explicit'
              ? { rootDir: 'workspace', outDir: 'dist' }
              : {
                  ...(rootKind === 'composite' ? { composite: true } : {}),
                  outDir: '../dist',
                }),
            module: 'nodenext',
            types: [],
          },
          include: [rootKind === 'explicit' ? 'workspace/**/*.ts' : '**/*.ts'],
        }),
      );
      write('workspace/src/main.ts', 'console.log("entry executed");');
      if (rootKind === 'implicit') {
        write('workspace/setup.ts', 'export {};');
      }

      const { stdout, stderr, exitCode } = runNestRaw(
        `start --builder tsc --path ${configPath} --no-shell`,
        dir,
      );

      expect(exitCode, stderr).toBe(0);
      expect(stdout).toContain('entry executed');
    } finally {
      removeTempDir(dir);
    }
  },
);

it('should watch env files only after the first successful compilation', async () => {
  const dir = createTempDir('nest-e2e-watch-env-');
  const write = (name: string, content: string) =>
    writeFileContent(path.join(dir, name), content);
  write(
    'nest-cli.json',
    JSON.stringify({
      sourceRoot: 'src',
      compilerOptions: { assets: ['*.txt'] },
    }),
  );
  write(
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        rootDir: 'src',
        outDir: 'dist',
        noEmitOnError: true,
        module: 'nodenext',
      },
      include: ['src'],
    }),
  );
  write('src/main.ts', 'const n: number = "invalid";');
  write('src/asset.txt', 'original');
  write('.env', 'NEST_TEST_ENV=initial');
  // An asset change can restart the output of a previous build.
  write(
    'dist/main.js',
    'console.log("previous:" + process.env.NEST_TEST_ENV);',
  );
  const proc = spawnNest(
    'start --watch --watchAssets --no-shell --env-file .env',
    dir,
  );
  try {
    await waitFor(() => proc.output().includes('TS2322'));
    write('src/asset.txt', 'changed');
    await waitFor(() => proc.output().includes('previous:initial'));
    write('.env', 'NEST_TEST_ENV=before');
    // Allow time for a filesystem event and the CLI's restart debounce.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(proc.output()).not.toContain('previous:before');

    write(
      'src/main.ts',
      'declare const process: { env: Record<string, string> }; console.log("built:" + process.env.NEST_TEST_ENV);',
    );
    await waitFor(() => proc.output().includes('built:before'));
    write('.env', 'NEST_TEST_ENV=after');
    await waitFor(() => proc.output().includes('built:after'));
  } finally {
    proc.kill();
    removeTempDir(dir);
  }
});

it.each([true, false])(
  'preserves literal application arguments when shell is %s',
  (shell) => {
    const dir = createTempDir('nest-e2e-start-args-');
    const write = (name: string, content: string) =>
      writeFileContent(path.join(dir, name), content);
    try {
      write('nest-cli.json', JSON.stringify({ sourceRoot: 'src' }));
      write(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            rootDir: 'src',
            outDir: 'dist',
            module: 'nodenext',
            types: [],
          },
          include: ['src'],
        }),
      );
      write(
        'src/main.ts',
        'declare const process: { argv: string[] }; console.log(JSON.stringify(process.argv.slice(2)));',
      );
      const args = [
        '{"label":"$NEST_ARGV_TEST","price":"$100"}',
        // cmd.exe ends a command at a line break
        ...(process.platform === 'win32' ? [] : ['first\nsecond']),
        'tab\tseparated',
        'backslash\\path',
        'C:\\trailing\\',
        'single\' and double" quote',
        '%NEST_ARGV_TEST% & ^ | <>',
        '',
      ];
      const result = spawnSync(
        process.execPath,
        [
          path.resolve('bin/nest.js'),
          'start',
          shell ? '--shell' : '--no-shell',
          '--',
          ...args,
        ],
        {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, NEST_ARGV_TEST: 'expanded' },
          timeout: 30_000,
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual(args);
    } finally {
      removeTempDir(dir);
    }
  },
);

describe('Start Command - CJS project (e2e)', () => {
  let tmpDir: string;
  let appPath: string;

  beforeAll(() => {
    tmpDir = createTempDir('nest-e2e-start-');
    appPath = scaffoldAppWithDeps(tmpDir, 'start-app');
    convertToCjs(appPath);
    // Pre-build so that start is faster
    runNest('build', appPath);
  });

  afterAll(() => {
    removeTempDir(tmpDir);
  });

  // Allow port to be released between tests
  afterEach(async () => {
    await new Promise((r) => setTimeout(r, 500));
  });

  it('should start the application and respond to HTTP requests', async () => {
    const port = 4001;
    const proc = spawnNest('start', appPath, { PORT: String(port) });

    try {
      await waitFor(
        () => proc.output().includes('Nest application successfully started'),
        60_000,
      );

      const response = await httpGet(`http://127.0.0.1:${port}`);
      expect(response.status).toBe(200);
      expect(response.body).toContain('Hello World!');
    } finally {
      proc.kill();
    }
  });

  it('should start with --debug flag', async () => {
    const port = 4002;
    const proc = spawnNest('start --debug', appPath, { PORT: String(port) });

    try {
      await waitFor(
        () => proc.output().includes('Nest application successfully started'),
        60_000,
      );

      expect(proc.output()).toMatch(/Debugger listening on/);

      const response = await httpGet(`http://127.0.0.1:${port}`);
      expect(response.status).toBe(200);
    } finally {
      proc.kill();
    }
  });

  it('should start with --exec flag', async () => {
    const port = 4003;
    const proc = spawnNest('start --exec node', appPath, {
      PORT: String(port),
    });

    try {
      await waitFor(
        () => proc.output().includes('Nest application successfully started'),
        60_000,
      );

      const response = await httpGet(`http://127.0.0.1:${port}`);
      expect(response.status).toBe(200);
    } finally {
      proc.kill();
    }
  });

  it('should start in --watch mode and rebuild on file change', async () => {
    const port = 4004;
    freePort(port);

    // Ensure the source file has the original content before starting
    const servicePath = path.join(appPath, 'src', 'app.service.ts');
    const original = readFileContent(servicePath);
    if (!original.includes("'Hello World!'")) {
      writeFileContent(
        servicePath,
        original.replace("'Hello Watch!'", "'Hello World!'"),
      );
      // Give the filesystem some time to settle
      await new Promise((r) => setTimeout(r, 1000));
    }

    // Clean dist so tsc --watch recompiles from source
    execSync('rm -rf dist', { cwd: appPath, stdio: 'ignore' });

    const proc = spawnNest('start --watch', appPath, {
      PORT: String(port),
    });

    try {
      // Wait for the initial compilation + start
      await waitFor(
        () => proc.output().includes('Nest application successfully started'),
        60_000,
      );

      // Verify initial response (retry until server is fully ready)
      await waitFor(
        async () => {
          try {
            const res = await httpGet(`http://127.0.0.1:${port}`, 2000);
            return res.status === 200 && res.body.includes('Hello World!');
          } catch {
            return false;
          }
        },
        30_000,
        1000,
      );

      const response = await httpGet(`http://127.0.0.1:${port}`);
      expect(response.status).toBe(200);
      expect(response.body).toContain('Hello World!');

      // Now modify a source file to trigger a rebuild
      const modified = readFileContent(servicePath).replace(
        "'Hello World!'",
        "'Hello Watch!'",
      );
      writeFileContent(servicePath, modified);

      // Wait for the server to restart and serve the new content
      await waitFor(
        async () => {
          try {
            const res = await httpGet(`http://127.0.0.1:${port}`, 2000);
            return res.body.includes('Hello Watch!');
          } catch {
            return false;
          }
        },
        60_000,
        1000,
      );

      const response2 = await httpGet(`http://127.0.0.1:${port}`);
      expect(response2.status).toBe(200);
      expect(response2.body).toContain('Hello Watch!');
    } finally {
      proc.kill();
      // Restore the original source file for subsequent tests
      writeFileContent(servicePath, original);
    }
  });

  describe('with SWC builder', () => {
    beforeAll(() => {
      execSync('npm install --save-dev @swc/cli @swc/core', {
        cwd: appPath,
        encoding: 'utf-8',
        timeout: 120_000,
        stdio: 'pipe',
      });
    });

    it('should start with --builder swc', async () => {
      const port = 4005;
      const proc = spawnNest('start --builder swc', appPath, {
        PORT: String(port),
      });

      try {
        await waitFor(
          () => proc.output().includes('Nest application successfully started'),
          60_000,
        );

        const response = await httpGet(`http://127.0.0.1:${port}`);
        expect(response.status).toBe(200);
        expect(response.body).toContain('Hello');
      } finally {
        proc.kill();
      }
    });
  });
});

describe('Start Command - Monorepo with webpack (e2e)', () => {
  let tmpDir: string;
  let monoPath: string;

  beforeAll(() => {
    tmpDir = createTempDir('nest-e2e-start-mono-');
    monoPath = scaffoldMonorepoWithDeps(tmpDir, 'primary', 'worker');
    convertToCjs(monoPath);
    installWebpackDeps(monoPath);
  });

  afterAll(() => {
    removeTempDir(tmpDir);
  });

  afterEach(async () => {
    await new Promise((r) => setTimeout(r, 500));
  });

  it('should start the default app with webpack in monorepo mode', async () => {
    const port = 4006;
    const proc = spawnNest('start', monoPath, { PORT: String(port) });

    try {
      await waitFor(
        () => proc.output().includes('Nest application successfully started'),
        60_000,
      );

      expect(proc.output()).toContain('webpack');
      expect(proc.output()).toContain('compiled successfully');

      const response = await httpGet(`http://127.0.0.1:${port}`);
      expect(response.status).toBe(200);
    } finally {
      proc.kill();
    }
  });

  it('should start a specific sub-app by name in monorepo mode', async () => {
    const port = 4007;
    // Patch the worker entryFile to use PORT env or specific port
    const workerMain = path.join(monoPath, 'apps', 'worker', 'src', 'main.ts');
    const mainContent = readFileContent(workerMain);
    if (!mainContent.includes('process.env.PORT')) {
      writeFileContent(
        workerMain,
        mainContent.replace('3000', 'process.env.PORT ?? 3000'),
      );
    }

    const proc = spawnNest('start worker', monoPath, {
      PORT: String(port),
    });

    try {
      await waitFor(
        () => proc.output().includes('Nest application successfully started'),
        60_000,
      );

      expect(proc.output()).toContain('webpack');

      const response = await httpGet(`http://127.0.0.1:${port}`);
      expect(response.status).toBe(200);
    } finally {
      proc.kill();
    }
  });

  it('should start in --watch mode with webpack in monorepo mode', async () => {
    const port = 4008;
    const proc = spawnNest('start --watch', monoPath, {
      PORT: String(port),
    });

    try {
      await waitFor(
        () => proc.output().includes('Nest application successfully started'),
        60_000,
      );

      expect(proc.output()).toContain('webpack');

      const response = await httpGet(`http://127.0.0.1:${port}`);
      expect(response.status).toBe(200);
    } finally {
      proc.kill();
    }
  });
});

describe('Start Command - ESM project (e2e)', () => {
  let tmpDir: string;
  let appPath: string;

  beforeAll(() => {
    tmpDir = createTempDir('nest-e2e-start-esm-');
    appPath = scaffoldEsmAppWithDeps(tmpDir, 'esm-app');
    // Pre-build so that start is faster
    runNest('build', appPath);
  });

  afterAll(() => {
    removeTempDir(tmpDir);
  });

  afterEach(async () => {
    await new Promise((r) => setTimeout(r, 500));
  });

  it('should start an ESM project with top-level await', async () => {
    const port = 4010;
    const proc = spawnNest('start', appPath, { PORT: String(port) });

    try {
      await waitFor(
        () => proc.output().includes('Nest application successfully started'),
        60_000,
      );

      const response = await httpGet(`http://127.0.0.1:${port}`);
      expect(response.status).toBe(200);
      expect(response.body).toContain('Hello World!');
    } finally {
      proc.kill();
    }
  });

  it('should start an ESM project with --watch mode and rebuild on file change', async () => {
    const port = 4011;
    freePort(port);

    const servicePath = path.join(appPath, 'src', 'app.service.ts');
    const original = readFileContent(servicePath);

    // Clean dist so tsc --watch recompiles from source
    execSync('rm -rf dist', { cwd: appPath, stdio: 'ignore' });

    const proc = spawnNest('start --watch', appPath, {
      PORT: String(port),
    });

    try {
      await waitFor(
        () => proc.output().includes('Nest application successfully started'),
        60_000,
      );

      await waitFor(
        async () => {
          try {
            const res = await httpGet(`http://127.0.0.1:${port}`, 2000);
            return res.status === 200 && res.body.includes('Hello World!');
          } catch {
            return false;
          }
        },
        30_000,
        1000,
      );

      const response = await httpGet(`http://127.0.0.1:${port}`);
      expect(response.status).toBe(200);
      expect(response.body).toContain('Hello World!');

      // Modify a source file to trigger a rebuild
      const modified = original.replace("'Hello World!'", "'Hello ESM!'");
      writeFileContent(servicePath, modified);

      await waitFor(
        async () => {
          try {
            const res = await httpGet(`http://127.0.0.1:${port}`, 2000);
            return res.body.includes('Hello ESM!');
          } catch {
            return false;
          }
        },
        60_000,
        1000,
      );

      const response2 = await httpGet(`http://127.0.0.1:${port}`);
      expect(response2.status).toBe(200);
      expect(response2.body).toContain('Hello ESM!');
    } finally {
      proc.kill();
      writeFileContent(servicePath, original);
    }
  });

  it('should start an ESM project with --debug flag', async () => {
    const port = 4012;
    const proc = spawnNest('start --debug', appPath, { PORT: String(port) });

    try {
      await waitFor(
        () => proc.output().includes('Nest application successfully started'),
        60_000,
      );

      expect(proc.output()).toMatch(/Debugger listening on/);

      const response = await httpGet(`http://127.0.0.1:${port}`);
      expect(response.status).toBe(200);
    } finally {
      proc.kill();
    }
  });

  describe('with SWC builder', () => {
    beforeAll(() => {
      execSync('npm install --save-dev @swc/cli @swc/core', {
        cwd: appPath,
        encoding: 'utf-8',
        timeout: 120_000,
        stdio: 'pipe',
      });
      // The install restores the published @nestjs/cli into node_modules,
      // which would shadow the CLI under test — remove it again.
      removeLocalCli(appPath);
    });

    it('should start an ESM project with --builder swc', async () => {
      const port = 4013;
      const proc = spawnNest('start --builder swc', appPath, {
        PORT: String(port),
      });

      try {
        await waitFor(
          () => proc.output().includes('Nest application successfully started'),
          60_000,
        );

        const response = await httpGet(`http://127.0.0.1:${port}`);
        expect(response.status).toBe(200);
        expect(response.body).toContain('Hello');
      } finally {
        proc.kill();
      }
    });

    it('should start an ESM project with --builder swc --watch --type-check', async () => {
      const port = 4014;
      freePort(port);
      const proc = spawnNest(
        'start --builder swc --watch --type-check',
        appPath,
        { PORT: String(port) },
      );

      try {
        await waitFor(
          () => proc.output().includes('Nest application successfully started'),
          60_000,
        );

        const response = await httpGet(`http://127.0.0.1:${port}`);
        expect(response.status).toBe(200);
        expect(response.body).toContain('Hello');
      } finally {
        proc.kill();
      }
    });
  });
});

describe('Start Command - ESM project with rspack (e2e)', () => {
  let tmpDir: string;
  let appPath: string;

  beforeAll(() => {
    tmpDir = createTempDir('nest-e2e-start-esm-rs-');
    appPath = scaffoldEsmAppWithDeps(tmpDir, 'esm-rs-app');
    enableRspack(appPath);
    // Remove the locally-installed @nestjs/cli so the development CLI is used
    removeLocalCli(appPath);
  });

  afterAll(() => {
    removeTempDir(tmpDir);
  });

  afterEach(async () => {
    await new Promise((r) => setTimeout(r, 500));
  });

  it('should build an ESM project with rspack and produce clean ESM output', () => {
    const { stdout, stderr, exitCode } = runNestRaw('build', appPath);
    const output = stdout + stderr;

    expect(exitCode).toBe(0);
    expect(output).toMatch(/rspack/i);
    expect(output).toContain('compiled successfully');

    const distMain = path.join(appPath, 'dist', 'main.js');
    const bundleContent = readFileContent(distMain);

    // The output must not contain require() calls — only import statements
    const codeLines = bundleContent
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .filter((line) => !line.trimStart().startsWith('*'))
      .join('\n');

    expect(codeLines).not.toMatch(/\brequire\s*\(/);
  });

  it('should start an ESM project with rspack and respond to HTTP', async () => {
    const port = 4020;
    const proc = spawnNest('start', appPath, { PORT: String(port) });

    try {
      await waitFor(
        () => proc.output().includes('Nest application successfully started'),
        60_000,
      );

      expect(proc.output()).toMatch(/rspack/i);
      expect(proc.output()).toContain('compiled successfully');

      const response = await httpGet(`http://127.0.0.1:${port}`);
      expect(response.status).toBe(200);
      expect(response.body).toContain('Hello World!');
    } finally {
      proc.kill();
    }
  });

  it('should start an ESM project with rspack in --watch mode', async () => {
    const port = 4021;
    freePort(port);

    const proc = spawnNest('start --watch', appPath, {
      PORT: String(port),
    });

    try {
      await waitFor(
        () => proc.output().includes('Nest application successfully started'),
        60_000,
      );

      expect(proc.output()).toMatch(/rspack/i);

      const response = await httpGet(`http://127.0.0.1:${port}`);
      expect(response.status).toBe(200);
      expect(response.body).toContain('Hello World!');
    } finally {
      proc.kill();
    }
  });
});

describe('Start Command - ESM project with webpack should error (e2e)', () => {
  let tmpDir: string;
  let appPath: string;

  beforeAll(() => {
    tmpDir = createTempDir('nest-e2e-start-esm-wp-err-');
    appPath = scaffoldEsmAppWithDeps(tmpDir, 'esm-wp-err');
    enableWebpack(appPath);
    removeLocalCli(appPath);
  });

  afterAll(() => {
    removeTempDir(tmpDir);
  });

  it('should reject ESM projects when using the webpack compiler', () => {
    const { stderr, exitCode } = runNestRaw('build', appPath);

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('webpack compiler does not support ESM projects');
    expect(stderr).toContain('rspack');
  });
});

describe('Start Command - CLI path containing "-no-" (e2e)', () => {
  let tmpDir: string;
  let appPath: string;
  let cliSymlink: string;

  beforeAll(() => {
    tmpDir = createTempDir('nest-e2e-start-no-');
    appPath = scaffoldAppWithDeps(tmpDir, 'start-no-app');
    convertToCjs(appPath);
    // The local binary would shadow the CLI under test, so the symlinked path
    // below would never be the one parsing the arguments.
    removeLocalCli(appPath);
    runNest('build', appPath);

    const randomChars = crypto.randomBytes(8).toString('hex');
    cliSymlink = path.join(tmpDir, `nest-no-test-cli${randomChars}`);
    createCliSymlink(cliSymlink);
  });

  afterAll(() => {
    removeLink(cliSymlink);
    removeTempDir(tmpDir);
  });

  it('should start when the cli path contains "-no-"', async () => {
    const port = 4070;
    const proc = spawnNest(
      'start',
      appPath,
      { PORT: String(port) },
      cliSymlink,
    );

    try {
      await waitFor(
        () => proc.output().includes('Nest application successfully started'),
        60_000,
      );

      const response = await httpGet(`http://127.0.0.1:${port}`);
      expect(response.status).toBe(200);
    } finally {
      proc.kill();
    }
  });
});
