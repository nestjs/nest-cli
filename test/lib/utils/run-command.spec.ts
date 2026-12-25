import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommand } from '../../../lib/utils/run-command.js';

vi.mock('child_process', () => ({ spawn: vi.fn() }));

describe('runCommand', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const setPlatform = (value: NodeJS.Platform) =>
    Object.defineProperty(process, 'platform', { ...platform, value });

  const spawnEmits = (event: string, value: unknown) => {
    const child = new EventEmitter();
    vi.mocked(spawn).mockImplementation(() => {
      setTimeout(() => child.emit(event, value), 0);
      return child as never;
    });
  };

  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    spawnEmits('exit', 0);
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
  });

  it('hands the shell one command line on Windows', async () => {
    setPlatform('win32');

    await runCommand('npx', ['--yes', 'pkg', 'add'], 'dir');

    // Arguments next to `shell: true` print Node's DEP0190 warning
    expect(vi.mocked(spawn).mock.calls).toEqual([
      ['npx --yes pkg add', { cwd: 'dir', stdio: 'inherit', shell: true }],
    ]);
  });

  it('runs the command without a shell elsewhere', async () => {
    setPlatform('linux');

    await runCommand('npx', ['--yes', 'pkg', 'add'], 'dir');

    expect(vi.mocked(spawn).mock.calls).toEqual([
      ['npx', ['--yes', 'pkg', 'add'], { cwd: 'dir', stdio: 'inherit' }],
    ]);
  });

  it.each([
    ['exits with 0', 'exit', 0, true],
    ['exits with another code', 'exit', 1, false],
    ['cannot start', 'error', new Error('ENOENT'), false],
  ])('resolves whether it succeeded: %s', async (_, event, value, expected) => {
    spawnEmits(event, value);

    expect(await runCommand('npx', [], 'dir')).toBe(expected);
  });
});
