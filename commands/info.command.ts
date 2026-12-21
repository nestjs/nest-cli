import { Command } from 'commander';
import { AbstractCommand } from './abstract.command.js';

export class InfoCommand extends AbstractCommand {
  public load(program: Command) {
    program
      .command('info')
      .alias('i')
      .description('Display Nest project details.')
      .option('--json', 'Output the details as JSON.')
      .action(async (options: { json?: boolean }) => {
        await this.action.handle({ json: !!options.json });
      });
  }
}
