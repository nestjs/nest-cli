import { stripVTControlCharacters } from 'node:util';
import { bold, cyan, green } from 'ansis';
import Table, { TableConstructorOptions } from 'cli-table3';
import { Command } from 'commander';
import type { Schematic } from '../lib/schematics/nest.collection.js';
import { disablePrompts } from '../lib/utils/is-interactive.js';
import { loadConfiguration } from '../lib/utils/load-configuration.js';
import { AbstractCommand } from './abstract.command.js';
import { GenerateCommandContext } from './context/index.js';

export class GenerateCommand extends AbstractCommand {
  public async load(program: Command): Promise<void> {
    program
      .command('generate <schematic> [name] [path]')
      .alias('g')
      .description(
        isHelpRequested()
          ? await this.buildDescription()
          : 'Generate a Nest element.',
      )
      .option(
        '-d, --dry-run',
        'Report actions that would be taken without writing out results.',
      )
      .option('-p, --project [project]', 'Project in which to generate files.')
      .option(
        '--flat',
        'Enforce flat structure of generated element.',
        () => true,
      )
      .option(
        '--no-flat',
        'Enforce that directories are generated.',
        () => false,
      )
      .option(
        '--spec',
        'Enforce spec files generation.',
        () => {
          return { value: true, passedAsInput: true };
        },
        { value: true, passedAsInput: false },
      )
      .option(
        '--spec-file-suffix [suffix]',
        'Use a custom suffix for spec files.',
      )
      .option('--skip-import', 'Skip importing', () => true, false)
      .option('--format', 'Format generated files using Prettier.', false)
      .option('--no-spec', 'Disable spec files generation.', () => {
        return { value: false, passedAsInput: true };
      })
      .option(
        '-c, --collection [collectionName]',
        'Schematics collection to use.',
      )
      .option(
        '--type <type>',
        'Transport layer of a resource (rest, graphql-code-first, graphql-schema-first, microservice, ws).',
      )
      .option('--crud [value]', 'Generate CRUD entry points for a resource.')
      .option('--no-crud', 'Generate a resource without CRUD entry points.')
      .option(
        '--prefix <prefix>',
        'Import path prefix of a library (default: @app, or defaultLibraryPrefix in nest-cli.json).',
      )
      .option(
        '--no-interactive',
        'Never prompt: use the default for every question not answered by a flag (also the case without a TTY or under CI).',
      )
      .action(
        async (
          schematic: string,
          name: string,
          path: string,
          options: Record<string, any>,
        ) => {
          if (options.interactive === false) {
            disablePrompts();
          }
          const context: GenerateCommandContext = {
            schematic,
            name,
            path,
            dryRun: !!options.dryRun,
            flat: options.flat,
            spec: options.spec,
            specFileSuffix: options.specFileSuffix,
            collection: options.collection,
            project: options.project,
            skipImport: options.skipImport,
            format: options.format === true,
            type: options.type,
            // `--crud [value]` yields a string whenever a value is supplied,
            // so `--crud false` must still be forwarded (as false) rather than
            // dropped, which would let the schematic apply its own default.
            crud:
              options.crud === undefined
                ? undefined
                : options.crud === true || options.crud === 'true',
            prefix: options.prefix,
          };

          try {
            await this.action.handle(context);
          } catch {
            process.exit(1);
          }
        },
      );
  }

  private async buildDescription(): Promise<string> {
    const collection = await this.getCollection();
    return (
      'Generate a Nest element.\n' +
      `  Schematics available on ${bold(collection)} collection:\n` +
      this.buildSchematicsList(await this.getSchematics(collection))
    );
  }

  private buildSchematicsList(schematics: Schematic[]): string {
    const table = this.buildSchematicsListAsTable(schematics);
    const tableWidth = stripVTControlCharacters(table).indexOf('\n');

    // Commander wraps the lines that are wider than the terminal (80 columns
    // when the output is not a terminal), which would tear the table apart
    return tableWidth > (process.stdout.columns ?? 80)
      ? this.buildSchematicsListAsText(schematics)
      : table;
  }

  private buildSchematicsListAsText(schematics: Schematic[]): string {
    const leftMargin = '    ';
    return schematics
      .map((schematic) => {
        const header = `${leftMargin}${green(schematic.name)} ${cyan(
          schematic.alias,
        )}`;
        return schematic.description
          ? `${header}\n${leftMargin}  ${schematic.description}`
          : header;
      })
      .join('\n');
  }

  private buildSchematicsListAsTable(schematics: Schematic[]): string {
    const leftMargin = '    ';
    const tableConfig: TableConstructorOptions = {
      head: ['name', 'alias', 'description'],
      wordWrap: true,
      chars: {
        'left': leftMargin.concat('│'),
        'top-left': leftMargin.concat('┌'),
        'bottom-left': leftMargin.concat('└'),
        'mid': '',
        'left-mid': '',
        'mid-mid': '',
        'right-mid': '',
      },
    };
    const table = new Table(tableConfig);
    for (const schematic of schematics) {
      table.push([
        green(schematic.name),
        cyan(schematic.alias),
        schematic.description,
      ]);
    }
    return table.toString();
  }

  private async getCollection(): Promise<string> {
    const configuration = await loadConfiguration();
    return configuration.collection;
  }

  private async getSchematics(collection: string): Promise<Schematic[]> {
    const { CollectionFactory } = await import('../lib/schematics/index.js');
    return CollectionFactory.create(collection).getSchematics();
  }
}

// Only help output shows the schematics table, and building it loads the
// collection (`@angular-devkit/schematics` for a custom one)
function isHelpRequested(args = process.argv.slice(2)): boolean {
  return (
    args.length === 0 ||
    args[0] === 'help' ||
    args.some((arg) => arg === '--help' || /^-[a-zA-Z]*h/.test(arg))
  );
}
