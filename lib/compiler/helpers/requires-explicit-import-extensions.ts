import type * as ts from 'typescript';

/**
 * Values of `ModuleKind` and `ModuleResolutionKind`. They are the same in
 * every TypeScript, and written out so that this works without loading one.
 */
const MODULE_NODE16 = 100;
const MODULE_NODENEXT = 199;
const MODULE_RESOLUTION_NODE16 = 3;
const MODULE_RESOLUTION_NODENEXT = 99;

/**
 * Returns `true` when the consuming project uses an ESM-style module
 * resolution strategy (`node16` / `nodenext`). Under those resolution
 * modes, dynamic `import()` specifiers MUST include the file extension
 * (typically `.js`) for the runtime resolver to find the module. Without
 * the extension, executing the generated metadata file fails with
 * `ERR_MODULE_NOT_FOUND`, and TypeScript reports a diagnostic.
 *
 * The resolution strategy is the one the compiler uses, so a tsconfig that
 * sets `module: nodenext` and omits `moduleResolution` counts as NodeNext.
 */
export function requiresExplicitImportExtensions({
  module,
  moduleResolution,
}: Pick<ts.CompilerOptions, 'module' | 'moduleResolution'>): boolean {
  if (moduleResolution !== undefined) {
    return (
      moduleResolution === MODULE_RESOLUTION_NODE16 ||
      moduleResolution === MODULE_RESOLUTION_NODENEXT
    );
  }
  return (
    module !== undefined && module >= MODULE_NODE16 && module <= MODULE_NODENEXT
  );
}
