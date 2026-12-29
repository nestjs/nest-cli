import { spawn, type SpawnOptions } from 'child_process';

/**
 * Runs a package's command in `cwd`, in this terminal, and resolves whether it
 * succeeded.
 *
 * On Windows it is a `.cmd`, which only a shell runs. The shell gets it as one
 * command line, as Node deprecates a list of arguments next to `shell: true`
 * (DEP0190). Nothing is quoted, so no part of it may have a space.
 */
export const runCommand = (
  command: string,
  args: string[],
  cwd: string,
): Promise<boolean> =>
  new Promise((resolve) => {
    const options: SpawnOptions = { cwd, stdio: 'inherit' };
    const child =
      process.platform === 'win32'
        ? spawn([command, ...args].join(' '), { ...options, shell: true })
        : spawn(command, args, options);
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
