import { select } from '@inquirer/prompts';
import * as fs from 'fs';
import { join } from 'path';
import { getValueOrDefault } from '../compiler/helpers/get-value-or-default.js';
import { Configuration, ProjectConfiguration } from '../configuration/index.js';
import { generateSelect } from '../questions/questions.js';
import { gracefullyExitOnPromptError } from './gracefully-exit-on-prompt-error.js';

/**
 * Schematics that add a project to the workspace instead of generating code
 * inside an existing one.
 */
const PROJECT_SCHEMATICS = ['app', 'sub-app', 'library', 'lib'];

export function isProjectSchematic(schematic: string): boolean {
  return PROJECT_SCHEMATICS.includes(schematic);
}

export function shouldAskForProject(
  schematic: string,
  configurationProjects: { [key: string]: ProjectConfiguration },
  appName: string,
) {
  return (
    !isProjectSchematic(schematic) &&
    configurationProjects &&
    Object.entries(configurationProjects).length !== 0 &&
    !appName
  );
}

export function shouldGenerateSpec(
  configuration: Required<Configuration>,
  schematic: string,
  appName: string,
  specValue: boolean,
  specPassedAsInput?: boolean,
) {
  if (specPassedAsInput === true || specPassedAsInput === undefined) {
    // CLI parameters has the highest priority
    return specValue;
  }

  let specConfiguration = getValueOrDefault(
    configuration,
    'generateOptions.spec',
    appName || '',
  );
  if (typeof specConfiguration === 'boolean') {
    return specConfiguration;
  }

  if (
    typeof specConfiguration === 'object' &&
    specConfiguration[schematic] !== undefined
  ) {
    return specConfiguration[schematic];
  }

  if (typeof specConfiguration === 'object' && appName) {
    // The appName has a generateOption spec, but not for the schematic trying to generate
    // Check if the global generateOptions has a spec to use instead
    specConfiguration = getValueOrDefault(
      configuration,
      'generateOptions.spec',
      '',
    );
    if (typeof specConfiguration === 'boolean') {
      return specConfiguration;
    }

    if (
      typeof specConfiguration === 'object' &&
      specConfiguration[schematic] !== undefined
    ) {
      return specConfiguration[schematic];
    }
  }
  return specValue;
}

/**
 * Whether the project's package.json lists `@nestjs/testing`, which generated
 * spec files import. True when no package.json says otherwise.
 */
export function hasTestingPackage(dir = process.cwd()): boolean {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(join(dir, 'package.json'), 'utf8'),
    ) as Record<string, Record<string, string> | undefined>;
    return ['dependencies', 'devDependencies'].some(
      (section) => !!pkg[section]?.['@nestjs/testing'],
    );
  } catch {
    return true;
  }
}

export function shouldGenerateFlat(
  configuration: Required<Configuration>,
  appName: string,
  flatValue: boolean | undefined,
): boolean {
  // CLI parameters have the highest priority
  if (flatValue !== undefined) {
    return flatValue;
  }

  const flatConfiguration = getValueOrDefault(
    configuration,
    'generateOptions.flat',
    appName || '',
  );
  if (typeof flatConfiguration === 'boolean') {
    return flatConfiguration;
  }
  return false;
}

export function getSpecFileSuffix(
  configuration: Required<Configuration>,
  appName: string,
  specFileSuffixValue: string,
): string {
  // CLI parameters have the highest priority
  if (specFileSuffixValue) {
    return specFileSuffixValue;
  }

  const specFileSuffixConfiguration = getValueOrDefault(
    configuration,
    'generateOptions.specFileSuffix',
    appName || '',
    undefined,
    undefined,
    'spec',
  );
  if (typeof specFileSuffixConfiguration === 'string') {
    return specFileSuffixConfiguration;
  }
  return specFileSuffixValue;
}

export async function askForProjectName(
  promptQuestion: string,
  projects: string[],
) {
  const projectNameSelect = generateSelect('appName')(promptQuestion)(projects);
  return select(projectNameSelect).catch(gracefullyExitOnPromptError);
}

export function moveDefaultProjectToStart(
  configuration: Configuration,
  defaultProjectName: string,
  defaultLabel: string,
) {
  let projects: string[] =
    configuration.projects != null ? Object.keys(configuration.projects) : [];
  if (configuration.sourceRoot !== 'src') {
    projects = projects.filter(
      (p) => p !== defaultProjectName.replace(defaultLabel, ''),
    );
  }
  projects.unshift(defaultProjectName);
  return projects;
}
