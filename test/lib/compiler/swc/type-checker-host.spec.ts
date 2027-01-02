import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as ts from 'typescript';
import ora from 'ora';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TSC_NO_ERRORS_MESSAGE } from '../../../../lib/compiler/swc/constants.js';
import { TypeCheckerHost } from '../../../../lib/compiler/swc/type-checker-host.js';

const spinnerMock = {
  start: vi.fn().mockReturnThis(),
  succeed: vi.fn().mockReturnThis(),
  fail: vi.fn().mockReturnThis(),
  stop: vi.fn().mockReturnThis(),
};

vi.mock('ora', () => ({
  default: vi.fn(() => spinnerMock),
}));

describe('TypeCheckerHost', () => {
  let typeCheckerHost: TypeCheckerHost;

  beforeEach(() => {
    typeCheckerHost = new TypeCheckerHost();
    vi.clearAllMocks();
    spinnerMock.start.mockClear();
    spinnerMock.succeed.mockClear();
    spinnerMock.fail.mockClear();
  });

  describe('run', () => {
    it('should throw when tsconfigPath is undefined', () => {
      expect(() => typeCheckerHost.run(undefined, {})).toThrow(
        '"tsconfigPath" is required when "tsProgramRef" is not provided.',
      );
    });

    it('should throw when tsconfigPath is an empty string', () => {
      expect(() => typeCheckerHost.run('', {})).toThrow(
        '"tsconfigPath" is required when "tsProgramRef" is not provided.',
      );
    });
  });

  describe('runOnce (via run)', () => {
    function setupMocks(diagnostics: ts.Diagnostic[]) {
      const mockProgram = {
        getSourceFiles: vi.fn().mockReturnValue([]),
        getCompilerOptions: vi.fn().mockReturnValue({}),
      } as unknown as ts.Program;

      const mockBuilderProgram = {
        getProgram: vi.fn().mockReturnValue(mockProgram),
      };

      const mockTsConfigProvider = {
        getByConfigFilename: vi.fn().mockReturnValue({
          options: {},
          fileNames: [],
          projectReferences: undefined,
        }),
      };

      const mockTsBinary = {
        ...ts,
        createIncrementalProgram: vi.fn().mockReturnValue(mockBuilderProgram),
        getPreEmitDiagnostics: vi.fn().mockReturnValue(diagnostics),
        formatDiagnosticsWithColorAndContext: vi
          .fn()
          .mockReturnValue('mock formatted diagnostics'),
        sys: ts.sys,
      };

      const mockTypescriptLoader = {
        load: vi.fn().mockReturnValue(mockTsBinary),
        isNativeApiRequired: vi.fn().mockReturnValue(false),
      };

      Object.defineProperty(typeCheckerHost, 'tsConfigProvider', {
        value: mockTsConfigProvider,
        writable: true,
      });
      Object.defineProperty(typeCheckerHost, 'typescriptLoader', {
        value: mockTypescriptLoader,
        writable: true,
      });

      return { mockProgram, mockTsBinary };
    }

    it('should throw an error when type errors are found', () => {
      const mockDiagnostic: ts.Diagnostic = {
        file: undefined,
        start: undefined,
        length: undefined,
        messageText: 'Type error mock',
        category: ts.DiagnosticCategory.Error,
        code: 2322,
      };

      setupMocks([mockDiagnostic]);

      const onTypeCheck = vi.fn();

      expect(() => {
        typeCheckerHost.run('tsconfig.json', {
          watch: false,
          onTypeCheck,
        });
      }).toThrow('Found 1 type error(s) during compilation.');

      // onTypeCheck should NOT be called when there are errors
      expect(onTypeCheck).not.toHaveBeenCalled();
    });

    it('should leave stdin out of raw mode', () => {
      setupMocks([]);

      typeCheckerHost.run('tsconfig.json', { watch: false });

      expect(ora).toHaveBeenCalledWith(
        expect.objectContaining({ discardStdin: false }),
      );
    });

    it('should silence the spinner in silent mode', () => {
      setupMocks([]);

      typeCheckerHost.run('tsconfig.json', { watch: false, silent: true });

      expect(ora).toHaveBeenCalledWith(
        expect.objectContaining({ isSilent: true }),
      );
    });

    it('should call onTypeCheck when there are no type errors', () => {
      const { mockProgram } = setupMocks([]);

      const onTypeCheck = vi.fn();

      expect(() => {
        typeCheckerHost.run('tsconfig.json', {
          watch: false,
          onTypeCheck,
        });
      }).not.toThrow();

      expect(onTypeCheck).toHaveBeenCalledTimes(1);
      expect(onTypeCheck).toHaveBeenCalledWith(mockProgram);
    });

    it('should not call process.exit when type errors are found', () => {
      const processExitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation(() => undefined as never);

      const mockDiagnostic: ts.Diagnostic = {
        file: undefined,
        start: undefined,
        length: undefined,
        messageText: 'Type error mock',
        category: ts.DiagnosticCategory.Error,
        code: 2322,
      };

      setupMocks([mockDiagnostic]);

      try {
        typeCheckerHost.run('tsconfig.json', {
          watch: false,
          onTypeCheck: vi.fn(),
        });
      } catch {
        // Expected to throw
      }

      expect(processExitSpy).not.toHaveBeenCalled();
      processExitSpy.mockRestore();
    });

    it('should include the number of errors in the thrown error message', () => {
      const diagnostics: ts.Diagnostic[] = [
        {
          file: undefined,
          start: undefined,
          length: undefined,
          messageText: 'Error 1',
          category: ts.DiagnosticCategory.Error,
          code: 2322,
        },
        {
          file: undefined,
          start: undefined,
          length: undefined,
          messageText: 'Error 2',
          category: ts.DiagnosticCategory.Error,
          code: 2345,
        },
        {
          file: undefined,
          start: undefined,
          length: undefined,
          messageText: 'Error 3',
          category: ts.DiagnosticCategory.Error,
          code: 2741,
        },
      ];

      setupMocks(diagnostics);

      expect(() => {
        typeCheckerHost.run('tsconfig.json', {
          watch: false,
          onTypeCheck: vi.fn(),
        });
      }).toThrow('Found 3 type error(s) during compilation.');
    });

    it('should call spinner.fail when type errors are thrown and not call spinner.succeed', () => {
      const mockDiagnostic: ts.Diagnostic = {
        file: undefined,
        start: undefined,
        length: undefined,
        messageText: 'Type error mock',
        category: ts.DiagnosticCategory.Error,
        code: 2322,
      };

      setupMocks([mockDiagnostic]);

      try {
        typeCheckerHost.run('tsconfig.json', {
          watch: false,
          onTypeCheck: vi.fn(),
        });
      } catch {
        // Expected to throw
      }

      expect(spinnerMock.start).toHaveBeenCalledTimes(1);
      expect(spinnerMock.fail).toHaveBeenCalledTimes(1);
      expect(spinnerMock.succeed).not.toHaveBeenCalled();
    });

    it('should call spinner.succeed and not spinner.fail when no type errors are found', () => {
      setupMocks([]);

      typeCheckerHost.run('tsconfig.json', {
        watch: false,
        onTypeCheck: vi.fn(),
      });

      expect(spinnerMock.start).toHaveBeenCalledTimes(1);
      expect(spinnerMock.succeed).toHaveBeenCalledTimes(1);
      expect(spinnerMock.fail).not.toHaveBeenCalled();
    });

    it('should rebuild the program before diagnostics when onProgramInit writes a new file', () => {
      const { mockProgram, mockTsBinary } = setupMocks([]);
      const onProgramInit = vi.fn().mockReturnValue(true);
      const onTypeCheck = vi.fn();

      typeCheckerHost.run('tsconfig.json', {
        watch: false,
        onProgramInit,
        onTypeCheck,
      });

      expect(onProgramInit).toHaveBeenCalledTimes(1);
      expect(onProgramInit).toHaveBeenCalledWith(mockProgram);
      expect(mockTsBinary.createIncrementalProgram).toHaveBeenCalledTimes(2);
      expect(onTypeCheck).toHaveBeenCalledTimes(1);
    });

    it('should skip rebuilding the program when onProgramInit returns false and fileNames are unchanged', () => {
      const { mockTsBinary } = setupMocks([]);
      const onProgramInit = vi.fn().mockReturnValue(false);

      typeCheckerHost.run('tsconfig.json', {
        watch: false,
        onProgramInit,
      });

      expect(onProgramInit).toHaveBeenCalledTimes(1);
      expect(mockTsBinary.createIncrementalProgram).toHaveBeenCalledTimes(1);
    });

    it('should resolve ./metadata without TS2307 when onProgramInit writes metadata.ts on a cold start', () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'nest-typecheck-cold-'));
      try {
        const tsconfigPath = join(tempDir, 'tsconfig.json');
        const mainPath = join(tempDir, 'main.ts');
        const metadataPath = join(tempDir, 'metadata.ts');

        writeFileSync(
          tsconfigPath,
          JSON.stringify({
            compilerOptions: {
              target: 'ES2021',
              module: 'commonjs',
              strict: true,
              skipLibCheck: true,
              types: [],
            },
            include: ['*.ts'],
          }),
        );
        writeFileSync(
          mainPath,
          `import metadata from './metadata';\nexport const loaded = metadata;\n`,
        );

        const realHost = new TypeCheckerHost();
        const onTypeCheck = vi.fn();

        expect(() =>
          realHost.run(tsconfigPath, {
            watch: false,
            onProgramInit: () => {
              writeFileSync(
                metadataPath,
                `/* eslint-disable */\nexport default async () => ({});\n`,
              );
              return true;
            },
            onTypeCheck,
          }),
        ).not.toThrow();

        expect(onTypeCheck).toHaveBeenCalledTimes(1);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }, 15000);
  });

  describe('runInWatchMode (via run)', () => {
    function setupWatchMocks() {
      const mockProgram = {
        getSourceFiles: vi.fn().mockReturnValue([]),
        getCompilerOptions: vi.fn().mockReturnValue({}),
      } as unknown as ts.Program;

      const mockBuilderProgram = {
        getProgram: vi.fn().mockReturnValue({
          getProgram: vi.fn().mockReturnValue(mockProgram),
        }),
      };

      let capturedReportWatchStatusCallback:
        ((diagnostic: ts.Diagnostic) => void) | undefined;

      const mockTsConfigProvider = {
        getByConfigFilename: vi.fn().mockReturnValue({
          options: { strict: true },
          fileNames: [],
          projectReferences: undefined,
        }),
      };

      const createWatchCompilerHostMock = vi.fn(
        (
          _configPath: string,
          options: ts.CompilerOptions,
          _sys: any,
          _create: any,
          _reportDiagnostic: any,
          reportWatchStatusCallback: ts.WatchStatusReporter,
        ) => {
          capturedReportWatchStatusCallback = reportWatchStatusCallback;
          return { compilerOptions: options };
        },
      );

      const mockTsBinary = {
        ...ts,
        sys: ts.sys,
        createDiagnosticReporter: vi.fn().mockReturnValue(vi.fn()),
        createWatchCompilerHost: createWatchCompilerHostMock,
        createWatchProgram: vi.fn().mockReturnValue(mockBuilderProgram),
      };

      const mockTypescriptLoader = {
        load: vi.fn().mockReturnValue(mockTsBinary),
        isNativeApiRequired: vi.fn().mockReturnValue(false),
      };

      Object.defineProperty(typeCheckerHost, 'tsConfigProvider', {
        value: mockTsConfigProvider,
        writable: true,
      });
      Object.defineProperty(typeCheckerHost, 'typescriptLoader', {
        value: mockTypescriptLoader,
        writable: true,
      });

      return {
        mockProgram,
        mockTsBinary,
        createWatchCompilerHostMock,
        getReportWatchStatusCallback: () => capturedReportWatchStatusCallback!,
      };
    }

    it('should leave stdin out of raw mode while watching', () => {
      setupWatchMocks();

      typeCheckerHost.run('tsconfig.json', { watch: true });

      expect(ora).toHaveBeenCalledWith(
        expect.objectContaining({ discardStdin: false }),
      );
    });

    it('should override compiler options with noEmit and preserveWatchOutput', () => {
      const { createWatchCompilerHostMock } = setupWatchMocks();

      typeCheckerHost.run('tsconfig.json', {
        watch: true,
        onTypeCheck: vi.fn(),
      });

      expect(createWatchCompilerHostMock).toHaveBeenCalledTimes(1);
      const optionsArg = createWatchCompilerHostMock.mock.calls[0][1];
      expect(optionsArg).toMatchObject({
        strict: true,
        preserveWatchOutput: true,
        noEmit: true,
      });
    });

    it('should call onTypeCheck with the program when "no errors" message is reported', () => {
      const { mockProgram, getReportWatchStatusCallback } = setupWatchMocks();

      const onTypeCheck = vi.fn();
      typeCheckerHost.run('tsconfig.json', {
        watch: true,
        onTypeCheck,
      });

      // Simulate watcher reporting a successful type check
      getReportWatchStatusCallback()({
        file: undefined,
        start: undefined,
        length: undefined,
        messageText: TSC_NO_ERRORS_MESSAGE,
        category: ts.DiagnosticCategory.Message,
        code: 0,
      });

      expect(onTypeCheck).toHaveBeenCalledTimes(1);
      expect(onTypeCheck).toHaveBeenCalledWith(mockProgram);
    });

    it('should log to console.error when "Found N errors" message is reported', () => {
      const { getReportWatchStatusCallback } = setupWatchMocks();
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      const onTypeCheck = vi.fn();
      typeCheckerHost.run('tsconfig.json', {
        watch: true,
        onTypeCheck,
      });

      getReportWatchStatusCallback()({
        file: undefined,
        start: undefined,
        length: undefined,
        messageText: 'Found 2 errors. Watching for file changes.',
        category: ts.DiagnosticCategory.Message,
        code: 0,
      });

      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy.mock.calls[0][1]).toContain('Found 2 errors');
      expect(onTypeCheck).not.toHaveBeenCalled();

      consoleErrorSpy.mockRestore();
    });

    it('should call onTypeCheckError with the program when "Found N errors" message is reported', () => {
      const { mockProgram, getReportWatchStatusCallback } = setupWatchMocks();
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      const onTypeCheckError = vi.fn();
      typeCheckerHost.run('tsconfig.json', {
        watch: true,
        onTypeCheckError,
      });

      getReportWatchStatusCallback()({
        file: undefined,
        start: undefined,
        length: undefined,
        messageText: 'Found 2 errors. Watching for file changes.',
        category: ts.DiagnosticCategory.Message,
        code: 0,
      });

      expect(onTypeCheckError).toHaveBeenCalledTimes(1);
      expect(onTypeCheckError).toHaveBeenCalledWith(mockProgram);

      consoleErrorSpy.mockRestore();
    });

    it('should not log or call onTypeCheck for unrelated watch status messages', () => {
      const { getReportWatchStatusCallback } = setupWatchMocks();
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      const onTypeCheck = vi.fn();
      typeCheckerHost.run('tsconfig.json', {
        watch: true,
        onTypeCheck,
      });

      getReportWatchStatusCallback()({
        file: undefined,
        start: undefined,
        length: undefined,
        messageText: 'Starting compilation in watch mode...',
        category: ts.DiagnosticCategory.Message,
        code: 0,
      });

      expect(onTypeCheck).not.toHaveBeenCalled();
      expect(consoleErrorSpy).not.toHaveBeenCalled();

      consoleErrorSpy.mockRestore();
    });

    it('should call onProgramInit on the next tick with the program', async () => {
      const { mockProgram } = setupWatchMocks();

      const onProgramInit = vi.fn();
      typeCheckerHost.run('tsconfig.json', {
        watch: true,
        onProgramInit,
      });

      // Not invoked synchronously — scheduled via process.nextTick
      expect(onProgramInit).not.toHaveBeenCalled();

      await new Promise<void>((resolve) => process.nextTick(resolve));

      expect(onProgramInit).toHaveBeenCalledTimes(1);
      expect(onProgramInit).toHaveBeenCalledWith(mockProgram);
    });

    it('should call onTypeCheck instead of onProgramInit on next tick when initial startup reports no errors', async () => {
      const { mockProgram, mockTsBinary, getReportWatchStatusCallback } =
        setupWatchMocks();
      const originalCreateWatchProgram = mockTsBinary.createWatchProgram;
      mockTsBinary.createWatchProgram = vi.fn((host: any) => {
        getReportWatchStatusCallback()({
          file: undefined,
          start: undefined,
          length: undefined,
          messageText: TSC_NO_ERRORS_MESSAGE,
          category: ts.DiagnosticCategory.Message,
          code: 0,
        });
        return originalCreateWatchProgram(host);
      });

      const onProgramInit = vi.fn();
      const onTypeCheck = vi.fn();
      typeCheckerHost.run('tsconfig.json', {
        watch: true,
        onProgramInit,
        onTypeCheck,
      });

      expect(onTypeCheck).not.toHaveBeenCalled();
      expect(onProgramInit).not.toHaveBeenCalled();

      await new Promise<void>((resolve) => process.nextTick(resolve));

      expect(onTypeCheck).toHaveBeenCalledTimes(1);
      expect(onTypeCheck).toHaveBeenCalledWith(mockProgram);
      expect(onProgramInit).not.toHaveBeenCalled();
    });

    it('should call onProgramInit and not onTypeCheck on next tick when initial startup reports type errors', async () => {
      const { mockProgram, mockTsBinary, getReportWatchStatusCallback } =
        setupWatchMocks();
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const originalCreateWatchProgram = mockTsBinary.createWatchProgram;
      mockTsBinary.createWatchProgram = vi.fn((host: any) => {
        getReportWatchStatusCallback()({
          file: undefined,
          start: undefined,
          length: undefined,
          messageText: 'Found 1 error. Watching for file changes.',
          category: ts.DiagnosticCategory.Message,
          code: 0,
        });
        return originalCreateWatchProgram(host);
      });

      const onProgramInit = vi.fn();
      const onTypeCheck = vi.fn();
      typeCheckerHost.run('tsconfig.json', {
        watch: true,
        onProgramInit,
        onTypeCheck,
      });

      await new Promise<void>((resolve) => process.nextTick(resolve));

      expect(onProgramInit).toHaveBeenCalledTimes(1);
      expect(onProgramInit).toHaveBeenCalledWith(mockProgram);
      expect(onTypeCheck).not.toHaveBeenCalled();
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);

      consoleErrorSpy.mockRestore();
    });

    it('should not call onTypeCheckError when initial startup reports type errors', async () => {
      const { mockTsBinary, getReportWatchStatusCallback } = setupWatchMocks();
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const originalCreateWatchProgram = mockTsBinary.createWatchProgram;
      mockTsBinary.createWatchProgram = vi.fn((host: any) => {
        getReportWatchStatusCallback()({
          file: undefined,
          start: undefined,
          length: undefined,
          messageText: 'Found 1 error. Watching for file changes.',
          category: ts.DiagnosticCategory.Message,
          code: 0,
        });
        return originalCreateWatchProgram(host);
      });

      const onTypeCheckError = vi.fn();
      typeCheckerHost.run('tsconfig.json', {
        watch: true,
        onTypeCheckError,
      });

      await new Promise<void>((resolve) => process.nextTick(resolve));

      expect(onTypeCheckError).not.toHaveBeenCalled();

      consoleErrorSpy.mockRestore();
    });

    it('should call spinner.succeed and not spinner.fail when watch setup completes', () => {
      setupWatchMocks();

      typeCheckerHost.run('tsconfig.json', {
        watch: true,
        onTypeCheck: vi.fn(),
      });

      expect(spinnerMock.start).toHaveBeenCalledTimes(1);
      expect(spinnerMock.succeed).toHaveBeenCalledTimes(1);
      expect(spinnerMock.fail).not.toHaveBeenCalled();
    });

    it('should call spinner.fail and rethrow when tsconfig parsing fails in watch mode', () => {
      setupWatchMocks();
      const parseError = new Error('Could not parse TypeScript config');
      Object.defineProperty(typeCheckerHost, 'tsConfigProvider', {
        value: {
          getByConfigFilename: vi.fn(() => {
            throw parseError;
          }),
        },
        writable: true,
      });

      expect(() => {
        typeCheckerHost.run('tsconfig.json', {
          watch: true,
          onTypeCheck: vi.fn(),
        });
      }).toThrow(parseError);

      expect(spinnerMock.start).toHaveBeenCalledTimes(1);
      expect(spinnerMock.fail).toHaveBeenCalledTimes(1);
      expect(spinnerMock.succeed).not.toHaveBeenCalled();
    });

    it('should call spinner.fail and rethrow when createWatchProgram throws in watch mode', () => {
      const { mockTsBinary } = setupWatchMocks();
      const watchError = new Error('createWatchProgram failed');
      mockTsBinary.createWatchProgram = vi.fn(() => {
        throw watchError;
      });

      expect(() => {
        typeCheckerHost.run('tsconfig.json', {
          watch: true,
          onTypeCheck: vi.fn(),
        });
      }).toThrow(watchError);

      expect(spinnerMock.start).toHaveBeenCalledTimes(1);
      expect(spinnerMock.fail).toHaveBeenCalledTimes(1);
      expect(spinnerMock.succeed).not.toHaveBeenCalled();
    });
  });

  describe('TypeScript 7 alone (native compiler)', () => {
    let program: Record<string, any>;
    let snapshot: Record<string, any>;
    let loader: Record<string, any>;

    const setup = (semantic: unknown[] = []) => {
      program = {
        getCompilerOptions: vi.fn(() => ({})),
        emitToString: vi.fn(),
        getProgramDiagnostics: vi.fn(() => []),
        getGlobalDiagnostics: vi.fn(() => []),
        getSyntacticDiagnostics: vi.fn(() => []),
        getBindDiagnostics: vi.fn(() => []),
        getSemanticDiagnostics: vi.fn(() => semantic),
        getConfigFileParsingDiagnostics: vi.fn(() => []),
      };
      snapshot = {
        getConfiguredProject: vi.fn(() => ({ id: 'p' })),
        getProgram: vi.fn(() => program),
        dispose: vi.fn(),
      };
      loader = {
        isNativeApiRequired: vi.fn(() => true),
        load: vi.fn(() => {
          throw new Error('classic API used');
        }),
        loadNativeApi: vi.fn(() => ({ createSnapshot: () => snapshot })),
        closeNativeApi: vi.fn(),
        getNativeModule: vi.fn(() => ({
          DiagnosticCategory: { Warning: 0, Error: 1 },
          formatDiagnosticsWithColorAndContext: () => 'formatted',
          sortAndDeduplicateDiagnostics: (items: unknown[]) => items,
        })),
      };
      Object.defineProperty(typeCheckerHost, 'typescriptLoader', {
        value: loader,
        writable: true,
      });
    };

    it('checks without emitting and calls back when clean', () => {
      setup();
      const onTypeCheck = vi.fn();

      typeCheckerHost.run('tsconfig.json', { watch: false, onTypeCheck });

      expect(program.emitToString).not.toHaveBeenCalled();
      expect(onTypeCheck).toHaveBeenCalledTimes(1);
      expect(spinnerMock.succeed).toHaveBeenCalled();
      expect(snapshot.dispose).toHaveBeenCalled();
      expect(loader.closeNativeApi).toHaveBeenCalled();
    });

    it.each([
      [true, 2],
      [false, 1],
    ])(
      'reads the sources again only if metadata was written (%s)',
      (written, snapshots) => {
        setup();
        const createSnapshot = vi.fn(() => snapshot);
        loader.loadNativeApi.mockReturnValue({ createSnapshot });
        const classicProgram = {};
        vi.spyOn(
          typeCheckerHost as any,
          'createClassicProgram',
        ).mockReturnValue(classicProgram);
        const onProgramInit = vi.fn(() => written);

        typeCheckerHost.run('tsconfig.json', { onProgramInit });

        expect(onProgramInit).toHaveBeenCalledWith(classicProgram);
        expect(createSnapshot).toHaveBeenCalledTimes(snapshots);
        expect(snapshot.dispose).toHaveBeenCalledTimes(snapshots);
      },
    );

    it('throws with the error count, after releasing the session', () => {
      setup([{ code: 2322, category: 1 }]);
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const onTypeCheck = vi.fn();

      expect(() =>
        typeCheckerHost.run('tsconfig.json', { watch: false, onTypeCheck }),
      ).toThrow('Found 1 type error(s) during compilation.');
      expect(errorSpy).toHaveBeenCalledWith('formatted');
      expect(onTypeCheck).not.toHaveBeenCalled();
      expect(spinnerMock.fail).toHaveBeenCalled();
      expect(snapshot.dispose).toHaveBeenCalled();
      expect(loader.closeNativeApi).toHaveBeenCalled();
      errorSpy.mockRestore();
    });
  });
});
