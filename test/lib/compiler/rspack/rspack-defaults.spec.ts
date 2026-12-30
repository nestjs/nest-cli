import { describe, it, expect, vi } from 'vitest';
import { createRequire as realCreateRequire } from 'module';
import * as ts from 'typescript';
import { rspackDefaultsFactory } from '../../../../lib/compiler/defaults/rspack-defaults.js';
import { MultiNestCompilerPlugins } from '../../../../lib/compiler/plugins/plugins-loader.js';

// Hoist mocks so they can be referenced in vi.mock factories
const { mockIgnorePlugin, mockForkTsChecker, mockNodeExternals } = vi.hoisted(
  () => ({
    mockIgnorePlugin: vi.fn().mockImplementation(function (opts: any) {
      return { __type: 'IgnorePlugin', ...opts };
    }),
    mockForkTsChecker: vi.fn().mockImplementation(function (opts: any) {
      return { __type: 'ForkTsCheckerWebpackPlugin', ...opts };
    }),
    mockNodeExternals: vi.fn().mockReturnValue('mocked-externals'),
  }),
);

vi.mock('webpack-node-externals', () => ({
  default: mockNodeExternals,
}));

// Mock createRequire to intercept all CJS require() calls in the module under test
vi.mock('module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('module')>();
  return {
    ...actual,
    createRequire: (url: string | URL) => {
      const realReq = actual.createRequire(url);
      const mockedReq: any = (id: string) => {
        if (id === '@rspack/core') return { IgnorePlugin: mockIgnorePlugin };
        if (id === 'fork-ts-checker-webpack-plugin') return mockForkTsChecker;
        if (id === 'webpack-node-externals') return mockNodeExternals;
        return realReq(id);
      };
      mockedReq.resolve = realReq.resolve.bind(realReq);
      mockedReq.resolve.paths = realReq.resolve.paths?.bind(realReq.resolve);
      return mockedReq;
    },
  };
});

describe('rspackDefaultsFactory', () => {
  const emptyPlugins: MultiNestCompilerPlugins = {
    beforeHooks: [],
    afterHooks: [],
    afterDeclarationsHooks: [],
    readonlyVisitors: [],
  };

  const registeredPlugins: MultiNestCompilerPlugins = {
    beforeHooks: [vi.fn()],
    afterHooks: [],
    afterDeclarationsHooks: [],
    readonlyVisitors: [],
  };

  it('should return a configuration object with correct entry', () => {
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      emptyPlugins,
    );

    expect(config.entry).toContain('src');
    expect(config.entry).toContain('main');
    expect(config.entry).toMatch(/\.ts$/);
  });

  it('should target node', () => {
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      emptyPlugins,
    );

    expect(config.target).toBe('node');
  });

  it('should set devtool to false when debug is disabled', () => {
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      emptyPlugins,
    );

    expect(config.devtool).toBe(false);
  });

  it('should use builtin:swc-loader for TypeScript files', () => {
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      emptyPlugins,
    );

    const rule = config.module.rules[0];
    expect(rule.test.test('main.ts')).toBe(true);
    expect(rule.test.test('component.tsx')).toBe(true);
    expect(rule.test.test('value.mts')).toBe(true);
    expect(rule.test.test('value.mjs')).toBe(false);
    expect(rule.use[0].loader).toBe('builtin:swc-loader');
  });

  it('should configure SWC loader with TypeScript and decorator support', () => {
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      emptyPlugins,
    );

    const loaderOptions = config.module.rules[0].use[0].options;
    expect(loaderOptions.jsc.parser.syntax).toBe('typescript');
    expect(loaderOptions.jsc.parser.decorators).toBe(true);
    expect(loaderOptions.jsc.transform.legacyDecorator).toBe(true);
    expect(loaderOptions.jsc.transform.decoratorMetadata).toBe(true);
  });

  it('should resolve .tsx, .ts, and .js extensions', () => {
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      emptyPlugins,
    );

    expect(config.resolve.extensions).toEqual(['.tsx', '.ts', '.js']);
  });

  it('should set mode to none', () => {
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      emptyPlugins,
    );

    expect(config.mode).toBe('none');
  });

  it('should set nodeEnv optimization to false', () => {
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      emptyPlugins,
    );

    expect(config.optimization.nodeEnv).toBe(false);
  });

  it('should preserve __filename and __dirname behavior', () => {
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      emptyPlugins,
    );

    expect(config.node.__filename).toBe(false);
    expect(config.node.__dirname).toBe(false);
  });

  it('should use webpack-node-externals', () => {
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      emptyPlugins,
    );

    expect(config.externals).toContain('mocked-externals');
    expect(config.externalsPresets).toEqual({ node: true });
  });

  it('should use Rspack native tsConfig option for path resolution', () => {
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'custom-tsconfig.json',
      emptyPlugins,
    );

    expect(config.resolve.tsConfig).toBe('custom-tsconfig.json');
    expect(config.resolve.plugins).toBeUndefined();
  });

  it('should include IgnorePlugin from @rspack/core', () => {
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      emptyPlugins,
    );

    const ignorePlugin = config.plugins.find(
      (p: any) => p.__type === 'IgnorePlugin',
    );
    expect(ignorePlugin).toBeDefined();
  });

  it('should include ForkTsCheckerWebpackPlugin when no custom plugins', () => {
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      emptyPlugins,
    );

    const forkPlugin = config.plugins.find(
      (p: any) => p.__type === 'ForkTsCheckerWebpackPlugin',
    );
    expect(forkPlugin).toBeDefined();
  });

  it('should include ForkTsCheckerWebpackPlugin when custom plugins are registered', () => {
    // builtin:swc-loader does not type-check, whether or not plugins are set
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      registeredPlugins,
    );

    const forkPlugin = config.plugins.find(
      (p: any) => p.__type === 'ForkTsCheckerWebpackPlugin',
    );
    expect(forkPlugin).toBeDefined();
  });

  it('should not include ForkTsCheckerWebpackPlugin when typeCheck is enabled', () => {
    // The CLI type-checks the program itself, so the checker would run twice
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      registeredPlugins,
      false,
      undefined,
      false,
      true,
    );

    const forkPlugin = config.plugins.find(
      (p: any) => p.__type === 'ForkTsCheckerWebpackPlugin',
    );
    expect(forkPlugin).toBeUndefined();
  });

  it('should set output filename based on relativeSourceRoot and entryFilename', () => {
    const config = rspackDefaultsFactory(
      'src',
      'apps/my-app',
      'main',
      false,
      'tsconfig.json',
      emptyPlugins,
    );

    expect(config.output.filename).toContain('apps/my-app');
    expect(config.output.filename).toContain('main.js');
  });

  it('should set sourceMaps in swc-loader based on tsconfig sourceMap', () => {
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      emptyPlugins,
      false,
      { sourceMap: true },
    );

    expect(config.module.rules[0].use[0].options.sourceMaps).toBe(true);
    expect(config.devtool).toBe('source-map');
  });

  it('should set inline sourceMaps in swc-loader based on tsconfig inlineSourceMap', () => {
    const config = rspackDefaultsFactory(
      'src',
      '',
      'main',
      false,
      'tsconfig.json',
      emptyPlugins,
      false,
      { inlineSourceMap: true },
    );

    expect(config.module.rules[0].use[0].options.sourceMaps).toBe('inline');
    expect(config.devtool).toBe('inline-source-map');
  });

  describe('ESM mode', () => {
    it('should set output.module, output.library.type, and output.chunkFormat for ESM', () => {
      const config = rspackDefaultsFactory(
        'src',
        '',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        true,
      );

      expect(config.output.module).toBe(true);
      expect(config.output.library).toEqual({ type: 'module' });
      expect(config.output.chunkFormat).toBe('module');
      expect(config.output.chunkLoading).toBe('import');
    });

    it('should enable experiments.outputModule for ESM', () => {
      const config = rspackDefaultsFactory(
        'src',
        '',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        true,
      );

      expect(config.experiments).toEqual({
        outputModule: true,
        topLevelAwait: true,
      });
    });

    it('should set module rule type to javascript/esm for ESM', () => {
      const config = rspackDefaultsFactory(
        'src',
        '',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        true,
      );

      expect(config.module.rules[0].type).toBe('javascript/esm');
    });

    it('should not set module rule type when isEsm is false', () => {
      const config = rspackDefaultsFactory(
        'src',
        '',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        false,
      );

      expect(config.module.rules[0].type).toBeUndefined();
    });

    it('should disable externalsPresets.node for ESM', () => {
      const config = rspackDefaultsFactory(
        'src',
        '',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        true,
      );

      expect(config.externalsPresets).toEqual({ node: false });
    });

    it('should externalize node builtins via custom function for ESM', () => {
      const config = rspackDefaultsFactory(
        'src',
        '',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        true,
      );

      // Should have nodeExternals + builtins handler + runtime URLs
      expect(config.externals).toHaveLength(3);

      // Test the builtins handler function
      const builtinsHandler = config.externals[1];
      const results: any[] = [];
      builtinsHandler({ request: 'fs' }, (...args: any[]) =>
        results.push(args),
      );
      expect(results[0]).toEqual([null, 'module fs']);

      results.length = 0;
      builtinsHandler({ request: 'node:path' }, (...args: any[]) =>
        results.push(args),
      );
      expect(results[0]).toEqual([null, 'module node:path']);

      results.length = 0;
      builtinsHandler({ request: 'some-pkg' }, (...args: any[]) =>
        results.push(args),
      );
      expect(results[0]).toEqual([]);
    });

    it('should enable externalsPresets.node for non-ESM', () => {
      const config = rspackDefaultsFactory(
        'src',
        '',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        false,
      );

      expect(config.externalsPresets).toEqual({ node: true });
      expect(config.externals).toHaveLength(1);
    });

    it('should call nodeExternals with importType module for ESM', () => {
      mockNodeExternals.mockClear();

      rspackDefaultsFactory(
        'src',
        '',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        true,
      );

      expect(mockNodeExternals).toHaveBeenCalledWith({ importType: 'module' });
    });

    it('should not set ESM output options when isEsm is false', () => {
      const config = rspackDefaultsFactory(
        'src',
        '',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        false,
      );

      expect(config.output.module).toBeUndefined();
      expect(config.output.library).toEqual({ type: 'commonjs2' });
      expect(config.output.chunkFormat).toBeUndefined();
      expect(config.output.chunkLoading).toBeUndefined();
      expect(config.experiments).toBeUndefined();
    });

    it('should call nodeExternals with empty options when isEsm is false', () => {
      mockNodeExternals.mockClear();

      rspackDefaultsFactory(
        'src',
        '',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        false,
      );

      expect(mockNodeExternals).toHaveBeenCalledWith({});
    });
  });

  describe('extensionAlias for nodenext / node16 CommonJS projects', () => {
    it('should omit extensionAlias when isEsm is false and tsOptions is undefined', () => {
      const config = rspackDefaultsFactory(
        'src',
        '',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        false,
      );

      expect(config.resolve.extensionAlias).toBeUndefined();
    });

    it.each([
      ['Node10', ts.ModuleResolutionKind.Node10],
      ['Bundler', ts.ModuleResolutionKind.Bundler],
    ])(
      'should omit extensionAlias when isEsm is false and moduleResolution is %s',
      (_, moduleResolution) => {
        const config = rspackDefaultsFactory(
          'src',
          '',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
          false,
          { moduleResolution },
        );

        expect(config.resolve.extensionAlias).toBeUndefined();
      },
    );

    it.each([
      ['NodeNext', ts.ModuleResolutionKind.NodeNext],
      ['Node16', ts.ModuleResolutionKind.Node16],
    ])(
      'should enable extensionAlias and preserve CJS output when moduleResolution is %s',
      (_, moduleResolution) => {
        const config = rspackDefaultsFactory(
          'src',
          '',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
          false,
          { moduleResolution },
        );

        expect(config.resolve.extensionAlias).toEqual({
          '.js': ['.ts', '.js'],
          '.mjs': ['.mts', '.mjs'],
        });
        expect(config.output.library).toEqual({ type: 'commonjs2' });
        expect(config.experiments).toBeUndefined();
        expect(config.module.rules[0].type).toBeUndefined();
      },
    );

    it.each([
      ['NodeNext', ts.ModuleKind.NodeNext],
      ['Node16', ts.ModuleKind.Node16],
    ])(
      'should enable extensionAlias when module is %s and moduleResolution is omitted',
      (_, moduleKind) => {
        const config = rspackDefaultsFactory(
          'src',
          '',
          'main',
          false,
          'tsconfig.json',
          emptyPlugins,
          false,
          { module: moduleKind },
        );

        expect(config.resolve.extensionAlias).toEqual({
          '.js': ['.ts', '.js'],
          '.mjs': ['.mts', '.mjs'],
        });
      },
    );

    it('should keep extensionAlias enabled when isEsm is true and tsOptions is undefined', () => {
      const config = rspackDefaultsFactory(
        'src',
        '',
        'main',
        false,
        'tsconfig.json',
        emptyPlugins,
        true,
      );

      expect(config.resolve.extensionAlias).toEqual({
        '.js': ['.ts', '.js'],
        '.mjs': ['.mts', '.mjs'],
      });
    });
  });
});
