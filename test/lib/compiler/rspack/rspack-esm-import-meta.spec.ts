import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rspack } from '@rspack/core';
import { afterEach, describe, expect, it } from 'vitest';
import { rspackDefaultsFactory } from '../../../../lib/compiler/defaults/rspack-defaults.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function buildEsmEntry(
  source: string,
  files: Record<string, string> = {},
): Promise<string> {
  const dir = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'nest-rspack-esm-')),
  );
  tempDirs.push(dir);
  const sourceRoot = join(dir, 'src');
  mkdirSync(sourceRoot);
  writeFileSync(join(sourceRoot, 'main.ts'), source);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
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

  it('copies the file of a URL, but not a folder or a missing file', async () => {
    const output = await buildEsmEntry(
      `console.log(JSON.stringify([
        new URL('./logo.svg', import.meta.url),
        new URL('.', import.meta.url),
        new URL('../drizzle', import.meta.url),
        new URL('../missing.json', import.meta.url),
      ]));`,
      {
        'src/logo.svg': '<svg />',
        'drizzle/0000.sql': 'SELECT 1',
      },
    );
    const dist = dirname(output);

    const [logo, folder, ...others] = JSON.parse(
      execFileSync(process.execPath, [output], { encoding: 'utf8' }),
    );
    expect(dirname(fileURLToPath(logo))).toBe(dist);
    expect(readFileSync(new URL(logo), 'utf8')).toBe('<svg />');
    expect(folder).toBe(pathToFileURL(join(dist, '/')).href);
    expect(others).toEqual(
      ['drizzle', 'missing.json'].map(
        (path) => pathToFileURL(join(dist, '..', path)).href,
      ),
    );
    expect(readdirSync(dist)).toHaveLength(2);
  });

  it('still fails on an import that does not exist', async () => {
    await expect(buildEsmEntry(`import './missing.js';`)).rejects.toThrow(
      "Can't resolve './missing.js'",
    );
  });
});
