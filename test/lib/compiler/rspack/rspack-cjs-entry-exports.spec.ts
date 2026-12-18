import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rspack } from '@rspack/core';
import { ModuleKind } from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { rspackDefaultsFactory } from '../../../../lib/compiler/defaults/rspack-defaults.js';
import { MultiNestCompilerPlugins } from '../../../../lib/compiler/plugins/plugins-loader.js';

const tempDirs: string[] = [];
const require = createRequire(import.meta.url);

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function buildCjsEntry(
  source: string,
  dependencies: Record<string, string> = {},
  moduleMode: 'commonjs' | 'nodenext' = 'commonjs',
): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'nest-rspack-cjs-'));
  tempDirs.push(dir);
  const sourceRoot = join(dir, 'apps', 'admin', 'src');
  mkdirSync(sourceRoot, { recursive: true });
  writeFileSync(join(sourceRoot, 'main.ts'), source);
  for (const [name, contents] of Object.entries(dependencies)) {
    writeFileSync(join(sourceRoot, name), contents);
  }
  const tsconfigPath = join(dir, 'tsconfig.json');
  writeFileSync(
    tsconfigPath,
    JSON.stringify({ compilerOptions: { module: moduleMode } }),
  );

  const plugins: MultiNestCompilerPlugins = {
    beforeHooks: [],
    afterHooks: [],
    afterDeclarationsHooks: [],
    readonlyVisitors: [],
  };
  const config = rspackDefaultsFactory(
    sourceRoot,
    join('apps', 'admin', 'src'),
    'main',
    false,
    tsconfigPath,
    plugins,
    false,
    moduleMode === 'nodenext' ? { module: ModuleKind.NodeNext } : undefined,
  );
  config.output.path = join(dir, 'dist');
  config.plugins = [];

  await new Promise<void>((resolve, reject) => {
    rspack(config, (error, stats) => {
      if (error || !stats || stats.hasErrors()) {
        reject(
          error ??
            new Error(stats?.toString('errors-only') ?? 'No compilation stats'),
        );
      } else {
        resolve();
      }
    });
  });
  return join(dir, 'dist', 'apps', 'admin', 'src', 'main.js');
}

describe('rspackDefaultsFactory (CJS entry exports)', () => {
  it('preserves a named export in a CommonJS entry', async () => {
    const output = await buildCjsEntry('export const handler = () => "ready";');
    expect(require(output).handler()).toBe('ready');
  });

  it('keeps an entry with no exports loadable', async () => {
    const output = await buildCjsEntry(
      'const bootstrap = () => undefined; bootstrap();',
    );
    expect(require(output)).toEqual({});
  });

  it('transpiles .mts sources resolved from a .mjs import', async () => {
    const output = await buildCjsEntry(
      'export { value } from "./value.mjs";',
      { 'value.mts': 'export const value: string = "ready";' },
      'nodenext',
    );

    expect(require(output).value).toBe('ready');
  });
});
