import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rspack } from '@rspack/core';
import * as ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { rspackDefaultsFactory } from '../../../../lib/compiler/defaults/rspack-defaults.js';

const tempDirs: string[] = [];
const require = createRequire(import.meta.url);

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function buildEntry(
  source: string,
  tsOptions?: ts.CompilerOptions,
): Promise<any> {
  const dir = mkdtempSync(join(tmpdir(), 'nest-rspack-class-fields-'));
  tempDirs.push(dir);
  const sourceRoot = join(dir, 'src');
  mkdirSync(sourceRoot);
  writeFileSync(join(sourceRoot, 'main.ts'), source);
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
    false,
    tsOptions,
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
  return require(join(dir, 'dist', 'main.js'));
}

describe('rspackDefaultsFactory (class fields)', () => {
  const source = `
    const Field = () => (_target: object, _key: string) => {};
    class UpdateCatDto {
      @Field() name?: string;
      @Field() owner?: string;
    }
    const dto: UpdateCatDto = Object.assign(new UpdateCatDto(), { name: 'Tom' });
    export const cat = { name: 'Cat', owner: 'Kim', ...dto };
  `;

  it.each<[string, ts.CompilerOptions]>([
    ['the target is below ES2022', { target: ts.ScriptTarget.ES2021 }],
    [
      '"useDefineForClassFields" is false',
      { target: ts.ScriptTarget.ES2023, useDefineForClassFields: false },
    ],
  ])('leaves unset fields out of instances when %s', async (_, tsOptions) => {
    const { cat } = await buildEntry(source, tsOptions);

    expect(cat).toEqual({ name: 'Tom', owner: 'Kim' });
  });

  it.each<[string, ts.CompilerOptions | undefined]>([
    ['the target is ES2022 or later', { target: ts.ScriptTarget.ES2022 }],
    [
      '"useDefineForClassFields" is true',
      { target: ts.ScriptTarget.ES2021, useDefineForClassFields: true },
    ],
    ['there is no target', {}],
    ['there are no compiler options', undefined],
  ])('defines unset fields on instances when %s', async (_, tsOptions) => {
    const { cat } = await buildEntry(source, tsOptions);

    expect(cat).toStrictEqual({ name: 'Tom', owner: undefined });
  });
});
