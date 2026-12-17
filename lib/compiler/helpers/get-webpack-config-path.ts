import { Builder, Configuration } from '../../configuration/index.js';
import { getValueOrDefault } from './get-value-or-default.js';

/**
 * Returns the path to the webpack configuration file to use for the given application.
 * @param configuration Configuration object.
 * @param cmdOptions Command line options.
 * @param appName Application name.
 * @returns The path to the webpack configuration file to use.
 */
export function getWebpackConfigPath(
  configuration: Required<Configuration>,
  cmdOptions: Record<string, any>,
  appName: string | undefined,
) {
  if (cmdOptions?.webpackPath) {
    return cmdOptions.webpackPath as string;
  }

  const projectCompilerOptions =
    appName !== undefined
      ? configuration.projects?.[appName]?.compilerOptions
      : undefined;

  if (projectCompilerOptions?.webpackConfigPath) {
    return projectCompilerOptions.webpackConfigPath;
  }
  if (
    typeof projectCompilerOptions?.builder === 'object' &&
    projectCompilerOptions.builder?.type === 'webpack' &&
    projectCompilerOptions.builder.options?.configPath
  ) {
    return projectCompilerOptions.builder.options.configPath;
  }

  if (configuration.compilerOptions?.webpackConfigPath) {
    return configuration.compilerOptions.webpackConfigPath;
  }

  const builder = getValueOrDefault<Builder>(
    configuration,
    'compilerOptions.builder',
    appName,
  );

  if (typeof builder === 'object' && builder?.type === 'webpack') {
    const webpackConfigPath = builder.options?.configPath;
    if (webpackConfigPath) {
      return webpackConfigPath;
    }
    // If builder.type is 'webpack' but no config path is specified, return undefined
    // to let webpack use its default behavior
    return undefined;
  }
  return undefined;
}
