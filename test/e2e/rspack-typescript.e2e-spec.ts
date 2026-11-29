import { execFileSync } from 'child_process';
import { mkdirSync } from 'fs';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createTempDir,
  npmInstall,
  readFileContent,
  removeTempDir,
  runNest,
  runNestRaw,
  writeFileContent,
} from './helpers.js';

describe('Rspack with the workspace TypeScript version (e2e)', () => {
  let root: string;
  let app: string;

  beforeEach(() => {
    root = createTempDir();
    app = join(root, 'app');
    mkdirSync(app);
    writeFileContent(join(app, 'package.json'), '{"private":true}');
    writeFileContent(
      join(app, 'nest-cli.json'),
      JSON.stringify({
        sourceRoot: 'src',
        compilerOptions: { builder: 'rspack', deleteOutDir: true },
      }),
    );
    writeFileContent(
      join(app, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { rootDir: 'src', outDir: 'dist', target: 'ES2022' },
        include: ['src'],
      }),
    );
    writeFileContent(
      join(app, 'src/main.ts'),
      "import { message } from './message';\nconsole.log(message);",
    );
    writeFileContent(
      join(app, 'src/message.ts'),
      "export const message: string = 'Rspack bundle executed';",
    );
  });

  afterEach(() => removeTempDir(root));

  it.each(['6.0.3', '7.1.0-beta'])(
    'builds a runnable bundle with TypeScript %s',
    (version) => {
      npmInstall(app, `typescript@${version}`);
      runNest('build', app);
      expect(
        execFileSync(process.execPath, [join(app, 'dist/main.js')], {
          cwd: app,
          encoding: 'utf8',
        }).trim(),
      ).toBe('Rspack bundle executed');
    },
  );

  it('rejects TypeScript 7.0 before cleaning the output directory', () => {
    npmInstall(app, 'typescript@7.0.2');
    const previousBuild = join(app, 'dist/main.js');
    writeFileContent(previousBuild, 'previous build');
    const { exitCode, stderr } = runNestRaw('build', app);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('The installed TypeScript version (7.0.2)');
    expect(readFileContent(previousBuild)).toBe('previous build');
  });
});
