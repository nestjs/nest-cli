import * as ts from 'typescript';
import type { NativeScannerModule } from '../../../../lib/compiler/interfaces/native-typescript.interface.js';

/** `typescript/ast` of TypeScript 7, played by the scanner of TypeScript 6. */
export const loadFakeScanner = (): NativeScannerModule => ({
  SyntaxKind: {
    ...(ts.SyntaxKind as unknown as Record<string, number>),
    EndOfFile: ts.SyntaxKind.EndOfFileToken,
  },
  createScanner: (skipTrivia, languageVariant, text) =>
    ts.createScanner(ts.ScriptTarget.Latest, skipTrivia, languageVariant, text),
});
