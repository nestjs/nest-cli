import { spawn } from 'child_process';
import { watch } from 'chokidar';
import { EventEmitter } from 'events';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('chokidar', () => ({ watch: vi.fn() }));

vi.mock('child_process', () => ({
  spawn: vi.fn(),
  execSync: vi.fn(),
  spawnSync: vi.fn(() => ({ stdout: '', error: null })),
}));

vi.mock('fs', () => ({
  existsSync: vi.fn(() => true),
  readFileSync: vi.fn(),
}));

vi.mock('../../lib/compiler/assets-manager.js', () => ({
  AssetsManager: vi.fn(
    class {
      closeWatchers = vi.fn();
    },
  ),
}));

vi.mock('../../lib/utils/tree-kill.js', () => ({
  treeKillSync: vi.fn(),
}));

import { StartAction } from '../../actions/start.action.js';
import { treeKillSync } from '../../lib/utils/tree-kill.js';

describe('StartAction', () => {
  let startAction: StartAction;
  let processOnSpy: ReturnType<typeof vi.spyOn>;
  let originalArgv: string[];
  const registeredHandlers: Record<
    string,
    Array<(signal?: NodeJS.Signals) => void>
  > = {};

  const createMockChild = () => {
    const mockChild = new EventEmitter();
    (mockChild as any).pid = 12345;
    (mockChild as any).stdin = null;
    (mockChild as any).kill = vi.fn();
    return mockChild as any;
  };

  beforeEach(() => {
    startAction = new StartAction();
    (startAction as any).tsConfigProvider = {
      getByConfigFilename: vi.fn(() => ({ options: { outDir: 'dist' } })),
    };
    (startAction as any).loader = {
      load: vi.fn(() => ({})),
    };

    for (const key of Object.keys(registeredHandlers)) {
      delete registeredHandlers[key];
    }

    processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation((event: string | symbol, handler: any) => {
        const key = String(event);
        registeredHandlers[key] = registeredHandlers[key] || [];
        registeredHandlers[key].push(handler);
        return process;
      });

    originalArgv = process.argv;
    process.argv = ['node', 'nest', 'start'];
    vi.mocked(spawn).mockClear();
  });

  afterEach(() => {
    processOnSpy?.mockRestore();
    process.argv = originalArgv;
    vi.restoreAllMocks();
  });

  describe('spawnChildProcess - extra arguments', () => {
    const run = (shell: boolean, args = ['--port', '{"a": 1}']) => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);
      process.argv = ['node', 'nest', 'start', '--', ...args];
      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell },
      );
      onSuccess();
      return vi.mocked(spawn).mock.calls[0];
    };

    const onPlatform = <T>(platform: NodeJS.Platform, fn: () => T): T => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', {
        value: platform,
        configurable: true,
      });
      try {
        return fn();
      } finally {
        Object.defineProperty(process, 'platform', original);
      }
    };

    it('should pass extra arguments verbatim when shell is disabled', () => {
      const args = run(false)[1] as string[];
      expect(args.slice(-2)).toEqual(['--port', '{"a": 1}']);
    });

    it('should quote extra arguments when shell is enabled', () => {
      const command = onPlatform('linux', () => run(true))[0] as string;
      expect(command).toContain('"--port" "{\\"a\\": 1}"');
    });

    it('should quote extra arguments for cmd.exe when shell is enabled on Windows', () => {
      const command = onPlatform('win32', () =>
        run(true, [
          'C:\\data\\orders.csv',
          'say "hi" & %USERNAME%',
          'C:\\trailing\\',
        ]),
      )[0] as string;
      expect(command).toContain(
        String.raw`^"C:\data\orders.csv^" ^"say \^"hi\^" ^& ^%USERNAME^%^" ^"C:\trailing\\^"`,
      );
    });

    it('should prefer the sourceRoot entry to the one under the TypeScript root', () => {
      vi.mocked(spawn).mockReturnValue(createMockChild());
      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false, tsRootDir: resolve('src') },
      );
      onSuccess();
      const args = vi.mocked(spawn).mock.calls[0][1] as string[];
      expect(args).toContain(join('dist', 'src', 'main'));
    });

    it('should not quote an output path with a space when shell is disabled', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);
      process.argv = ['node', 'nest', 'start'];
      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'my dist',
        'node',
        { shell: false },
      );
      onSuccess();
      const args = vi.mocked(spawn).mock.calls[0][1] as string[];
      const outputFilePath = args.find((arg) => arg.includes('my dist'));
      expect(outputFilePath).toBeDefined();
      expect(outputFilePath).not.toContain('"');
    });
  });

  describe('spawnChildProcess - env file arguments', () => {
    it('should pass multiple --env-file flags as separate spawn arguments', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false, envFile: ['.env', '.env.local'] },
      );

      onSuccess();

      const processArgs = vi.mocked(spawn).mock.calls[0][1] as string[];

      expect(processArgs).toContain('--env-file=.env');
      expect(processArgs).toContain('--env-file=.env.local');
      expect(
        processArgs.find(
          (arg) => arg === '--env-file=.env --env-file=.env.local',
        ),
      ).toBeUndefined();
    });

    it('should pass a single --env-file flag as a separate spawn argument', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false, envFile: ['.env'] },
      );

      onSuccess();

      const processArgs = vi.mocked(spawn).mock.calls[0][1] as string[];
      expect(processArgs).toContain('--env-file=.env');
    });

    it('should place --env-file flags after --enable-source-maps', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false, envFile: ['.env'] },
      );

      onSuccess();

      const processArgs = vi.mocked(spawn).mock.calls[0][1] as string[];

      expect(processArgs.indexOf('--enable-source-maps')).toBeLessThan(
        processArgs.indexOf('--env-file=.env'),
      );
    });

    it('should quote an --env-file path with a space when shell is enabled', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: true, envFile: ['config files/.env'] },
      );
      onSuccess();

      const command = vi.mocked(spawn).mock.calls[0][0] as string;
      expect(command).toContain('--env-file="config files/.env"');
    });

    it('should not quote an --env-file path with a space when shell is disabled', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false, envFile: ['config files/.env'] },
      );
      onSuccess();

      const processArgs = vi.mocked(spawn).mock.calls[0][1] as string[];
      expect(processArgs).toContain('--env-file=config files/.env');
    });

    it('should skip an env file that does not exist, and say so once', async () => {
      const { existsSync } = await import('fs');
      vi.mocked(existsSync).mockImplementation(
        (path) => path !== '.env' && path !== '.env.missing',
      );
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false, envFile: ['.env.missing', '.env.local'] },
      );

      // A fresh clone has no .env: start anyway rather than let Node exit.
      onSuccess();
      onSuccess();

      const processArgs = vi.mocked(spawn).mock.calls[0][1] as string[];
      expect(processArgs).toContain('--env-file=.env.local');
      expect(processArgs).not.toContain('--env-file=.env.missing');
      // Watch mode restarts on every change; the notice is not repeated.
      expect(
        info.mock.calls.filter(([line]) =>
          String(line).includes('.env.missing not found'),
        ),
      ).toHaveLength(1);

      vi.mocked(existsSync).mockImplementation(() => true);
      info.mockRestore();
    });

    it('should not include --env-file flags when envFile is empty', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false, envFile: [] },
      );

      onSuccess();

      const processArgs = vi.mocked(spawn).mock.calls[0][1] as string[];
      expect(
        processArgs.filter((arg) => arg.startsWith('--env-file')),
      ).toHaveLength(0);
    });
  });

  describe('createOnSuccessHook - signal handling', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(
      process,
      'platform',
    )!;
    const setPlatform = (platform: NodeJS.Platform) =>
      Object.defineProperty(process, 'platform', {
        value: platform,
        configurable: true,
      });

    beforeEach(() => {
      setPlatform('linux');
      vi.mocked(treeKillSync).mockClear();
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', originalPlatform);
    });

    it('should register SIGINT and SIGTERM handlers', () => {
      (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false },
      );

      expect(registeredHandlers['SIGINT']).toBeDefined();
      expect(registeredHandlers['SIGINT'].length).toBeGreaterThanOrEqual(1);
      expect(registeredHandlers['SIGTERM']).toBeDefined();
      expect(registeredHandlers['SIGTERM'].length).toBeGreaterThanOrEqual(1);
    });

    it('should forward SIGINT to the child process tree', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false },
      );

      onSuccess();

      const sigintHandler =
        registeredHandlers['SIGINT'][registeredHandlers['SIGINT'].length - 1];
      sigintHandler('SIGINT');

      expect(treeKillSync).toHaveBeenCalledWith(12345, 'SIGINT');
      expect(mockChild.kill).not.toHaveBeenCalled();
    });

    it('should forward SIGTERM to the child process tree', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: true },
      );

      onSuccess();

      const sigtermHandler =
        registeredHandlers['SIGTERM'][registeredHandlers['SIGTERM'].length - 1];
      sigtermHandler('SIGTERM');

      expect(treeKillSync).toHaveBeenCalledWith(12345, 'SIGTERM');
      expect(mockChild.kill).not.toHaveBeenCalled();
    });

    it('should forward a signal to the child process only on Windows', () => {
      setPlatform('win32');
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: true },
      );

      onSuccess();

      const sigtermHandler =
        registeredHandlers['SIGTERM'][registeredHandlers['SIGTERM'].length - 1];
      sigtermHandler('SIGTERM');

      expect(mockChild.kill).toHaveBeenCalledWith('SIGTERM');
      expect(treeKillSync).not.toHaveBeenCalled();
    });

    it('should call process.exit when no child process is running on signal', () => {
      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => undefined) as any);

      (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false },
      );

      const sigintHandler =
        registeredHandlers['SIGINT'][registeredHandlers['SIGINT'].length - 1];
      sigintHandler('SIGINT');

      expect(exitSpy).toHaveBeenCalled();
    });
  });

  describe('createOnSuccessHook - parent exit on child exit during shutdown', () => {
    it('should call process.exit when child exits after SIGINT', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => undefined) as any);

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false },
      );

      onSuccess();

      const sigintHandler =
        registeredHandlers['SIGINT'][registeredHandlers['SIGINT'].length - 1];
      sigintHandler('SIGINT');
      mockChild.emit('exit', 0);

      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('should not call process.exit when child exits naturally', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => undefined) as any);

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false },
      );

      onSuccess();
      mockChild.emit('exit', 0);

      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('should call process.exit on child exit during watch-mode restart after SIGINT', () => {
      const firstChild = createMockChild();
      const secondChild = createMockChild();
      vi.mocked(spawn)
        .mockReturnValueOnce(firstChild)
        .mockReturnValueOnce(secondChild);

      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => undefined) as any);

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false },
      );

      onSuccess();
      onSuccess();
      firstChild.emit('exit', 0);

      const sigintHandler =
        registeredHandlers['SIGINT'][registeredHandlers['SIGINT'].length - 1];
      sigintHandler('SIGINT');
      secondChild.emit('exit', 0);

      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('should ignore late rebuilds after SIGINT without stripping exit listeners or respawning', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);
      vi.mocked(treeKillSync).mockClear();

      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => undefined) as any);

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false },
      );

      onSuccess();
      const sigintHandler =
        registeredHandlers['SIGINT'][registeredHandlers['SIGINT'].length - 1];
      sigintHandler('SIGINT');
      vi.mocked(treeKillSync).mockClear();

      // A rebuild completing while the child is shutting down must be ignored.
      onSuccess();

      expect(spawn).toHaveBeenCalledTimes(1);
      expect(treeKillSync).not.toHaveBeenCalled();

      mockChild.emit('exit', 0);
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('should not spawn a new child if SIGINT arrives while waiting for the previous child to exit', () => {
      const firstChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(firstChild);

      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => undefined) as any);

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false },
      );

      onSuccess();
      onSuccess();

      const sigintHandler =
        registeredHandlers['SIGINT'][registeredHandlers['SIGINT'].length - 1];
      sigintHandler('SIGINT');

      firstChild.emit('exit', 0);

      expect(spawn).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('should skip treeKillSync when child process pid is undefined', () => {
      const mockChild = createMockChild();
      mockChild.pid = undefined;
      vi.mocked(spawn).mockReturnValue(mockChild);
      vi.mocked(treeKillSync).mockClear();

      const onSuccess = (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false },
      );

      onSuccess();
      onSuccess();

      const exitHandler =
        registeredHandlers['exit'][registeredHandlers['exit'].length - 1];
      exitHandler();

      expect(treeKillSync).not.toHaveBeenCalled();
    });
  });

  describe('createOnSuccessHook - app exit report in watch mode', () => {
    let consoleLogSpy: ReturnType<typeof vi.spyOn>;
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
    const waitingMessage = 'Waiting for file changes before restarting...';

    const createHook = (watch: boolean) =>
      (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false, watch },
      );

    const reported = () =>
      [...consoleLogSpy.mock.calls, ...consoleErrorSpy.mock.calls]
        .map((args) => String(args[0]))
        .filter((line) => line.includes(waitingMessage));

    beforeEach(() => {
      consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
    });

    afterEach(() => {
      process.exitCode = undefined;
    });

    it('should report a crash with its exit code and keep waiting', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = createHook(true);
      onSuccess();
      mockChild.emit('exit', 1, null);

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `The application exited with code 1. ${waitingMessage}`,
        ),
      );
      expect(process.exit).not.toHaveBeenCalled();
    });

    it('should report the signal when the app is killed by one', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = createHook(true);
      onSuccess();
      mockChild.emit('exit', null, 'SIGKILL');

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `The application was terminated by SIGKILL. ${waitingMessage}`,
        ),
      );
    });

    it('should exit with 128 plus the signal number when the app is killed by one', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = createHook(false);
      onSuccess();
      mockChild.emit('exit', null, 'SIGKILL');

      expect(process.exitCode).toBe(137);
    });

    it('should exit with the exit code of the app', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = createHook(false);
      onSuccess();
      mockChild.emit('exit', 3, null);

      expect(process.exitCode).toBe(3);
    });

    it('should report a clean exit as information rather than an error', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = createHook(true);
      onSuccess();
      mockChild.emit('exit', 0, null);

      expect(consoleLogSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `The application exited with code 0. ${waitingMessage}`,
        ),
      );
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it('should report an exit of an app the watcher has restarted', () => {
      const firstChild = createMockChild();
      const secondChild = createMockChild();
      vi.mocked(spawn)
        .mockReturnValueOnce(firstChild)
        .mockReturnValueOnce(secondChild);

      const onSuccess = createHook(true);
      onSuccess();
      onSuccess();
      firstChild.emit('exit', null, 'SIGTERM');

      // The watcher killed the first app to restart it: nothing to report.
      expect(reported()).toHaveLength(0);

      secondChild.emit('exit', 1, null);

      expect(reported()).toEqual([
        expect.stringContaining('The application exited with code 1.'),
      ]);
    });

    it('should not report when the app exits because of Ctrl+C', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = createHook(true);
      onSuccess();
      const sigintHandler =
        registeredHandlers['SIGINT'][registeredHandlers['SIGINT'].length - 1];
      sigintHandler('SIGINT');
      mockChild.emit('exit', 0, null);

      expect(reported()).toHaveLength(0);
      expect(process.exit).toHaveBeenCalledWith(0);
    });

    it('should not report when a restarted app exits because of Ctrl+C', () => {
      const firstChild = createMockChild();
      const secondChild = createMockChild();
      vi.mocked(spawn)
        .mockReturnValueOnce(firstChild)
        .mockReturnValueOnce(secondChild);

      const onSuccess = createHook(true);
      onSuccess();
      onSuccess();
      firstChild.emit('exit', null, 'SIGTERM');
      const sigintHandler =
        registeredHandlers['SIGINT'][registeredHandlers['SIGINT'].length - 1];
      sigintHandler('SIGINT');
      secondChild.emit('exit', 0, null);

      expect(reported()).toHaveLength(0);
      expect(process.exit).toHaveBeenCalledWith(0);
    });

    it('should take watch mode from the start command context', async () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);
      vi.spyOn(startAction, 'runBuild').mockImplementation(
        async (...args: any[]) => args[5](),
      );

      await startAction.handle({ watch: true } as any);
      mockChild.emit('exit', 1, null);

      expect(reported()).toHaveLength(1);
    });

    it('should not report outside watch mode, where the CLI exits too', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const onSuccess = createHook(false);
      onSuccess();
      mockChild.emit('exit', 1, null);

      expect(reported()).toHaveLength(0);
    });
  });

  describe('createOnSuccessHook - restart delay', () => {
    const createHook = (restartDelay: number) =>
      (startAction as any).createOnSuccessHook(
        'main',
        'src',
        false,
        'dist',
        'node',
        { shell: false, watch: true, restartDelay },
      );

    beforeEach(() => {
      vi.useFakeTimers();
      vi.mocked(treeKillSync).mockClear();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
    });

    afterEach(() => {
      vi.useRealTimers();
      process.exitCode = undefined;
    });

    it('should start the app straight away on the first build', () => {
      vi.mocked(spawn).mockReturnValue(createMockChild());

      createHook(1000)();

      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it('should restart once for a burst of rebuilds, after the last one', () => {
      const firstChild = createMockChild();
      const secondChild = createMockChild();
      vi.mocked(spawn)
        .mockReturnValueOnce(firstChild)
        .mockReturnValueOnce(secondChild);
      const onSuccess = createHook(1000);
      onSuccess();

      onSuccess();
      vi.advanceTimersByTime(600);
      onSuccess();
      vi.advanceTimersByTime(600);
      onSuccess('asset');
      vi.advanceTimersByTime(999);
      expect(treeKillSync).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(treeKillSync).toHaveBeenCalledTimes(1);
      firstChild.emit('exit', null, 'SIGTERM');
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    it('should start an app that has exited without waiting', () => {
      const firstChild = createMockChild();
      vi.mocked(spawn)
        .mockReturnValueOnce(firstChild)
        .mockReturnValueOnce(createMockChild());
      const onSuccess = createHook(1000);
      onSuccess();
      firstChild.emit('exit', 1, null);

      onSuccess();

      expect(spawn).toHaveBeenCalledTimes(2);
    });

    it('should restart after every rebuild when the delay is 0', () => {
      vi.mocked(spawn).mockReturnValueOnce(createMockChild());
      const onSuccess = createHook(0);
      onSuccess();

      onSuccess();

      expect(treeKillSync).toHaveBeenCalledTimes(1);
    });

    it('should say a restart is pending', () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.mocked(spawn).mockReturnValue(createMockChild());
      const onSuccess = createHook(1000);
      onSuccess();
      expect(logSpy).not.toHaveBeenCalled();

      onSuccess();

      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining('Restarting the application in 1000 ms'),
      );
    });

    it('should drop a pending restart when a rebuild starts or fails', () => {
      const firstChild = createMockChild();
      vi.mocked(spawn)
        .mockReturnValueOnce(firstChild)
        .mockReturnValueOnce(createMockChild());
      const onSuccess = createHook(1000);
      onSuccess();

      onSuccess();
      vi.advanceTimersByTime(500);
      onSuccess.restartHooks.onBuildInvalidated();
      vi.advanceTimersByTime(5000);
      expect(treeKillSync).not.toHaveBeenCalled();

      // The next clean build schedules the restart again
      onSuccess();
      vi.advanceTimersByTime(1000);
      expect(treeKillSync).toHaveBeenCalledTimes(1);
      firstChild.emit('exit', null, 'SIGTERM');
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    it('should not delay a manual restart (rs)', () => {
      const firstChild = createMockChild();
      vi.mocked(spawn)
        .mockReturnValueOnce(firstChild)
        .mockReturnValueOnce(createMockChild());
      const onSuccess = createHook(1000);
      onSuccess();

      onSuccess.restartHooks.onManualRestart();
      // The recompilation that follows `rs` starts with a watch status
      onSuccess.restartHooks.onBuildInvalidated();
      onSuccess();
      expect(treeKillSync).toHaveBeenCalledTimes(1);
      firstChild.emit('exit', null, 'SIGTERM');
      expect(spawn).toHaveBeenCalledTimes(2);

      // Later rebuilds are delayed again
      onSuccess();
      expect(treeKillSync).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1000);
      expect(treeKillSync).toHaveBeenCalledTimes(2);
    });

    it('should drop a pending restart on Ctrl+C', () => {
      const mockChild = createMockChild();
      vi.mocked(spawn).mockReturnValue(mockChild);
      const onSuccess = createHook(1000);
      onSuccess();
      onSuccess();

      const sigintHandler =
        registeredHandlers['SIGINT'][registeredHandlers['SIGINT'].length - 1];
      sigintHandler('SIGINT');
      vi.mocked(treeKillSync).mockClear();
      vi.runAllTimers();

      expect(treeKillSync).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(vi.mocked(spawn).mock.results[0].value).toBe(mockChild);
    });
  });

  describe('handle - restart delay option', () => {
    it('should hand the restart hooks to the build', async () => {
      (startAction as any).loader = { load: vi.fn(() => ({})) };
      const runBuild = vi
        .spyOn(startAction, 'runBuild')
        .mockResolvedValue(undefined);

      await startAction.handle({ watch: true } as any);

      expect(runBuild.mock.calls[0][7]).toEqual({
        onBuildInvalidated: expect.any(Function),
        onManualRestart: expect.any(Function),
      });
    });

    const delayOf = async (context: object, configuration: object = {}) => {
      (startAction as any).loader = { load: vi.fn(() => configuration) };
      const hook = vi
        .spyOn(startAction as any, 'createOnSuccessHook')
        .mockReturnValue(vi.fn());
      vi.spyOn(startAction, 'runBuild').mockResolvedValue(undefined);
      await startAction.handle({ watch: true, ...context } as any);
      return (hook.mock.calls[0][5] as { restartDelay: number }).restartDelay;
    };

    it('should default to 0', async () => {
      expect(await delayOf({})).toBe(0);
    });

    it('should read compilerOptions.restartDelay', async () => {
      expect(
        await delayOf({}, { compilerOptions: { restartDelay: 2000 } }),
      ).toBe(2000);
    });

    it('should read a per-project compilerOptions.restartDelay', async () => {
      expect(
        await delayOf(
          { app: 'api' },
          {
            compilerOptions: { restartDelay: 2000 },
            projects: { api: { compilerOptions: { restartDelay: 500 } } },
          },
        ),
      ).toBe(500);
    });

    it('should let --restart-delay override the configuration', async () => {
      expect(
        await delayOf(
          { restartDelay: 0 },
          { compilerOptions: { restartDelay: 2000 } },
        ),
      ).toBe(0);
    });

    it.each([NaN, -1, '500', 2_147_483_648])(
      'should exit with an error for a restart delay of %o',
      async (restartDelay) => {
        const exitSpy = vi
          .spyOn(process, 'exit')
          .mockImplementation((() => undefined) as never);
        const consoleErrorSpy = vi
          .spyOn(console, 'error')
          .mockImplementation(() => {});
        vi.spyOn(startAction, 'runBuild').mockResolvedValue(undefined);
        (startAction as any).loader = {
          load: vi.fn(() => ({ compilerOptions: { restartDelay } })),
        };

        await startAction.handle({ watch: true } as any);

        expect(consoleErrorSpy).toHaveBeenCalledWith(
          expect.stringContaining('Invalid "restartDelay" option'),
        );
        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(startAction.runBuild).not.toHaveBeenCalled();
      },
    );
  });

  describe('handle - watching env files', () => {
    const envFile = ['.env', '.env.local'];
    let watcher: EventEmitter;

    beforeEach(() => {
      vi.useFakeTimers();
      watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
      vi.mocked(watch)
        .mockReset()
        .mockReturnValue(watcher as ReturnType<typeof watch>);
    });

    afterEach(() => {
      vi.useRealTimers();
      process.exitCode = undefined;
    });

    it('should restart once for a burst of env edits and wait for the old child to exit', async () => {
      const child = createMockChild();
      vi.mocked(spawn).mockReturnValue(child);
      const build = vi
        .spyOn(startAction, 'runBuild')
        .mockResolvedValue(undefined);
      await startAction.handle({ watch: true, envFile } as any);
      expect(watch).not.toHaveBeenCalled();

      build.mock.calls[0][5]!();
      for (const path of envFile) {
        expect(watch).toHaveBeenCalledWith(
          path,
          expect.objectContaining({ ignoreInitial: true }),
        );
      }
      vi.mocked(treeKillSync).mockClear();
      watcher.emit('all', 'change', '.env');
      watcher.emit('all', 'change', '.env.local');
      vi.runAllTimers();
      expect(treeKillSync).toHaveBeenCalledTimes(1);
      expect(spawn).toHaveBeenCalledTimes(1);
      child.emit('exit', 0);
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(watch).toHaveBeenCalledTimes(envFile.length);
    });

    it('should restart an exited app when its env file is restored', async () => {
      const child = createMockChild();
      vi.mocked(spawn).mockReturnValue(child);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const build = vi
        .spyOn(startAction, 'runBuild')
        .mockResolvedValue(undefined);
      await startAction.handle({ watch: true, envFile } as any);
      build.mock.calls[0][5]!();
      child.emit('exit', 1);
      watcher.emit('all', 'add', '.env.local');
      vi.runAllTimers();
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    it('should keep watching a restored env file in a different directory', async () => {
      vi.useRealTimers();
      const chokidar =
        await vi.importActual<typeof import('chokidar')>('chokidar');
      const watchers: ReturnType<typeof watch>[] = [];
      const ready: Promise<void>[] = [];
      vi.mocked(watch).mockImplementation((paths, options) => {
        const watcher = chokidar.watch(paths, options);
        watchers.push(watcher);
        ready.push(new Promise((resolve) => watcher.once('ready', resolve)));
        return watcher;
      });
      const dir = await mkdtemp(join(tmpdir(), 'nest-env-'));
      const base = join(dir, '.env');
      const override = join(dir, 'config', 'app.env');
      try {
        await mkdir(join(dir, 'config'));
        await Promise.all([
          writeFile(base, ''),
          writeFile(override, 'FIRST=1'),
        ]);
        const child = createMockChild();
        vi.mocked(spawn).mockReturnValue(child);
        vi.mocked(treeKillSync).mockImplementation(() => child.emit('exit', 0));
        const build = vi
          .spyOn(startAction, 'runBuild')
          .mockResolvedValue(undefined);
        await startAction.handle({
          watch: true,
          envFile: [base, override],
        } as any);
        build.mock.calls[0][5]!();
        await Promise.all(ready);
        await rm(override);
        await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2), {
          timeout: 3000,
        });
        await writeFile(override, 'SECOND=2');
        await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(3), {
          timeout: 3000,
        });
      } finally {
        await Promise.all(watchers.map((watcher) => watcher.close()));
        vi.mocked(treeKillSync).mockReset();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it.each([
      { watch: false, envFile },
      { watch: true, envFile: [] },
    ])('should skip the env watcher for %o', async (context) => {
      vi.mocked(spawn).mockReturnValue(createMockChild());
      const build = vi
        .spyOn(startAction, 'runBuild')
        .mockResolvedValue(undefined);
      await startAction.handle(context as any);
      build.mock.calls[0][5]!();
      expect(watch).not.toHaveBeenCalled();
    });
  });

  describe('handle - build failure exit code', () => {
    it('should exit with code 1 when the build fails', async () => {
      // The SWC type checker rejects rather than exiting the process itself,
      // so swallowing the error here would report success to CI while the
      // application never started.
      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => undefined) as never);
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      (startAction as any).loader = {
        load: vi.fn().mockRejectedValue(new Error('Found 2 type error(s)')),
      };

      await startAction.handle({} as any);

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Found 2 type error(s)'),
      );
      expect(exitSpy).toHaveBeenCalledWith(1);

      exitSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    });
  });
});
