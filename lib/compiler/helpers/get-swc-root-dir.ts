import { dirname, resolve } from 'path';
import * as ts from 'typescript';
import { Configuration } from '../../configuration/index.js';
import { swcDefaultsFactory } from '../defaults/swc-defaults.js';
import { getValueOrDefault } from './get-value-or-default.js';

/**
 * Returns the source root if "@swc/cli" strips it from the path of a file inside.
 *
 * With "stripLeadingPaths" it drops the first segment of a path, no matter
 * which files the tsconfig includes. That segment is the source root only if
 * the latter is directly inside the working directory.
 */
export function getSwcRootDir(
  tsOptions: ts.CompilerOptions,
  configuration: Required<Configuration>,
  appName?: string,
): string | undefined {
  const { stripLeadingPaths } = swcDefaultsFactory(
    tsOptions,
    configuration,
    [],
    appName,
  ).cliOptions;
  const sourceRoot = resolve(
    getValueOrDefault(configuration, 'sourceRoot', appName) ?? 'src',
  );
  return stripLeadingPaths && dirname(sourceRoot) === process.cwd()
    ? sourceRoot
    : undefined;
}
