import type { SourcePiece } from './source-edits.js';

const BASE64 =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const INLINE_MAP =
  /(\/\/# sourceMappingURL=data:application\/json;(?:charset=utf-8;)?base64,)([A-Za-z0-9+/=]+)/;

/**
 * Makes a source map of an edited source point at the original one, and
 * drops the mappings of generated code.
 */
export function remapSourceMap(
  sourceMap: string,
  original: string,
  edited: string,
  pieces: readonly SourcePiece[],
): string {
  const map = JSON.parse(sourceMap);
  const toOriginal = createPositionMapper(original, pieces);
  const editedLines = getLineStarts(edited);
  const originalLines = getLineStarts(original);

  // Source, line, column and name are relative to the previous segment, and
  // the generated column to the previous segment on the same line.
  const read = [0, 0, 0, 0, 0];
  const written = [0, 0, 0, 0, 0];
  map.mappings = (map.mappings as string)
    .split(';')
    .map((line) => {
      read[0] = written[0] = 0;
      const segments: string[] = [];
      for (const segment of line ? line.split(',') : []) {
        const fields = decode(segment).map(
          (value, index) => (read[index] += value),
        );
        if (fields.length < 4) {
          continue;
        }
        const position = toOriginal(editedLines[fields[2]] + fields[3]);
        if (position === undefined) {
          continue;
        }
        fields[2] = findLine(originalLines, position);
        fields[3] = position - originalLines[fields[2]];
        segments.push(
          fields
            .map((value, index) => {
              const delta = value - written[index];
              written[index] = value;
              return encode(delta);
            })
            .join(''),
        );
      }
      return segments.join(',');
    })
    .join(';');
  if (map.sourcesContent) {
    map.sourcesContent = [original];
  }
  return JSON.stringify(map);
}

/** The same for JavaScript with an `inlineSourceMap`. */
export function remapInlineSourceMap(
  code: string,
  ...args: [original: string, edited: string, pieces: readonly SourcePiece[]]
): string {
  return code.replace(INLINE_MAP, (_, prefix: string, encoded: string) => {
    const map = Buffer.from(encoded, 'base64').toString('utf8');
    return (
      prefix + Buffer.from(remapSourceMap(map, ...args)).toString('base64')
    );
  });
}

function createPositionMapper(
  original: string,
  pieces: readonly SourcePiece[],
): (position: number) => number | undefined {
  const ranges: Array<{ from: number; to: number; start: number }> = [];
  let offset = 0;
  let afterGenerated = false;
  pieces.forEach((piece, index) => {
    if (typeof piece === 'string') {
      offset += piece.length;
      afterGenerated = true;
      return;
    }
    // Where generated code starts or ends, the position is also one next to
    // it in the source. If that is white space, it belongs to the generated
    // code.
    const skipped =
      afterGenerated && /\s/.test(original[piece.start] ?? '') ? 1 : 0;
    const length = piece.end - piece.start;
    const excluded =
      typeof pieces[index + 1] === 'string' &&
      /\s/.test(original[piece.end - 1] ?? '')
        ? 1
        : 0;
    ranges.push({
      from: offset + skipped,
      to: offset + length - excluded,
      start: piece.start + skipped,
    });
    offset += length;
    afterGenerated = false;
  });
  return (position) => {
    let low = 0;
    let high = ranges.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const { from, to, start } = ranges[middle];
      if (position < from) {
        high = middle - 1;
      } else if (position > to) {
        low = middle + 1;
      } else {
        return start + position - from;
      }
    }
    return undefined;
  };
}

function getLineStarts(text: string): number[] {
  const starts = [0];
  for (const { index, 0: lineBreak } of text.matchAll(
    /\r\n|[\n\r\u2028\u2029]/g,
  )) {
    starts.push(index + lineBreak.length);
  }
  return starts;
}

function findLine(starts: number[], position: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= position) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
}

function decode(segment: string): number[] {
  const values: number[] = [];
  let value = 0;
  let shift = 0;
  for (const char of segment) {
    const digit = BASE64.indexOf(char);
    value |= (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
      continue;
    }
    values.push(value & 1 ? -(value >>> 1) : value >>> 1);
    value = shift = 0;
  }
  return values;
}

function encode(value: number): string {
  let rest = value < 0 ? (-value << 1) | 1 : value << 1;
  let text = '';
  do {
    let digit = rest & 31;
    rest >>>= 5;
    if (rest > 0) {
      digit |= 32;
    }
    text += BASE64[digit];
  } while (rest > 0);
  return text;
}
