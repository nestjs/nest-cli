import {
  createPathAliasResolver,
  PathAliasResolver,
} from '../hooks/tsconfig-paths.hook.js';
import { NativeCompilerOptions } from '../interfaces/native-typescript.interface.js';

// Enum values the native compiler shares with the classic one.
const MODULE_RESOLUTION_NODE16 = 3;
const MODULE_RESOLUTION_NODENEXT = 99;
const MODULE_NODE16 = 100;
const MODULE_NODENEXT = 199;
const JSX_PRESERVE = 1;

/**
 * A module specifier in emitted JavaScript or declarations: `from "x"`
 * (imports and re-exports), `import "x"` (side effects), `import("x")`
 * (dynamic imports and `import()` types) and `require("x")` (CommonJS).
 * The compiler copies the specifier text from the source unchanged, which is
 * what makes rewriting the text equivalent to the classic transformer.
 */
const MODULE_SPECIFIER =
  /(\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(["'])([^"'\r\n]+)\2/g;

/** Returns `undefined` when the program has no aliases. */
export function createNativePathAliasResolver(
  options: NativeCompilerOptions,
): PathAliasResolver | undefined {
  return Object.keys(options.paths ?? {}).length > 0
    ? createPathAliasResolver(options, {
        esm: usesNodeEsmResolution(options),
        jsxPreserve: options.jsx === JSX_PRESERVE,
      })
    : undefined;
}

/**
 * Rewrites "paths" aliases in the outputs of the native compiler, which
 * accepts no transformers. Returns `undefined` when the program has no
 * aliases, so callers can skip the pass.
 */
export function createPathAliasRewriter(
  options: NativeCompilerOptions,
): ((text: string, sourceFileName: string) => string) | undefined {
  const resolveAlias = createNativePathAliasResolver(options);
  if (!resolveAlias) {
    return;
  }
  const aliases = Object.keys(options.paths!);
  // Cheap pre-check: most outputs import no alias at all.
  const prefixes = aliases.map((alias) => alias.replace(/\*.*$/, ''));
  return (text, sourceFileName) =>
    prefixes.some((prefix) => text.includes(prefix))
      ? rewriteSpecifiers(text, sourceFileName, resolveAlias)
      : text;
}

function rewriteSpecifiers(
  text: string,
  sourceFileName: string,
  resolveAlias: PathAliasResolver,
): string {
  return text.replace(
    MODULE_SPECIFIER,
    (match, keyword: string, quote: string, specifier: string) => {
      if (specifier.startsWith('.')) {
        return match;
      }
      const resolved = resolveAlias(sourceFileName, specifier);
      return resolved && resolved !== specifier
        ? `${keyword}${quote}${resolved}${quote}`
        : match;
    },
  );
}

/** `getEmitModuleResolutionKind`, for the two kinds that need extensions. */
function usesNodeEsmResolution(options: NativeCompilerOptions): boolean {
  const moduleResolution = options.moduleResolution as number | undefined;
  if (moduleResolution !== undefined) {
    return (
      moduleResolution === MODULE_RESOLUTION_NODE16 ||
      moduleResolution === MODULE_RESOLUTION_NODENEXT
    );
  }
  const moduleKind = options.module as number | undefined;
  return (
    moduleKind !== undefined &&
    moduleKind >= MODULE_NODE16 &&
    moduleKind <= MODULE_NODENEXT
  );
}
