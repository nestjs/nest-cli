import { resolve } from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import loader from '../../../../lib/compiler/webpack/native-plugins-loader.js';
import { NativeWebpackPlugins } from '../../../../lib/compiler/webpack/native-webpack-plugins.js';

const { emitEdited } = vi.hoisted(() => ({ emitEdited: vi.fn() }));

vi.mock('../../../../lib/compiler/native/native-plugin-emitter.js', () => ({
  NativePluginEmitter: class {
    emitEdited = emitEdited;
  },
}));
vi.mock(
  '../../../../lib/compiler/native/plugins/classic-typescript.js',
  () => ({ getClassicTypeScript: vi.fn() }),
);

const DTO = resolve('src/cat.dto.ts');
const SERVICE = resolve('src/cat.service.ts');

describe('NativeWebpackPlugins', () => {
  let host: NativeWebpackPlugins;
  let hooks: Record<string, (...args: any[]) => any>;
  let compilation: any;

  const emit = (text: string) =>
    emitEdited.mockReturnValue(
      new Map([
        ['dist/cat.dto.js', { text, sourceFileName: DTO }],
        [
          'dist/cat.dto.js.map',
          { text: '{"mappings":"AAAA"}', sourceFileName: DTO },
        ],
      ]),
    );
  const load = (path: string, buildInfo = {}) => {
    const callback = vi.fn();
    loader.call(
      {
        getOptions: () => ({ host }),
        resourcePath: path,
        _module: { buildInfo },
        callback,
      } as any,
      'code',
      { mappings: 'BBBB', sources: ['source'] },
    );
    return callback.mock.calls[0].slice(1);
  };

  beforeEach(() => {
    const program = {
      getSourceFileNames: () => [DTO, SERVICE, 'node_modules/a/index.d.ts'],
    };
    host = new NativeWebpackPlugins(
      {
        loadNativePluginModules: vi.fn(),
        loadNativeApi: () => ({
          createSnapshot: () => ({
            getConfiguredProject: () => ({ id: 'p' }),
            getProgram: () => program,
            dispose: vi.fn(),
          }),
        }),
        closeNativeApi: vi.fn(),
      } as any,
      'tsconfig.json',
      {} as any,
    );
    hooks = {};
    const tap = (name: string) => ({
      tap: (_: unknown, callback: any) => (hooks[name] = callback),
    });
    const compiler: any = {
      hooks: {
        compile: tap('compile'),
        compilation: tap('compilation'),
        shutdown: tap('shutdown'),
      },
      webpack: {
        NormalModule: {
          getCompilationHooks: () => ({ needBuild: tap('needBuild') }),
        },
      },
    };
    compilation = { compiler, errors: [] };
    host.apply(compiler);
    hooks.compilation(compilation);
    emit('code of plugins');
  });

  it('replaces the output of the files that plugins add something to', () => {
    hooks.compile();

    expect(load(DTO)).toEqual([
      'code of plugins',
      { mappings: 'AAAA', sources: ['source'] },
    ]);
    expect(load(SERVICE)).toEqual([
      'code',
      { mappings: 'BBBB', sources: ['source'] },
    ]);
    expect(emitEdited.mock.lastCall?.[1]).toEqual([DTO, SERVICE]);
  });

  it('builds a file again when plugins add something else to it', () => {
    const buildInfo = {};
    hooks.compile();
    load(DTO, buildInfo);

    hooks.compile();
    expect(hooks.needBuild({ resource: DTO, buildInfo })).toBeUndefined();

    emit('other code, because of another file');
    hooks.compile();
    expect(hooks.needBuild({ resource: DTO, buildInfo })).toBe(true);
    // Not a file this loader has seen.
    expect(hooks.needBuild({ resource: DTO, buildInfo: {} })).toBeUndefined();
  });

  it('reports a plugin that fails, and goes on watching', () => {
    emitEdited.mockImplementationOnce(() => {
      throw new Error('unsupported');
    });
    hooks.compile();
    hooks.compilation(compilation);

    expect(compilation.errors[0].message).toBe('unsupported');
  });

  it('says so when the webpack configuration of the user drops it', () => {
    expect(() => load(DTO)).toThrow('Please keep the "plugins"');
  });
});
