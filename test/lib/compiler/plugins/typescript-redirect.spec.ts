import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import * as nodeModule from 'module';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginsLoader } from '../../../../lib/compiler/plugins/plugins-loader.js';
import { withTypeScriptRedirect } from '../../../../lib/compiler/plugins/typescript-redirect.js';
import { CLI_ERRORS } from '../../../../lib/ui/index.js';

const hooks = vi.hoisted(() => ({ supported: true }));
vi.mock('module', async (importOriginal) => {
  const original = await importOriginal<typeof nodeModule>();
  return {
    ...original,
    get registerHooks() {
      return hooks.supported ? original.registerHooks : undefined;
    },
  };
});

const typescriptPath = createRequire(import.meta.url).resolve('typescript');
// The hooks themselves need Node.js 22.15, the CLI's own CI covers older ones.
const supported = typeof nodeModule.registerHooks === 'function';

describe('withTypeScriptRedirect', () => {
  const originalCwd = process.cwd();
  let dir: string;

  const install = (name: string, files: Record<string, string>) => {
    const root = join(dir, 'node_modules', name);
    mkdirSync(root, { recursive: true });
    for (const [file, text] of Object.entries(files)) {
      writeFileSync(join(root, file), text);
    }
  };

  beforeEach(() => {
    hooks.supported = true;
    dir = mkdtempSync(join(tmpdir(), 'nest-ts-redirect-'));
    process.chdir(dir);
    install('typescript', {
      'package.json': '{ "name": "typescript", "version": "7.1.2" }',
      'index.js': 'module.exports = { version: "7.1.2" };',
    });
    install('esm-plugin', {
      'package.json':
        '{ "name": "esm-plugin", "type": "module", "main": "index.js" }',
      'index.js':
        "import * as ts from 'typescript';\nimport { join } from 'path';\nexport const before = () => [typeof ts.createProgram, typeof join];",
    });
    install('cjs-plugin', {
      'package.json': '{ "name": "cjs-plugin", "main": "index.js" }',
      'index.js':
        "const ts = require('typescript');\nexports.before = () => [typeof ts.createProgram];",
    });
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it.runIf(supported)(
    'loads ESM and CommonJS plugins on the given TypeScript, and only them',
    () => {
      const { beforeHooks } = new PluginsLoader().load(
        ['esm-plugin', 'cjs-plugin'],
        {},
        typescriptPath,
      );

      expect(beforeHooks.map((hook) => hook())).toEqual([
        ['function', 'function'],
        ['function'],
      ]);
      const projectRequire = createRequire(join(dir, 'index.js'));
      expect(projectRequire('typescript').version).toBe('7.1.2');
    },
  );

  describe.runIf(supported)('with an object instead of a package', () => {
    const load = (name: string, code: string) => {
      install(name, {
        'package.json': `{ "name": "${name}", "type": "module", "main": "index.js" }`,
        'index.js': code,
      });
      return new PluginsLoader().load([name], {}, { factory: 1, isNode: 2 });
    };

    it('gives plugins its members as exports', () => {
      const { beforeHooks } = load(
        'object-plugin',
        "import * as ts from 'typescript';\nimport { factory } from 'typescript';\nexport const before = () => [factory, ts.isNode];",
      );
      expect(beforeHooks[0]()).toEqual([1, 2]);
    });

    it('rejects a plugin that uses a member it does not have', () => {
      expect(() =>
        load(
          'newer-plugin',
          "import * as ts from 'typescript';\nexport const before = () => { try { ts.isNewNode() } catch {} };",
        ),
      ).toThrow('"isNewNode"');
    });
  });

  it('leaves the resolution alone without a TypeScript to redirect to', () => {
    const { beforeHooks } = new PluginsLoader().load(['cjs-plugin']);

    expect(beforeHooks[0]()).toEqual(['undefined']);
  });

  it.runIf(supported)('lifts the redirect when a plugin fails to load', () => {
    expect(() =>
      withTypeScriptRedirect(typescriptPath, () => {
        throw new Error('broken plugin');
      }),
    ).toThrow('broken plugin');

    const projectRequire = createRequire(join(dir, 'index.js'));
    expect(projectRequire('typescript').version).toBe('7.1.2');
  });

  it('names the Node.js version it needs', () => {
    hooks.supported = false;
    const load = vi.fn();

    expect(() => withTypeScriptRedirect(typescriptPath, load)).toThrow(
      CLI_ERRORS.PLUGINS_REDIRECT_UNSUPPORTED(process.versions.node),
    );
    expect(load).not.toHaveBeenCalled();
  });
});
