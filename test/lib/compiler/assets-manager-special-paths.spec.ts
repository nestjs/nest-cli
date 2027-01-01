import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetsManager } from '../../../lib/compiler/assets-manager.js';
import { Configuration } from '../../../lib/configuration/index.js';

describe('AssetsManager with special characters in project path', () => {
  let tempRoot: string;
  let projectDir: string;
  let outDir: string;
  let assetsManager: AssetsManager;

  const createConfig = (
    compilerOptions: Record<string, unknown>,
    projects: Record<string, unknown> = {},
  ): Required<Configuration> =>
    ({
      sourceRoot: 'src',
      compilerOptions,
      projects,
    }) as Required<Configuration>;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'nest-assets-special-'));
    projectDir = join(tempRoot, '[client] app');
    outDir = join(projectDir, 'dist');
    mkdirSync(join(projectDir, 'src'), { recursive: true });
    vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
    assetsManager = new AssetsManager();
  });

  afterEach(async () => {
    await assetsManager.closeWatchers();
    vi.restoreAllMocks();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('copies "**/*.hbs" assets while respecting exclude', () => {
    mkdirSync(join(projectDir, 'src/mail'), { recursive: true });
    mkdirSync(join(projectDir, 'src/drafts'), { recursive: true });
    writeFileSync(join(projectDir, 'src/mail/welcome.hbs'), 'welcome');
    writeFileSync(join(projectDir, 'src/drafts/wip.hbs'), 'wip');
    writeFileSync(join(projectDir, 'src/app.ts'), 'export {};');

    const config = createConfig({
      assets: [{ include: '**/*.hbs', exclude: 'drafts/**' }],
    });

    assetsManager.copyAssets(config, undefined, outDir, false);

    expect(existsSync(join(outDir, 'mail/welcome.hbs'))).toBe(true);
    expect(existsSync(join(outDir, 'drafts/wip.hbs'))).toBe(false);
    expect(existsSync(join(outDir, 'app.ts'))).toBe(false);
  });

  it('copies an asset entry that names a folder', () => {
    mkdirSync(join(projectDir, 'src/public/nested'), { recursive: true });
    writeFileSync(join(projectDir, 'src/public/logo.txt'), 'logo');
    writeFileSync(join(projectDir, 'src/public/nested/icon.svg'), '<svg/>');

    const config = createConfig({
      assets: ['public'],
    });

    assetsManager.copyAssets(config, undefined, outDir, false);

    expect(existsSync(join(outDir, 'public/logo.txt'))).toBe(true);
    expect(existsSync(join(outDir, 'public/nested/icon.svg'))).toBe(true);
  });

  it('copies library assets via includeLibraryAssets', () => {
    mkdirSync(join(projectDir, 'libs/shared/src/graphql'), {
      recursive: true,
    });
    writeFileSync(
      join(projectDir, 'libs/shared/src/graphql/schema.graphql'),
      'type Query { ok: Boolean }',
    );
    writeFileSync(
      join(projectDir, 'libs/shared/src/graphql/schema.test.graphql'),
      'type Query { test: Boolean }',
    );

    const config = createConfig(
      {
        includeLibraryAssets: ['shared'],
      },
      {
        shared: {
          type: 'library',
          root: 'libs/shared',
          sourceRoot: 'libs/shared/src',
          compilerOptions: {
            assets: [{ include: '**/*.graphql', exclude: '**/*.test.graphql' }],
          },
        },
      },
    );

    assetsManager.copyAssets(config, undefined, outDir, false);

    expect(existsSync(join(outDir, 'graphql/schema.graphql'))).toBe(true);
    expect(existsSync(join(outDir, 'graphql/schema.test.graphql'))).toBe(false);
  });

  it('copies assets in watch mode', async () => {
    mkdirSync(join(projectDir, 'src/templates'), { recursive: true });
    mkdirSync(join(projectDir, 'src/drafts'), { recursive: true });
    writeFileSync(join(projectDir, 'src/templates/hello.hbs'), 'hello');
    writeFileSync(join(projectDir, 'src/drafts/ignored.hbs'), 'ignored');
    writeFileSync(join(projectDir, 'src/app.ts'), 'export {};');

    const config = createConfig({
      watchAssets: true,
      assets: [{ include: '**/*.hbs', exclude: 'drafts/**' }],
    });

    assetsManager.copyAssets(config, undefined, outDir, false);
    await assetsManager.closeWatchers();

    expect(existsSync(join(outDir, 'templates/hello.hbs'))).toBe(true);
    expect(existsSync(join(outDir, 'drafts/ignored.hbs'))).toBe(false);
    expect(existsSync(join(outDir, 'app.ts'))).toBe(false);
  });

  it('watches the source root for an escaped file name that is missing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = createConfig({
      watchAssets: true,
      assets: ['report[(]draft[)].hbs'],
    });

    assetsManager.copyAssets(config, undefined, outDir, false);

    expect(warn).not.toHaveBeenCalled();
  });
});
