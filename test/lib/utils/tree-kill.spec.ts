import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execSyncMock = vi.fn();
const spawnSyncMock = vi.fn();
const readdirSyncMock = vi.fn();
const readFileSyncMock = vi.fn();

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execSync: (...args: unknown[]) => execSyncMock(...args),
    spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
  };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readdirSync: (...args: unknown[]) => readdirSyncMock(...args),
    readFileSync: (...args: unknown[]) => readFileSyncMock(...args),
  };
});

import { treeKillSync } from '../../../lib/utils/tree-kill.js';

describe('treeKillSync', () => {
  let originalPlatform: PropertyDescriptor | undefined;
  let processKillSpy: ReturnType<typeof vi.spyOn>;

  function setPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', {
      value: platform,
      configurable: true,
      writable: true,
    });
  }

  beforeEach(() => {
    originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    execSyncMock.mockReset();
    spawnSyncMock.mockReset();
    readdirSyncMock.mockReset().mockReturnValue([]);
    readFileSyncMock.mockReset();
    processKillSpy = vi
      .spyOn(process, 'kill')
      .mockImplementation(() => true as unknown as true);
  });

  afterEach(() => {
    if (originalPlatform) {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
    processKillSpy.mockRestore();
  });

  describe('on win32', () => {
    beforeEach(() => {
      setPlatform('win32');
    });

    it('should call execSync with taskkill and not invoke spawnSync or process.kill', () => {
      treeKillSync(1234);

      expect(execSyncMock).toHaveBeenCalledTimes(1);
      expect(execSyncMock).toHaveBeenCalledWith('taskkill /pid 1234 /T /F', {
        stdio: 'pipe',
      });
      expect(spawnSyncMock).not.toHaveBeenCalled();
      expect(processKillSpy).not.toHaveBeenCalled();
    });

    it.each([128, 255])(
      'should swallow a taskkill error with status %i when the process has exited',
      (status) => {
        execSyncMock.mockImplementation(() => {
          throw Object.assign(new Error('Command failed: taskkill'), {
            status,
          });
        });
        processKillSpy.mockImplementation(() => {
          throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
        });

        expect(() => treeKillSync(1234)).not.toThrow();
        expect(execSyncMock).toHaveBeenCalledTimes(1);
        expect(processKillSpy).toHaveBeenCalledExactlyOnceWith(1234, 0);
      },
    );

    it.each([1, 5, 255])(
      'should rethrow a taskkill error with status %i when the process is running',
      (status) => {
        execSyncMock.mockImplementation(() => {
          throw Object.assign(new Error('taskkill failed'), { status });
        });

        expect(() => treeKillSync(1234)).toThrow('taskkill failed');
      },
    );

    it.each([null, 'taskkill failed'])(
      'should rethrow the original value when %o is thrown',
      (value) => {
        execSyncMock.mockImplementation(() => {
          throw value;
        });

        let thrown: unknown = undefined;
        try {
          treeKillSync(1234);
        } catch (err) {
          thrown = err;
        }

        expect(thrown).toBe(value);
      },
    );

    it('should rethrow a taskkill error without a status', () => {
      execSyncMock.mockImplementation(() => {
        throw new Error('spawn failed');
      });

      expect(() => treeKillSync(1234)).toThrow('spawn failed');
    });

    it('should ignore the signal argument on win32', () => {
      treeKillSync(42, 'SIGTERM');

      expect(execSyncMock).toHaveBeenCalledWith('taskkill /pid 42 /T /F', {
        stdio: 'pipe',
      });
      expect(processKillSpy).not.toHaveBeenCalled();
    });
  });

  describe('on posix', () => {
    beforeEach(() => {
      setPlatform('linux');
    });

    it('should call spawnSync with ps -A -o pid,ppid', () => {
      spawnSyncMock.mockReturnValue({ stdout: '' });

      treeKillSync(100);

      expect(spawnSyncMock).toHaveBeenCalledTimes(1);
      expect(spawnSyncMock).toHaveBeenCalledWith(
        'ps',
        ['-A', '-o', 'pid,ppid'],
        { encoding: 'utf-8', stdio: 'pipe' },
      );
      expect(execSyncMock).not.toHaveBeenCalled();
    });

    it('should kill all child pids and the original pid in order', () => {
      spawnSyncMock.mockReturnValue({
        stdout: [
          '   PID  PPID',
          '   100     1',
          '   200   100',
          '   300   200',
          '   400   100',
          '   500     1',
        ].join('\n'),
      });

      treeKillSync(100, 'SIGTERM');

      // Children of 100 (recursively): 200, 300, 400 - then 100 itself.
      const callPids = processKillSpy.mock.calls.map((c) => c[0]);
      expect(callPids).toEqual([200, 300, 400, 100]);
      processKillSpy.mock.calls.forEach((call) => {
        expect(call[1]).toBe('SIGTERM');
      });
    });

    it('should kill only the original pid when spawnSync returns an error', () => {
      spawnSyncMock.mockReturnValue({ error: new Error('ps not found') });

      treeKillSync(777);

      expect(processKillSpy).toHaveBeenCalledTimes(1);
      expect(processKillSpy).toHaveBeenCalledWith(777, undefined);
    });

    it('should kill only the original pid when spawnSync returns empty stdout', () => {
      spawnSyncMock.mockReturnValue({ stdout: '' });

      treeKillSync(888, 9);

      expect(processKillSpy).toHaveBeenCalledTimes(1);
      expect(processKillSpy).toHaveBeenCalledWith(888, 9);
    });

    it('should skip header row and parse subsequent rows correctly', () => {
      spawnSyncMock.mockReturnValue({
        stdout: ' PID PPID\n 123   1\n 456 123\n',
      });

      treeKillSync(123);

      const callPids = processKillSpy.mock.calls.map((c) => c[0]);
      expect(callPids).toEqual([456, 123]);
    });

    it('should swallow ESRCH errors thrown by process.kill', () => {
      spawnSyncMock.mockReturnValue({ stdout: '' });
      const esrch = Object.assign(new Error('No such process'), {
        code: 'ESRCH',
      });
      processKillSpy.mockImplementation(() => {
        throw esrch;
      });

      expect(() => treeKillSync(999)).not.toThrow();
      expect(processKillSpy).toHaveBeenCalledWith(999, undefined);
    });

    it('should propagate non-ESRCH errors thrown by process.kill', () => {
      spawnSyncMock.mockReturnValue({ stdout: '' });
      const eperm = Object.assign(new Error('not permitted'), {
        code: 'EPERM',
      });
      processKillSpy.mockImplementation(() => {
        throw eperm;
      });

      expect(() => treeKillSync(1001)).toThrow('not permitted');
    });

    it('should fall back to /proc on linux when ps fails with ENOENT', () => {
      spawnSyncMock.mockReturnValue({
        error: Object.assign(new Error('spawnSync ps ENOENT'), {
          code: 'ENOENT',
        }),
      });
      const stats: Record<string, string> = {
        '/proc/1/stat': '1 (systemd) S 0 1 1 0 -1 4194560',
        '/proc/100/stat': '100 (sh) S 1 100 100 0 -1 4194560',
        '/proc/200/stat': '200 (node (worker)) S 100 100 100 0 -1 4194560',
        '/proc/300/stat': '300 (sh) S 200 100 100 0 -1 4194560',
        '/proc/400/stat': '400 (node app) S 100 100 100 0 -1 4194560',
        '/proc/500/stat': '500 (other) S 1 500 500 0 -1 4194560',
      };
      readdirSyncMock.mockReturnValue([
        '1',
        '100',
        '200',
        '300',
        '400',
        '500',
        'self',
        'cpuinfo',
      ]);
      readFileSyncMock.mockImplementation((filePath: string) => {
        if (filePath in stats) {
          return stats[filePath];
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });

      treeKillSync(100, 'SIGTERM');

      expect(readdirSyncMock).toHaveBeenCalledWith('/proc');
      const callPids = processKillSpy.mock.calls.map((c) => c[0]);
      expect(callPids).toEqual([200, 300, 400, 100]);
      processKillSpy.mock.calls.forEach((call) => {
        expect(call[1]).toBe('SIGTERM');
      });
    });

    it('should fall back to /proc on linux when ps exits non-zero', () => {
      spawnSyncMock.mockReturnValue({ status: 1, stdout: ' PID PPID\n' });
      const stats: Record<string, string> = {
        '/proc/100/stat': '100 (sh) S 1 100 100 0 -1 0',
        '/proc/200/stat': '200 (node) S 100 100 100 0 -1 0',
      };
      readdirSyncMock.mockReturnValue(['100', '200']);
      readFileSyncMock.mockImplementation(
        (filePath: string) => stats[filePath],
      );

      treeKillSync(100, 'SIGTERM');

      const callPids = processKillSpy.mock.calls.map((c) => c[0]);
      expect(callPids).toEqual([200, 100]);
    });

    it('should skip unreadable /proc/<pid>/stat entries and kill remaining children', () => {
      spawnSyncMock.mockReturnValue({
        error: Object.assign(new Error('spawnSync ps ENOENT'), {
          code: 'ENOENT',
        }),
      });
      readdirSyncMock.mockReturnValue(['100', '200', '300']);
      readFileSyncMock.mockImplementation((filePath: string) => {
        if (filePath === '/proc/200/stat') {
          throw Object.assign(new Error('No such file'), { code: 'ENOENT' });
        }
        if (filePath === '/proc/300/stat') {
          return '300 (node) S 100 100 100 0 -1 0';
        }
        return '100 (sh) S 1 100 100 0 -1 0';
      });

      treeKillSync(100, 'SIGTERM');

      const callPids = processKillSpy.mock.calls.map((c) => c[0]);
      expect(callPids).toEqual([300, 100]);
    });

    it('should kill only the original pid when reading /proc fails', () => {
      spawnSyncMock.mockReturnValue({
        error: Object.assign(new Error('spawnSync ps ENOENT'), {
          code: 'ENOENT',
        }),
      });
      readdirSyncMock.mockImplementation(() => {
        throw Object.assign(new Error('Permission denied'), {
          code: 'EACCES',
        });
      });

      expect(() => treeKillSync(777, 'SIGTERM')).not.toThrow();
      expect(processKillSpy).toHaveBeenCalledTimes(1);
      expect(processKillSpy).toHaveBeenCalledWith(777, 'SIGTERM');
    });

    it('should not read /proc on non-linux platforms when ps fails', () => {
      setPlatform('darwin');
      spawnSyncMock.mockReturnValue({
        error: Object.assign(new Error('spawnSync ps ENOENT'), {
          code: 'ENOENT',
        }),
      });

      treeKillSync(777);

      expect(readdirSyncMock).not.toHaveBeenCalled();
      expect(processKillSpy).toHaveBeenCalledTimes(1);
      expect(processKillSpy).toHaveBeenCalledWith(777, undefined);
    });

    it('should not read /proc on linux when ps succeeds', () => {
      spawnSyncMock.mockReturnValue({
        status: 0,
        stdout: ' PID PPID\n 100 1\n 200 100\n',
      });

      treeKillSync(100, 'SIGTERM');

      expect(readdirSyncMock).not.toHaveBeenCalled();
      const callPids = processKillSpy.mock.calls.map((c) => c[0]);
      expect(callPids).toEqual([200, 100]);
    });
  });
});
