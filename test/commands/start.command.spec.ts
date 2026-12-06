import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AbstractAction } from '../../actions/abstract.action.js';
import { NewCommand } from '../../commands/new.command.js';
import { StartCommand } from '../../commands/start.command.js';

class FakeAction extends AbstractAction {
  public handle = vi.fn().mockResolvedValue(undefined);
}

const ProcessExitError = class extends Error {
  constructor(public code: number | undefined) {
    super(`process.exit(${code})`);
  }
};

const buildProgram = (action: FakeAction) => {
  const program = new Command();
  program.exitOverride();
  new StartCommand(action).load(program);
  return program;
};

describe('StartCommand', () => {
  let action: FakeAction;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    action = new FakeAction();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ProcessExitError(code);
    }) as never);
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  describe('--builder validation', () => {
    it('exits with code 1 when --builder receives an unknown value', async () => {
      const program = buildProgram(action);

      await expect(
        program.parseAsync(['node', 'nest', 'start', '--builder', 'foo']),
      ).rejects.toBeInstanceOf(ProcessExitError);

      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Invalid builder option: foo'),
      );
      expect(action.handle).not.toHaveBeenCalled();
    });

    it('exits with code 1 when --builder receives an empty string', async () => {
      const program = buildProgram(action);

      await expect(
        program.parseAsync(['node', 'nest', 'start', '--builder', '']),
      ).rejects.toBeInstanceOf(ProcessExitError);

      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Invalid builder option: '),
      );
      expect(action.handle).not.toHaveBeenCalled();
    });

    it.each([['tsc'], ['webpack'], ['swc'], ['rspack']])(
      'accepts %s as a valid --builder value',
      async (builder) => {
        const program = buildProgram(action);

        await program.parseAsync([
          'node',
          'nest',
          'start',
          '--builder',
          builder,
        ]);

        expect(exitSpy).not.toHaveBeenCalled();
        expect(action.handle).toHaveBeenCalledTimes(1);
        expect(action.handle).toHaveBeenCalledWith(
          expect.objectContaining({ builder }),
        );
      },
    );

    it('does not validate the builder when the option is omitted', async () => {
      const program = buildProgram(action);

      await program.parseAsync(['node', 'nest', 'start']);

      expect(exitSpy).not.toHaveBeenCalled();
      expect(action.handle).toHaveBeenCalledTimes(1);
    });
  });

  describe('--restart-delay', () => {
    it('leaves restartDelay undefined when the flag is absent', async () => {
      // A materialized default would shadow compilerOptions.restartDelay.
      const program = buildProgram(action);

      await program.parseAsync(['node', 'nest', 'start']);

      expect(action.handle).toHaveBeenCalledWith(
        expect.objectContaining({ restartDelay: undefined }),
      );
    });

    it.each([
      ['2000', 2000],
      ['0', 0],
      ['1.5e3', 1500],
    ])(
      'forwards --restart-delay %s as the number %d',
      async (value, expected) => {
        const program = buildProgram(action);

        await program.parseAsync([
          'node',
          'nest',
          'start',
          '--restart-delay',
          value,
        ]);

        expect(action.handle).toHaveBeenCalledWith(
          expect.objectContaining({ restartDelay: expected }),
        );
      },
    );

    it.each([['abc'], ['-1'], [''], ['Infinity'], ['2147483648']])(
      'exits with code 1 when --restart-delay receives %o',
      async (value) => {
        const program = buildProgram(action);

        await expect(
          program.parseAsync([
            'node',
            'nest',
            'start',
            '--restart-delay',
            value,
          ]),
        ).rejects.toBeInstanceOf(ProcessExitError);

        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(consoleErrorSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid --restart-delay option: ${value}`),
        );
        expect(action.handle).not.toHaveBeenCalled();
      },
    );
  });

  describe('--emit-declarations', () => {
    it('leaves emitDeclarations undefined when the flag is absent', async () => {
      // A materialized `false` would win over compilerOptions.emitDeclarations
      // in getValueOrDefault and permanently shadow the nest-cli.json setting.
      const program = buildProgram(action);

      await program.parseAsync(['node', 'nest', 'start']);

      expect(action.handle).toHaveBeenCalledWith(
        expect.objectContaining({ emitDeclarations: undefined }),
      );
    });

    it('forwards true when the flag is passed', async () => {
      const program = buildProgram(action);

      await program.parseAsync([
        'node',
        'nest',
        'start',
        '--emit-declarations',
      ]);

      expect(action.handle).toHaveBeenCalledWith(
        expect.objectContaining({ emitDeclarations: true }),
      );
    });
  });

  describe('--bundle-dependencies', () => {
    it.each([
      [[], undefined],
      [['--bundle-dependencies'], true],
      [['--no-bundle-dependencies'], false],
    ])('forwards %j as %s', async (flags, expected) => {
      const program = buildProgram(action);

      await program.parseAsync(['node', 'nest', 'start', ...flags]);

      expect(action.handle).toHaveBeenCalledWith(
        expect.objectContaining({ bundleDependencies: expected }),
      );
    });

    it('does not pass the flags on to the app', async () => {
      const program = buildProgram(action);

      await program.parseAsync([
        'node',
        'nest',
        'start',
        '--no-bundle-dependencies',
        '--custom-flag',
      ]);

      expect(action.handle.mock.calls[0][0].extraFlags).toEqual([
        '--custom-flag',
      ]);
    });
  });

  describe('pass-through of unknown flags', () => {
    // `nest start` forwards flags it does not recognise to the application,
    // which requires both allowUnknownOption (so they are not rejected) and
    // allowExcessArguments (because commander collects them into args).
    it('accepts an unknown flag and forwards it as an extra flag', async () => {
      const program = buildProgram(action);

      await program.parseAsync(['node', 'nest', 'start', '--custom-flag']);

      expect(exitSpy).not.toHaveBeenCalled();
      expect(action.handle.mock.calls[0][0].extraFlags).toContain(
        '--custom-flag',
      );
    });

    it('accepts unknown flags alongside an app name', async () => {
      const program = buildProgram(action);

      await program.parseAsync([
        'node',
        'nest',
        'start',
        'my-app',
        '--custom-flag',
        '--another',
      ]);

      expect(exitSpy).not.toHaveBeenCalled();
      const context = action.handle.mock.calls[0][0];
      expect(context.app).toBe('my-app');
      expect(context.extraFlags).toEqual(
        expect.arrayContaining(['--custom-flag', '--another']),
      );
    });

    it('excludes start command options and their values from extraFlags', async () => {
      const program = buildProgram(action);

      await program.parseAsync([
        'node',
        'nest',
        'start',
        '--watch',
        '--builder',
        'swc',
        '--env-file',
        '.env',
        '--custom-flag',
      ]);

      const context = action.handle.mock.calls[0][0];
      expect(context.extraFlags).toEqual(['--custom-flag']);
    });

    it('matches short flags against start options when other commands are loaded', async () => {
      // `new` is loaded first by `CommandLoader` and reuses `-p`, `-c` and
      // `-d` for other options, and defines `--strict`.
      const program = new Command();
      program.exitOverride();
      new NewCommand(new FakeAction()).load(program);
      new StartCommand(action).load(program);

      await program.parseAsync([
        'node',
        'nest',
        'start',
        '--watch',
        '-p',
        'tsconfig.build.json',
        '-c',
        'nest-cli.json',
        '-d',
        '0.0.0.0:9229',
        '--strict',
      ]);

      const context = action.handle.mock.calls[0][0];
      expect(context.path).toBe('tsconfig.build.json');
      expect(context.extraFlags).toEqual(['--strict']);
    });
  });

  describe('remaining options', () => {
    it('forwards --exec, --sourceRoot and --entryFile', async () => {
      const program = buildProgram(action);

      await program.parseAsync([
        'node',
        'nest',
        'start',
        '--exec',
        'bun',
        '--sourceRoot',
        'apps/api/src',
        '--entryFile',
        'bootstrap',
      ]);

      expect(action.handle).toHaveBeenCalledWith(
        expect.objectContaining({
          exec: 'bun',
          sourceRoot: 'apps/api/src',
          entryFile: 'bootstrap',
        }),
      );
    });

    it('collects repeated --env-file flags into an array', async () => {
      const program = buildProgram(action);

      await program.parseAsync([
        'node',
        'nest',
        'start',
        '--env-file',
        '.env',
        '--env-file',
        '.env.local',
      ]);

      expect(action.handle).toHaveBeenCalledWith(
        expect.objectContaining({ envFile: ['.env', '.env.local'] }),
      );
    });

    it('defaults shell to true and disables it with --no-shell', async () => {
      const program = buildProgram(action);
      await program.parseAsync(['node', 'nest', 'start']);
      expect(action.handle.mock.calls[0][0].shell).toBe(true);

      action = new FakeAction();
      const next = buildProgram(action);
      await next.parseAsync(['node', 'nest', 'start', '--no-shell']);
      expect(action.handle.mock.calls[0][0].shell).toBe(false);
    });

    it('turns off webpack when --tsc is passed', async () => {
      const program = buildProgram(action);

      await program.parseAsync(['node', 'nest', 'start', '--webpack', '--tsc']);

      expect(action.handle).toHaveBeenCalledWith(
        expect.objectContaining({ webpack: false }),
      );
    });

    it('selects the tsc builder when --tsc is passed', async () => {
      const program = buildProgram(action);

      await program.parseAsync(['node', 'nest', 'start', '--tsc']);

      expect(action.handle).toHaveBeenCalledWith(
        expect.objectContaining({ builder: 'tsc' }),
      );
    });
  });

  describe('--preserveWatchOutput', () => {
    it('stays undefined in tsc watch mode when the flag is absent, so the tsconfig value can apply', async () => {
      const program = buildProgram(action);

      await program.parseAsync(['node', 'nest', 'start', '--watch', '--tsc']);

      expect(action.handle.mock.calls[0][0].preserveWatchOutput).toBe(
        undefined,
      );
    });

    it('forwards true when the flag is passed in tsc watch mode', async () => {
      const program = buildProgram(action);

      await program.parseAsync([
        'node',
        'nest',
        'start',
        '--watch',
        '--tsc',
        '--preserveWatchOutput',
      ]);

      expect(action.handle).toHaveBeenCalledWith(
        expect.objectContaining({ preserveWatchOutput: true }),
      );
    });

    it('forwards false outside of tsc watch mode', async () => {
      const program = buildProgram(action);

      await program.parseAsync([
        'node',
        'nest',
        'start',
        '--tsc',
        '--preserveWatchOutput',
      ]);

      expect(action.handle).toHaveBeenCalledWith(
        expect.objectContaining({ preserveWatchOutput: false }),
      );
    });
  });
});
