import * as nodeModule from 'module';
import { CLI_ERRORS } from '../../ui/index.js';

/** What plugins get as the exports of `typescript`. */
export type TypeScriptReplacement = Record<string, unknown>;

const IMPORTS_TYPESCRIPT =
  /\bts\s+from\s*['"]typescript['"]|\bts\s*=.*require\(['"]typescript['"]\)/;
const TYPESCRIPT_MEMBER = /(?<![\w$.'"`/-])ts\.([A-Za-z_$][\w$]*)/g;

const VIRTUAL_URL = 'nest-cli:typescript';
const VIRTUAL_EXPORTS = Symbol.for('nest-cli.typescript');

/**
 * Whether this Node.js version can redirect imports (22.15 and newer). The
 * plugins are ES modules, which patching the CommonJS resolver would not
 * reach.
 */
export function supportsTypeScriptRedirect(): boolean {
  return typeof nodeModule.registerHooks === 'function';
}

/**
 * Runs `load` with every `typescript` import answered by the replacement.
 *
 * Compiler plugins import `typescript` themselves and need its classic API.
 * With TypeScript 7 that import finds a package without it, so the CLI
 * points it at something that has one while the plugins load. The redirect is
 * lifted right after: modules keep the bindings they were loaded with, and
 * the rest of the CLI has to keep seeing the TypeScript the project installed.
 */
export function withTypeScriptRedirect<T>(
  replacement: TypeScriptReplacement,
  load: () => T,
): T {
  const format = 'module';
  (globalThis as any)[VIRTUAL_EXPORTS] = replacement;
  const missing = new Set<string>();
  const hooks = nodeModule.registerHooks({
    resolve: (specifier, context, nextResolve) =>
      specifier === 'typescript'
        ? { url: VIRTUAL_URL, format, shortCircuit: true }
        : nextResolve(specifier, context),
    load: (requested, context, nextLoad) => {
      if (requested === VIRTUAL_URL) {
        return {
          format,
          source: createModule(replacement),
          shortCircuit: true,
        };
      }
      const module = nextLoad(requested, context);
      findMissingMembers(module.source, replacement, missing);
      return module;
    },
  });
  try {
    const result = load();
    if (missing.size > 0) {
      throw new Error(
        CLI_ERRORS.PLUGIN_API_UNSUPPORTED([...missing].join('", "')),
      );
    }
    return result;
  } finally {
    hooks.deregister();
    delete (globalThis as any)[VIRTUAL_EXPORTS];
  }
}

/**
 * A member that does not exist is just `undefined` in `import * as ts`. The
 * plugins catch the error that follows, so look for it in their code.
 */
function findMissingMembers(
  source: unknown,
  replacement: Record<string, unknown>,
  missing: Set<string>,
) {
  const code = String(source ?? '');
  if (!IMPORTS_TYPESCRIPT.test(code)) {
    return;
  }
  for (const [, member] of code.matchAll(TYPESCRIPT_MEMBER)) {
    if (!(member in replacement)) {
      missing.add(member);
    }
  }
}

/** An ES module, as plugins also import single names from `typescript`. */
function createModule(exports: Record<string, unknown>): string {
  return [
    "const ts = globalThis[Symbol.for('nest-cli.typescript')];",
    `export const { ${Object.keys(exports).join(', ')} } = ts;`,
    'export default ts;',
  ].join('\n');
}
