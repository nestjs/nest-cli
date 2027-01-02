import { CLI_ERRORS } from '../../ui/index.js';
import type { ReadonlyVisitor } from '../interfaces/readonly-visitor.interface.js';
import type { ClassicProgram } from '../native/plugins/classic-typescript.js';
import { supportsTypeScriptRedirect } from './typescript-redirect.js';

/** The compiler plugins of Nest itself, which run without TypeScript 6. */
const NEST_PLUGIN = /^@nestjs\/(?:swagger|graphql)(?:\/plugin)?$/;

type PluginEntry = string | { name: string };

export function getPluginName(plugin: PluginEntry): string {
  return typeof plugin === 'string' ? plugin : plugin.name;
}

export function canRunOnNativeCompiler(names: readonly string[]): boolean {
  return (
    supportsTypeScriptRedirect() &&
    names.every((name) => NEST_PLUGIN.test(name))
  );
}

/** Says why plugins do not work with TypeScript 7 alone. */
export function assertCanRunOnNativeCompiler(names: readonly string[]) {
  const others = names.filter((name) => !NEST_PLUGIN.test(name));
  if (others.length > 0) {
    throw new Error(CLI_ERRORS.PLUGINS_UNKNOWN_ON_NATIVE_TYPESCRIPT(others));
  }
  if (!supportsTypeScriptRedirect()) {
    throw new Error(
      CLI_ERRORS.PLUGINS_REDIRECT_UNSUPPORTED(process.versions.node),
    );
  }
}

export function isClassicProgram(program: object): program is ClassicProgram {
  return 'prefetch' in program;
}

/** The source files at least one of the visitors looks at. */
export function getVisitedSourceFiles(
  program: ClassicProgram,
  visitors: readonly ReadonlyVisitor[],
): any[] {
  const visits = visitors.map(
    (visitor) => (file: any) => visitor.visit(program as any, file),
  );
  const names = program
    .getSourceFileNames()
    .filter(
      (name) => !/\.d\.(?:.+\.)?[cm]?ts$/.test(name) && readsFile(name, visits),
    );
  program.prefetch(names);
  return names.map((name) => program.getSourceFile(name));
}

/**
 * Whether any plugin does something with a file. They decide by its name, so
 * this avoids fetching the syntax tree of every file in the project.
 */
export function readsFile(
  fileName: string,
  visits: Array<(file: any) => unknown>,
): boolean {
  const isRead = new Error();
  const placeholder = new Proxy(
    { fileName },
    {
      get: (target, key) => {
        if (key === 'fileName') {
          return target.fileName;
        }
        throw isRead;
      },
    },
  );
  try {
    visits.forEach((visit) => visit(placeholder));
    return false;
  } catch (error) {
    if (error === isRead) {
      return true;
    }
    throw error;
  }
}
