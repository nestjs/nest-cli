import { join } from 'path';
import * as ts from 'typescript';
import { Configuration } from '../../configuration/index.js';
import { ERROR_PREFIX } from '../../ui/index.js';
import { BaseCompiler } from '../base-compiler.js';
import { SERIALIZED_METADATA_FILENAME } from '../plugins/plugin-metadata-printer.js';
import { PluginsLoader } from '../plugins/plugins-loader.js';
import {
  FOUND_NO_ISSUES_GENERATING_METADATA,
  FOUND_NO_ISSUES_METADATA_GENERATION_SKIPPED,
} from './constants.js';
import { SwcCompilerExtras } from './swc-compiler.js';

// Exit if the parent CLI terminates (including unhandled SIGINT/SIGTERM,
// SIGKILL, or crashes) and the OS closes the IPC channel.
if (typeof process.send === 'function' && !process.connected) {
  process.exit(0);
} else {
  process.once('disconnect', () => process.exit(0));
}

const [tsConfigPath, appName, sourceRoot, plugins, silent] =
  process.argv.slice(2);

class ForkedTypeChecker extends BaseCompiler {
  public async run(
    configuration: Required<Configuration>,
    tsConfigPath: string,
    appName: string | undefined,
    extras: Pick<SwcCompilerExtras, 'typeCheck' | 'watch' | 'silent'>,
  ) {
    let { readonlyVisitors } = this.loadPlugins(
      configuration,
      tsConfigPath,
      appName,
    );
    const outputDir = this.getPathToSource(
      configuration,
      tsConfigPath,
      appName,
    );

    try {
      let lastSources = new Set<ts.SourceFile>();
      // Renaming or removing a class that the generated file refers to leaves
      // errors in that file, so later checks fail until it is generated again.
      const onTypeCheckError = (program: ts.Program) => {
        const metadataFile = program.getSourceFile(
          join(outputDir, SERIALIZED_METADATA_FILENAME),
        );
        if (
          !metadataFile ||
          program.getSemanticDiagnostics(metadataFile).length === 0
        ) {
          return;
        }

        // Trying again when only the generated file changed since the last
        // attempt could rewrite it forever, so wait for another file to change.
        const sources = program
          .getSourceFiles()
          .filter((file) => file !== metadataFile);
        if (
          sources.length === lastSources.size &&
          sources.every((file) => lastSources.has(file))
        ) {
          return;
        }
        lastSources = new Set(sources);

        // Visitors keep the classes they collected before, so start over.
        const { readonlyVisitors: newVisitors } = this.loadPlugins(
          configuration,
          tsConfigPath,
          appName,
        );
        try {
          this.pluginMetadataGenerator.generate({
            outputDir,
            visitors: newVisitors,
            tsProgramRef: program,
          });
          readonlyVisitors = newVisitors;
        } catch (err) {
          // Plugins can throw on code that is still being edited, such as a
          // class without a name. Report it and retry on the next change.
          console.error(ERROR_PREFIX, (err as Error).message);
        }
      };
      this.typeCheckerHost.run(tsConfigPath, {
        watch: extras.watch,
        silent: extras.silent,
        onProgramInit:
          readonlyVisitors.length > 0
            ? (program: ts.Program) => {
                this.pluginMetadataGenerator.generate({
                  outputDir,
                  visitors: readonlyVisitors,
                  tsProgramRef: program,
                });
              }
            : undefined,
        onTypeCheck: (program?: ts.Program) => {
          if (readonlyVisitors.length > 0) {
            if (!extras.silent) {
              console.log(FOUND_NO_ISSUES_GENERATING_METADATA);
            }
            if (!program) {
              // Already done, see `generatedFile`.
              return;
            }

            this.pluginMetadataGenerator.generate({
              outputDir,
              visitors: readonlyVisitors,
              tsProgramRef: program,
            });
          } else if (!extras.silent) {
            console.log(FOUND_NO_ISSUES_METADATA_GENERATION_SKIPPED);
          }
        },
        onTypeCheckError:
          readonlyVisitors.length > 0 ? onTypeCheckError : undefined,
        generatedFile:
          readonlyVisitors.length > 0
            ? {
                path: join(outputDir, SERIALIZED_METADATA_FILENAME),
                generate: (program) =>
                  this.pluginMetadataGenerator.generate({
                    outputDir,
                    // Visitors keep the classes they collected before.
                    visitors: this.loadPlugins(
                      configuration,
                      tsConfigPath,
                      appName,
                    ).readonlyVisitors,
                    tsProgramRef: program,
                  }) === true,
              }
            : undefined,
      });
    } catch (err) {
      console.error(ERROR_PREFIX, (err as Error).message);
    }
  }
}

const pluginsLoader = new PluginsLoader();
const forkedTypeChecker = new ForkedTypeChecker(pluginsLoader);
const applicationName = appName === 'undefined' ? '' : appName;
const options: Partial<Configuration> = {
  sourceRoot,
};

if (applicationName) {
  options.projects = {};
  options.projects[applicationName] = {
    compilerOptions: {
      plugins: JSON.parse(plugins),
    },
  };
} else {
  options.compilerOptions = {
    plugins: JSON.parse(plugins),
  };
}

forkedTypeChecker.run(
  options as unknown as Required<Configuration>,
  tsConfigPath,
  applicationName,
  { watch: true, typeCheck: true, silent: silent === 'true' },
);
