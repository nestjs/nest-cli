import { createUnsupportedError } from './classic-typescript.js';

/**
 * Turns the syntax tree a plugin returns into an edited copy of the source.
 *
 * TypeScript 7 emits source text, not a tree. The plugins only add to a file
 * (imports, decorators, a static method), so everything else is taken from
 * the original text, and just the added nodes are printed.
 */

/** Generated text, or a range of the original source. */
export type SourcePiece = string | SourceRange;

export interface SourceRange {
  start: number;
  end: number;
}

interface Edit extends SourceRange {
  pieces: SourcePiece[];
}

export function toText(pieces: readonly SourcePiece[], original: string) {
  return pieces
    .map((piece) =>
      typeof piece === 'string'
        ? piece
        : original.slice(piece.start, piece.end),
    )
    .join('');
}

/** What a plugin may replace in a node; any other change is an error. */
const EDITABLE = [
  'statements',
  'modifiers',
  'members',
  'expression',
  'arguments',
] as const;
type EditableProperty = (typeof EDITABLE)[number];

const SEPARATORS: Record<EditableProperty, string> = {
  statements: '\n',
  members: '\n',
  modifiers: ' ',
  arguments: ', ',
  expression: '',
};

export class SourceEditor {
  /** Imports the plugin has added, by their text. */
  private readonly imports = new Map<string, { name: string; from: string }>();

  constructor(private readonly ast: any) {}

  /** The edited source of a file a plugin has transformed. */
  public getPieces(sourceFile: any): SourcePiece[] {
    const original = this.ast.getOriginalNode(sourceFile);
    this.imports.clear();
    const pieces = applyEdits(
      { start: 0, end: original.text.length },
      this.getEdits(sourceFile, original),
    );
    return this.keepUnusedImports(pieces);
  }

  /**
   * TypeScript removes an import whose name is not used. Plugins also add
   * imports just to have a file loaded, so write those without a name.
   */
  private keepUnusedImports(pieces: SourcePiece[]): SourcePiece[] {
    const code = pieces
      .filter((piece) => typeof piece === 'string' && !this.imports.has(piece))
      .join('\n');
    return pieces.map((piece) => {
      const added = typeof piece === 'string' && this.imports.get(piece);
      return added && !new RegExp(`\\b${added.name}\\b`).test(code)
        ? `import ${quote(added.from)};`
        : piece;
    });
  }

  private render(node: any): SourcePiece[] {
    const original = this.ast.getOriginalNode(node);
    if (original !== node) {
      return applyEdits(
        { start: original.getStart(), end: original.end },
        this.getEdits(node, original),
      );
    }
    return isParsed(node)
      ? [{ start: node.getStart(), end: node.end }]
      : this.print(node);
  }

  private getEdits(node: any, original: any): Edit[] {
    if (node === original) {
      return [];
    }
    const edited = EDITABLE.filter((key) => node[key] !== original[key]);
    if (edited.length > 0) {
      return edited.flatMap((key) =>
        key === 'expression'
          ? this.replaceNode(node[key], original[key])
          : this.getListEdits(key, node[key] ?? [], original),
      );
    }
    // A node around an edited one, such as the block a class is declared in.
    const children = getChildren(node);
    const originals = getChildren(original);
    if (children.length !== originals.length) {
      throw this.unsupported(original);
    }
    return children.flatMap((child, index) =>
      this.replaceNode(child, originals[index]),
    );
  }

  private replaceNode(node: any, original: any): Edit[] {
    if (node === original) {
      return [];
    }
    if (this.ast.getOriginalNode(node) === original) {
      return this.getEdits(node, original);
    }
    return [
      {
        start: original.getStart(),
        end: original.end,
        pieces: this.render(node),
      },
    ];
  }

  private getListEdits(
    key: EditableProperty,
    nodes: readonly any[],
    owner: any,
  ): Edit[] {
    const separator = SEPARATORS[key];
    const originals: any[] = [...(owner[key] ?? [])];
    const indexes = [...nodes].map((node) =>
      originals.indexOf(this.ast.getOriginalNode(node)),
    );
    const kept = indexes.filter((index) => index >= 0);
    if (
      kept.length !== originals.length ||
      kept.some((index, position) => index !== position)
    ) {
      // Something was moved or removed: write the whole list again.
      return [
        {
          start: originals[0].getStart(),
          end: originals.at(-1).end,
          pieces: this.renderList(nodes, separator),
        },
      ];
    }

    const edits: Edit[] = [];
    let added: any[] = [];
    [...nodes].forEach((node, position) => {
      const original = originals[indexes[position]];
      if (!original) {
        added.push(node);
        return;
      }
      if (added.length > 0) {
        const start =
          key === 'statements' && indexes[position] === 0
            ? this.getFirstStatementStart(owner)
            : original.getStart();
        const pieces = [...this.renderList(added, separator), separator];
        edits.push({ start, end: start, pieces });
        added = [];
      }
      edits.push(...this.getEdits(node, original));
    });
    if (added.length > 0) {
      const start = getListEnd(key, owner, originals);
      const pieces = this.renderList(added, separator);
      if (key === 'members') {
        // On lines of its own: the last member may end without a semicolon.
        pieces.unshift('\n');
        pieces.push('\n');
      } else if (key === 'modifiers' && originals.length === 0) {
        pieces.push(separator);
      } else if (originals.length > 0) {
        pieces.unshift(separator);
      }
      edits.push({ start, end: start, pieces });
    }
    return edits;
  }

  /**
   * Where imports are added: after a "#!" line and the comment at the top of
   * the file, but before a comment that belongs to the first statement.
   */
  private getFirstStatementStart(sourceFile: any): number {
    const { text } = sourceFile;
    const start = sourceFile.statements[0].getStart();
    const shebang = /^#!.*\r?\n?/.exec(text)?.[0].length ?? 0;
    const comments = this.ast.getLeadingCommentRanges(text, 0) ?? [];
    let end = shebang;
    for (const comment of comments) {
      if (end !== shebang && hasBlankLine(text.slice(end, comment.pos))) {
        break;
      }
      end = comment.end;
    }
    if (end === shebang || !hasBlankLine(text.slice(end, start))) {
      return shebang;
    }
    // On the line after the comment, which may be a "//" one.
    return text.indexOf('\n', end) + 1;
  }

  private renderList(nodes: readonly any[], separator: string): SourcePiece[] {
    return [...nodes].flatMap((node, index) =>
      index > 0 ? [separator, ...this.render(node)] : this.render(node),
    );
  }

  /** Prints a node a plugin has created. */
  private print(node: any): SourcePiece[] {
    const { SyntaxKind, tokenToString } = this.ast;
    const list = (nodes: any[] | undefined, separator = ', ') =>
      this.renderList(nodes ?? [], separator);
    const modifiers = (nodes: any[] | undefined) =>
      nodes?.length ? [...list(nodes, ' '), ' '] : [];

    switch (node.kind) {
      // Plugins also put whole expressions in an identifier.
      case SyntaxKind.Identifier:
      case SyntaxKind.NumericLiteral:
        return [node.text];
      case SyntaxKind.StringLiteral:
        return [quote(node.text)];
      case SyntaxKind.PropertyAssignment:
        return [
          ...this.render(node.name),
          ': ',
          ...this.render(node.initializer),
        ];
      case SyntaxKind.SpreadAssignment:
        return ['...', ...this.render(node.expression)];
      case SyntaxKind.ObjectLiteralExpression:
        return node.properties.length > 0
          ? ['{ ', ...list(node.properties), ' }']
          : ['{}'];
      case SyntaxKind.ArrayLiteralExpression:
        return ['[', ...list(node.elements), ']'];
      case SyntaxKind.ParenthesizedExpression:
        return ['(', ...this.render(node.expression), ')'];
      case SyntaxKind.PrefixUnaryExpression:
        return [tokenToString(node.operator), ...this.render(node.operand)];
      case SyntaxKind.PropertyAccessExpression:
        return [
          ...this.render(node.expression),
          '.',
          ...this.render(node.name),
        ];
      case SyntaxKind.CallExpression:
        return [
          ...this.render(node.expression),
          '(',
          ...list(node.arguments),
          ')',
        ];
      case SyntaxKind.ArrowFunction:
        return [
          '(',
          ...list(node.parameters),
          ') => ',
          ...(node.body.kind === SyntaxKind.ObjectLiteralExpression
            ? ['(', ...this.render(node.body), ')']
            : this.render(node.body)),
        ];
      case SyntaxKind.Decorator:
        return ['@', ...this.render(node.expression)];
      case SyntaxKind.MethodDeclaration:
        return [
          ...modifiers(node.modifiers),
          ...this.render(node.name),
          '(',
          ...list(node.parameters),
          ') ',
          ...this.render(node.body),
        ];
      case SyntaxKind.Block:
        return ['{\n', ...list(node.statements, '\n'), '\n}'];
      case SyntaxKind.ReturnStatement:
        return ['return ', ...this.render(node.expression), ';'];
      case SyntaxKind.ImportDeclaration:
        return this.printImport(
          node.importClause.namedBindings,
          node.moduleSpecifier,
          (name, from) => `import * as ${name} from ${from};`,
        );
      case SyntaxKind.ImportEqualsDeclaration:
        return this.printImport(
          node,
          node.moduleReference.expression,
          (name, from) => `import ${name} = require(${from});`,
        );
    }
    const token = tokenToString(node.kind);
    if (!token) {
      throw this.unsupported(node);
    }
    return [token];
  }

  private printImport(
    declaration: any,
    { text: from }: { text: string },
    format: (name: string, from: string) => string,
  ): SourcePiece[] {
    if (!declaration?.name) {
      throw this.unsupported(declaration);
    }
    const name: string = declaration.name.text;
    const text = format(name, quote(from));
    this.imports.set(text, { name, from });
    return [text];
  }

  private unsupported(node: any): Error {
    return createUnsupportedError(this.ast.SyntaxKind[node?.kind]);
  }
}

function isParsed(node: any): boolean {
  return node.pos >= 0;
}

function getChildren(node: any): any[] {
  const children: any[] = [];
  node.forEachChild((child: any) => {
    children.push(child);
  });
  return children;
}

function getListEnd(
  key: EditableProperty,
  owner: any,
  originals: any[],
): number {
  if (key === 'members') {
    // The closing brace, past any comment after the last member.
    return owner.end - 1;
  }
  if (key === 'modifiers' && originals.length === 0) {
    return owner.getStart();
  }
  return originals.length > 0 ? originals.at(-1).end : owner[key].pos;
}

function applyEdits(range: SourceRange, edits: Edit[]): SourcePiece[] {
  const pieces: SourcePiece[] = [];
  let position = range.start;
  for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
    if (edit.start > position) {
      pieces.push({ start: position, end: edit.start });
    }
    pieces.push(...edit.pieces);
    position = edit.end;
  }
  if (range.end > position) {
    pieces.push({ start: position, end: range.end });
  }
  return pieces;
}

function hasBlankLine(text: string): boolean {
  return /\n[^\S\n]*\n/.test(text);
}

/** As TypeScript 6 prints a created string: ASCII only. */
function quote(text: string): string {
  return JSON.stringify(text).replace(
    /[\u007f-￿]/g,
    (char) =>
      `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
  );
}
