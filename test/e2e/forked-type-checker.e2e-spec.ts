import { ChildProcess, fork } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { FOUND_NO_ISSUES_METADATA_GENERATION_SKIPPED } from '../../lib/compiler/swc/constants.js';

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
});
