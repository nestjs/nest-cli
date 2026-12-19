import { Command } from 'commander';
import { exitIfExtraArgs } from '../lib/utils/extra-args-warning.js';
import { AbstractCommand } from './abstract.command.js';

export class InfoCommand extends AbstractCommand {
  public load(program: Command) {
    program
      .command('info')
      .alias('i')
      .description('Display Nest project details.')
      .option(
        '--changes',
        'Summarize local changes to tracked project configuration.',
      )
      .action(async (command: Command & { changes?: boolean }) => {
        exitIfExtraArgs(command, 0);

        if (command.changes) await this.action.handle({ changes: true });
        else await this.action.handle();
      });
  }
}
