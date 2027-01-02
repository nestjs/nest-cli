import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPathAliasRewriter } from '../../../../lib/compiler/native/path-alias-rewriter.js';
import { loadFakeScanner } from './fake-scanner.js';

const NODENEXT_MODULE = 199;
const NODENEXT_RESOLUTION = 99;
const BUNDLER_RESOLUTION = 100;

describe('createPathAliasRewriter (native compiler, "paths")', () => {
  let dir: string;
  let source: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nest-path-alias-'));
    mkdirSync(join(dir, 'libs/common/src'), { recursive: true });
    writeFileSync(join(dir, 'libs/common/src/index.ts'), 'export {};');
    writeFileSync(join(dir, 'libs/common/src/shared.ts'), 'export {};');
    source = join(dir, 'apps/api/src/main.ts');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const rewriterFor = (options: Record<string, unknown> = {}) =>
    createPathAliasRewriter(
      {
        paths: {
          '@app/common': ['libs/common/src'],
          '@app/common/*': ['libs/common/src/*'],
        },
        pathsBasePath: dir,
        ...options,
      },
      loadFakeScanner,
    )!;

  it('returns nothing when the program has no aliases', () => {
    expect(createPathAliasRewriter({}, loadFakeScanner)).toBeUndefined();
    expect(
      createPathAliasRewriter({ paths: {} }, loadFakeScanner),
    ).toBeUndefined();
  });

  it('rewrites every place a module specifier is emitted (CommonJS)', () => {
    const rewrite = rewriterFor();
    const text = [
      'const a = require("@app/common");',
      "const b = require('@app/common/shared');",
      'const c = () => import("@app/common");',
      'export { x } from "@app/common";',
      'export * from "@app/common/shared";',
      'import "@app/common";',
      'export declare const d: typeof import("@app/common");',
    ].join('\n');

    expect(rewrite(text, source)).toBe(
      [
        'const a = require("../../../libs/common/src");',
        "const b = require('../../../libs/common/src/shared');",
        'const c = () => import("../../../libs/common/src");',
        'export { x } from "../../../libs/common/src";',
        'export * from "../../../libs/common/src/shared";',
        'import "../../../libs/common/src";',
        'export declare const d: typeof import("../../../libs/common/src");',
      ].join('\n'),
    );
  });

  it('rewrites a dynamic import with a comment or a template literal', () => {
    const text = [
      'import(/* webpackChunkName: "common" */ "@app/common");',
      'require(/* a */ /* b */ "@app/common/shared");',
      'import(`@app/common`, { with: {} });',
    ].join('\n');

    expect(rewriterFor()(text, source)).toBe(
      [
        'import(/* webpackChunkName: "common" */ "../../../libs/common/src");',
        'require(/* a */ /* b */ "../../../libs/common/src/shared");',
        'import(`../../../libs/common/src`, { with: {} });',
      ].join('\n'),
    );
  });

  it.each([
    `const a = "import { b } from '@app/common';";`,
    `const a = 'require("@app/common")';`,
    'const a = `\nimport { b } from "@app/common";\n`;',
    'const a = `${{ b: `}` }.b} from "@app/common"`;',
    '// from "@app/common"',
    '/* import("@app/common") */',
    'log("from", "@app/common");',
    'jest.require("@app/common");',
  ])('leaves text that only looks like an import alone: %s', (text) => {
    expect(rewriterFor()(text, source)).toBe(text);
  });

  it.each([
    ['a regular expression', `const a = /["'\`]/g;`],
    ['a regular expression after ")"', 'if (a) /`/.test(b);'],
    ['a division', 'const a = b / c; const d = e.type / 2;'],
    ['a template with braces', 'const a = `${() => { return `}`; }}`;'],
    ['preserved JSX', `const a = <p>Don't {b}</p>;`],
  ])('finds an import after %s', (_, code) => {
    expect(rewriterFor()(`${code}\nimport("@app/common");`, source)).toBe(
      `${code}\nimport("../../../libs/common/src");`,
    );
  });

  it('names the emitted file under Node16/NodeNext resolution (ESM)', () => {
    const rewrite = rewriterFor({
      module: NODENEXT_MODULE,
      moduleResolution: NODENEXT_RESOLUTION,
    });

    expect(
      rewrite(
        'import { a } from "@app/common";\nimport { b } from "@app/common/shared.js";',
        source,
      ),
    ).toBe(
      'import { a } from "../../../libs/common/src/index.js";\nimport { b } from "../../../libs/common/src/shared.js";',
    );
  });

  it('derives the resolution from "module" when "moduleResolution" is unset', () => {
    const esm = rewriterFor({ module: NODENEXT_MODULE });
    const bundler = rewriterFor({
      module: NODENEXT_MODULE,
      moduleResolution: BUNDLER_RESOLUTION,
    });

    expect(esm('import "@app/common";', source)).toBe(
      'import "../../../libs/common/src/index.js";',
    );
    expect(bundler('import "@app/common";', source)).toBe(
      'import "../../../libs/common/src";',
    );
  });

  it('leaves relative imports, packages and unknown aliases alone', () => {
    const rewrite = rewriterFor();
    const text = [
      'import "./local";',
      'import "@nestjs/core";',
      'import "@app/unknown";',
      'const s = "from @app/common is just text";',
    ].join('\n');

    expect(rewrite(text, source)).toBe(text);
  });
});
