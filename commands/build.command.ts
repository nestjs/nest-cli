import { Command } from 'commander';
import { AVAILABLE_BUILDERS } from '../lib/configuration/index.js';
import { ERROR_PREFIX } from '../lib/ui/index.js';
import { AbstractCommand } from './abstract.command.js';
import { BuildCommandContext } from './context/index.js';

export class BuildCommand extends AbstractCommand {
  public load(program: Command): void {
    program
      .command('build [apps...]')
      .option('-c, --config [path]', 'Path to nest-cli configuration file.')
      .option('-p, --path [path]', 'Path to tsconfig file.')
      .option('-w, --watch', 'Run in watch mode (live-reload).')
      .option(
        '-b, --builder [name]',
        'Builder to be used (tsc, webpack, swc, rspack).',
      )
      .option('--watchAssets', 'Watch non-ts (e.g., .graphql) files mode.')
      .option(
        '--webpack',
        'Use webpack for compilation (deprecated option, use --builder instead).',
      )
      .option(
        '--type-check',
        'Enable type checking (when SWC or rspack is used).',
        () => true,
      )
      .option(
        '--no-type-check',
        'Disable type checking (when SWC is used).',
        () => false,
      )
      .option(
        '--bundle-dependencies',
        'Bundle node_modules into the output (when rspack is used).',
        () => true,
      )
      .option(
        '--no-bundle-dependencies',
        'Leave node_modules out of the output (when rspack is used).',
        () => false,
      )
      .option(
        '--delete-out-dir',
        'Delete the output directory before building.',
        () => true,
      )
      .option(
        '--no-delete-out-dir',
        'Do not delete the output directory before building.',
        () => false,
      )
      .option(
        '--emit-declarations',
        'Emit declaration files (.d.ts) when using SWC builder.',
      )
      .option('--silent', 'Suppress informational compiler logs.')
      .option('--webpackPath [path]', 'Path to webpack configuration.')
      .option('--rspackPath [path]', 'Path to rspack configuration.')
      .option('--tsc', 'Use typescript compiler for compilation.')
      .option(
        '--preserveWatchOutput',
        'Use "preserveWatchOutput" option when using tsc watch mode.',
      )
      .option('--all', 'Build all projects in a monorepo.')
      .option(
        '--parallel [concurrency]',
        'Build projects in parallel (with --all). Optionally limit concurrency.',
      )
      .description('Build Nest application.')
      .action(async (apps: string[], options: Record<string, any>) => {
        const isWebpackEnabled = options.tsc ? false : options.webpack;

        if (
          options.builder !== undefined &&
          !(AVAILABLE_BUILDERS as readonly string[]).includes(options.builder)
        ) {
          console.error(
            ERROR_PREFIX +
              ` Invalid builder option: ${
                options.builder
              }. Available builders: ${AVAILABLE_BUILDERS.join(', ')}`,
          );
          process.exit(1);
        }

        let parallel: number | boolean | undefined;
        if (options.parallel === true || options.parallel === undefined) {
          // `--parallel` with no value means unlimited; absent means sequential.
          parallel = options.parallel;
        } else {
          const parsed = parseInt(options.parallel, 10);
          if (!Number.isFinite(parsed) || parsed < 1) {
            console.error(
              ERROR_PREFIX +
                ` Invalid --parallel value: "${options.parallel}". Expected a positive integer (e.g. --parallel 4) or no value for unlimited concurrency.`,
            );
            process.exit(1);
          }
          parallel = parsed;
        }

        const context: BuildCommandContext = {
          apps: apps.length > 0 ? apps : [],
          config: options.config,
          webpack: isWebpackEnabled,
          watch: !!options.watch,
          watchAssets: !!options.watchAssets,
          path: options.path,
          webpackPath: options.webpackPath,
          rspackPath: options.rspackPath,
          builder: options.tsc ? 'tsc' : options.builder,
          typeCheck: options.typeCheck,
          bundleDependencies: options.bundleDependencies,
          deleteOutDir: options.deleteOutDir,
          // Left undefined when the flag is absent so `getValueOrDefault` can
          // still fall through to `compilerOptions.emitDeclarations`.
          emitDeclarations: options.emitDeclarations,
          silent: !!options.silent,
          // Left undefined when the flag is absent so `WatchCompiler` can
          // fall through to the tsconfig 'preserveWatchOutput' option.
          preserveWatchOutput:
            !!options.watch && !isWebpackEnabled
              ? options.preserveWatchOutput
              : false,
          all: !!options.all,
          parallel,
        };

        await this.action.handle(context);
      });
  }
}
