import { Builder, Configuration } from '../../configuration/index.js';
import { getDefaultTsconfigPath } from '../../utils/get-default-tsconfig-path.js';
import { getValueOrDefault } from './get-value-or-default.js';

/**
 * Returns the path to the tsc configuration file to use for the given application.
 * @param configuration Configuration object.
 * @param cmdOptions Command line options.
 * @param appName Application name.
 * @returns The path to the tsc configuration file to use.
 */
export function getTscConfigPath(
  configuration: Required<Configuration>,
  cmdOptions: Record<string, any>,
  appName: string | undefined,
) {
  if (cmdOptions?.path) {
    return cmdOptions.path as string;
  }

  const projectCompilerOptions =
    appName !== undefined
      ? configuration.projects?.[appName]?.compilerOptions
      : undefined;

  if (projectCompilerOptions?.tsConfigPath) {
    return projectCompilerOptions.tsConfigPath;
  }
  if (
    typeof projectCompilerOptions?.builder === 'object' &&
    projectCompilerOptions.builder?.type === 'tsc' &&
    projectCompilerOptions.builder.options?.configPath
  ) {
    return projectCompilerOptions.builder.options.configPath;
  }

  if (configuration.compilerOptions?.tsConfigPath) {
    return configuration.compilerOptions.tsConfigPath;
  }

  const builder = getValueOrDefault<Builder>(
    configuration,
    'compilerOptions.builder',
    appName,
  );

  const tsconfigPath =
    typeof builder === 'object' && builder?.type === 'tsc'
      ? builder.options?.configPath
      : undefined;

  return tsconfigPath ?? getDefaultTsconfigPath();
}
