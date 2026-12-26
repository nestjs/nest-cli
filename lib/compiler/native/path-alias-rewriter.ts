import {
  createPathAliasResolver,
  PathAliasResolver,
} from '../hooks/tsconfig-paths.hook.js';
import {
  NativeCompilerOptions,
  NativeScannerModule,
} from '../interfaces/native-typescript.interface.js';

// Enum values the native compiler shares with the classic one.
const MODULE_RESOLUTION_NODE16 = 3;
const MODULE_RESOLUTION_NODENEXT = 99;
const MODULE_NODE16 = 100;
const MODULE_NODENEXT = 199;
const JSX_PRESERVE = 1;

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
 * accepts no transformers. It copies module specifiers from the source
 * unchanged, which makes rewriting its output equivalent to the classic
 * transformer. Returns `undefined` when the program has no aliases, so callers
 * can skip the pass.
 */
export function createPathAliasRewriter(
  options: NativeCompilerOptions,
  loadScanner: () => NativeScannerModule,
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
      ? rewriteSpecifiers(text, loadScanner(), (specifier) =>
          resolveAlias(sourceFileName, specifier),
        )
      : text;
}

function rewriteSpecifiers(
  text: string,
  scannerModule: NativeScannerModule,
  resolveAlias: (specifier: string) => string | undefined,
): string {
  let result = '';
  let end = 0;
  for (const specifier of findSpecifiers(text, scannerModule)) {
    if (specifier.text.startsWith('.')) {
      continue;
    }
    const resolved = resolveAlias(specifier.text);
    if (!resolved || resolved === specifier.text) {
      continue;
    }
    // Without the quotes, which stay as they are.
    result += text.slice(end, specifier.start + 1) + resolved;
    end = specifier.end - 1;
  }
  return result + text.slice(end);
}

/**
 * Finds the module specifiers in emitted JavaScript or declarations:
 * `from "x"` (imports and re-exports), `import "x"` (side effects),
 * `import("x")` (dynamic imports and `import()` types) and `require("x")`
 * (CommonJS). Reads tokens, as strings and comments can contain the same text.
 */
function* findSpecifiers(
  text: string,
  { createScanner, SyntaxKind }: NativeScannerModule,
): Generator<{ text: string; start: number; end: number }> {
  const scanner = createScanner(/* skipTrivia */ true, undefined, text);
  /** Braces open inside each `${}` that is open. */
  const templates: number[] = [];
  let previous: number = SyntaxKind.Unknown;
  let beforePrevious = previous;
  let opensImport = false;

  for (;;) {
    let token = scanner.scan();
    if (token === SyntaxKind.EndOfFile) {
      return;
    }
    if (
      (token === SyntaxKind.SlashToken ||
        token === SyntaxKind.SlashEqualsToken) &&
      !endsOperand(previous, SyntaxKind)
    ) {
      token = scanner.reScanSlashToken();
    } else if (token === SyntaxKind.OpenBraceToken && templates.length > 0) {
      templates[templates.length - 1]++;
    } else if (token === SyntaxKind.CloseBraceToken && templates.length > 0) {
      if (templates[templates.length - 1] > 0) {
        templates[templates.length - 1]--;
      } else {
        token = scanner.reScanTemplateToken(false);
        if (token !== SyntaxKind.TemplateMiddle) {
          templates.pop();
        }
      }
    }
    if (scanner.isUnterminated()) {
      // Not a string after all, but a quote in JSX text or in a regular
      // expression that was taken for a division: go on right after it.
      scanner.resetTokenState(scanner.getTokenStart() + 1);
      continue;
    }
    if (token === SyntaxKind.TemplateHead) {
      templates.push(0);
    }

    const isSpecifier =
      token === SyntaxKind.StringLiteral
        ? opensImport ||
          previous === SyntaxKind.FromKeyword ||
          previous === SyntaxKind.ImportKeyword
        : token === SyntaxKind.NoSubstitutionTemplateLiteral && opensImport;
    if (isSpecifier) {
      yield {
        text: scanner.getTokenValue(),
        start: scanner.getTokenStart(),
        end: scanner.getTokenEnd(),
      };
    }
    opensImport =
      token === SyntaxKind.OpenParenToken &&
      (previous === SyntaxKind.ImportKeyword ||
        (previous === SyntaxKind.RequireKeyword &&
          beforePrevious !== SyntaxKind.DotToken));
    beforePrevious = previous;
    previous = token;
  }
}

/** Whether a slash after the token divides, rather than starts a RegExp. */
function endsOperand(
  token: number,
  SyntaxKind: NativeScannerModule['SyntaxKind'],
): boolean {
  switch (token) {
    case SyntaxKind.CloseParenToken:
    case SyntaxKind.CloseBracketToken:
    case SyntaxKind.CloseBraceToken:
    case SyntaxKind.PlusPlusToken:
    case SyntaxKind.MinusMinusToken:
    case SyntaxKind.NumericLiteral:
    case SyntaxKind.BigIntLiteral:
    case SyntaxKind.StringLiteral:
    case SyntaxKind.RegularExpressionLiteral:
    case SyntaxKind.NoSubstitutionTemplateLiteral:
    case SyntaxKind.TemplateTail:
    case SyntaxKind.ThisKeyword:
    case SyntaxKind.SuperKeyword:
    case SyntaxKind.NullKeyword:
    case SyntaxKind.TrueKeyword:
    case SyntaxKind.FalseKeyword:
      return true;
    default:
      // An identifier, or a word such as "type" that can be one.
      return (
        token === SyntaxKind.Identifier ||
        (token > SyntaxKind.LastReservedWord && token <= SyntaxKind.LastKeyword)
      );
  }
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
