import * as nodeModule from 'module';
import { pathToFileURL } from 'url';
import { CLI_ERRORS } from '../../ui/index.js';

/**
 * Runs `load` with every `typescript` import resolved to `typescriptPath`.
 *
 * Compiler plugins import `typescript` themselves and need its classic API.
 * With TypeScript 7 alone that import finds a package without it, so the CLI
 * points it at a TypeScript 6 while the plugins load. The redirect is lifted
 * right after: modules keep the bindings they were loaded with, and the rest
 * of the CLI has to keep seeing the TypeScript the project installed.
 */
export function withTypeScriptRedirect<T>(
  typescriptPath: string,
  load: () => T,
): T {
  // Node.js 22.15+; the plugins are ES modules, which patching the CommonJS
  // resolver would not reach.
  const { registerHooks } = nodeModule;
  if (typeof registerHooks !== 'function') {
    throw new Error(
      CLI_ERRORS.PLUGINS_REDIRECT_UNSUPPORTED(process.versions.node),
    );
  }
  const url = pathToFileURL(typescriptPath).href;
  const hooks = registerHooks({
    resolve: (specifier, context, nextResolve) =>
      specifier === 'typescript'
        ? { url, format: 'commonjs', shortCircuit: true }
        : nextResolve(specifier, context),
  });
  try {
    return load();
  } finally {
    hooks.deregister();
  }
}
