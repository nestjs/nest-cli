import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rspack } from '@rspack/core';
import { afterEach, describe, expect, it } from 'vitest';
import { rspackDefaultsFactory } from '../../../../lib/compiler/defaults/rspack-defaults.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function buildEsmEntry(source: string): Promise<string> {
  const dir = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'nest-rspack-esm-')),
  );
  tempDirs.push(dir);
  const sourceRoot = join(dir, 'src');
  mkdirSync(sourceRoot);
  writeFileSync(join(sourceRoot, 'main.ts'), source);
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }');
  const tsconfigPath = join(dir, 'tsconfig.json');
  writeFileSync(tsconfigPath, '{}');

  const config = rspackDefaultsFactory(
    sourceRoot,
    '',
    'main',
    false,
    tsconfigPath,
    {
      beforeHooks: [],
      afterHooks: [],
      afterDeclarationsHooks: [],
      readonlyVisitors: [],
    },
    true,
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
  return join(dir, 'dist', 'main.js');
}

describe('rspackDefaultsFactory (ESM import.meta)', () => {
  it('leaves the location of the module to Node.js', async () => {
    const output = await buildEsmEntry(
      `const { url, filename, resolve } = import.meta;
      console.log(JSON.stringify([url, filename, resolve('node:fs')]));`,
    );

    expect(
      JSON.parse(
        execFileSync(process.execPath, [output], { encoding: 'utf8' }),
      ),
    ).toEqual([pathToFileURL(output).href, output, 'node:fs']);
  });
});
