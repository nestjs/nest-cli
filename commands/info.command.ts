import { Command } from 'commander';
import { AbstractCommand } from './abstract.command.js';

export class InfoCommand extends AbstractCommand {
  public load(program: Command) {
    program
      .command('info')
      .alias('i')
      .option('--json', 'Output project details in JSON format.')
      .description('Display Nest project details.')
      .action(async (options: Record<string, any>) => {
        await this.action.handle({ json: !!options.json });
      });
  }
}
