import { createRequire } from 'module';
import * as ts from 'typescript';
import { CLI_ERRORS } from '../ui/index.js';
import {
  NativeApi,
  NativeScannerModule,
  NativeTypeScriptModule,
} from './interfaces/native-typescript.interface.js';
import type { NativePluginModules } from './native/plugins/classic-typescript.js';

const require = createRequire(import.meta.url);

/**
 * Entry point of the programmatic API shipped by the native (Go) compiler,
 * `typescript/sync` since TypeScript 7.1 beta. TypeScript 7.0 and the early
 * 7.1 nightlies exported a `typescript/unstable/sync` with a different
 * `createProgram` signature; that entry point is not probed on purpose, so
 * those releases fall through to the "install 7.1" message. The surface is
 * still probed, not the version, so `npm:` aliases keep working.
 */
const NATIVE_API_ENTRY_POINTS = [
  'typescript/sync',
  // TypeScript 7 next to TypeScript 6, the layout TypeScript 7 recommends
  // for tools that still need the classic API:
  // "typescript": "npm:@typescript/typescript6@^6",
  // "@typescript/native": "npm:typescript@^7.1".
  '@typescript/native/sync',
];

export class TypeScriptBinaryLoader {
  private tsBinary?: typeof ts;
  private installedTypeScript?: typeof ts;
  private nativeEntryPoint?: string;
  private nativeModule?: NativeTypeScriptModule | null;
  private nativeApi?: NativeApi;

  public load(): typeof ts {
    if (this.tsBinary) {
      return this.tsBinary;
    }

    const tsBinary = this.loadInstalledTypeScript();
    this.assertProgrammaticApiIsSupported(tsBinary);
    this.tsBinary = tsBinary;
    return tsBinary;
  }

  /**
   * Whether the installed TypeScript exposes the classic (in-process)
   * compiler API, i.e. it is TypeScript 6 or older.
   */
  public hasProgrammaticApi(): boolean {
    try {
      return hasClassicApi(this.loadInstalledTypeScript());
    } catch {
      return false;
    }
  }

  /**
   * Whether the installed TypeScript ships a native API complete enough for
   * the CLI (TypeScript 7.1+).
   */
  public hasNativeApi(): boolean {
    return this.loadNativeModule() !== null;
  }

  /**
   * True when the installed TypeScript has no classic compiler API but does
   * expose the native one: TypeScript 7 alone.
   */
  public isNativeApiRequired(): boolean {
    return !this.hasProgrammaticApi() && this.hasNativeApi();
  }

  /**
   * Whether the `tsc` builder compiles with the native compiler: TypeScript
   * 7 alone, or TypeScript 7 next to TypeScript 6.
   */
  public usesNativeCompiler(): boolean {
    return this.hasNativeApi();
  }

  /**
   * Returns the classic compiler for compiler plugins: the installed one, or
   * else the TypeScript 6 the CLI itself depends on. `redirectPath` is set in
   * the latter case, where the plugins' own `typescript` import would find
   * TypeScript 7.
   */
  public loadForPlugins(): { tsBinary: typeof ts; redirectPath?: string } {
    if (this.hasProgrammaticApi()) {
      return { tsBinary: this.load() };
    }
    const redirectPath = this.resolveBundledTypeScript();
    const tsBinary = require(redirectPath);
    if (!hasClassicApi(tsBinary)) {
      throw new Error(
        CLI_ERRORS.PLUGINS_CLASSIC_API_NOT_FOUND(tsBinary.version),
      );
    }
    return { tsBinary, redirectPath };
  }

  /** The `typescript` dependency of the CLI, not the one of the project. */
  protected resolveBundledTypeScript(): string {
    return require.resolve('typescript');
  }

  /**
   * Returns the native API module (`typescript/sync`, or
   * `@typescript/native/sync` next to TypeScript 6), or `null` when it is
   * absent or incomplete. Detection is a feature probe on purpose, so that
   * `npm:` aliases and prereleases keep working. The result is memoized; a
   * module that exists but fails to load is a broken installation and is
   * reported as such.
   */
  public loadNativeModule(): NativeTypeScriptModule | null {
    if (this.nativeModule !== undefined) {
      return this.nativeModule;
    }
    this.nativeModule = null;
    for (const entryPoint of NATIVE_API_ENTRY_POINTS) {
      let entryPath: string;
      try {
        entryPath = this.resolveFromProject(entryPoint);
      } catch {
        // Not installed, or TypeScript 6 or older.
        continue;
      }
      const candidate = require(entryPath) as Partial<NativeTypeScriptModule>;
      if (isCompleteNativeModule(candidate)) {
        this.nativeModule = candidate;
        this.nativeEntryPoint = entryPoint;
        break;
      }
    }
    return this.nativeModule;
  }

  /**
   * Returns the native module, throwing an actionable error when the
   * installed TypeScript does not provide one.
   */
  public getNativeModule(): NativeTypeScriptModule {
    const nativeModule = this.loadNativeModule();
    if (!nativeModule) {
      throw new Error(
        CLI_ERRORS.UNSUPPORTED_TYPESCRIPT_VERSION(this.getInstalledVersion()),
      );
    }
    return nativeModule;
  }

  /** What compiler plugins need from TypeScript 7 besides `sync`. */
  public loadNativePluginModules(): NativePluginModules & { fs: any } {
    const api = this.getNativeModule();
    const [packageName] = this.nativeEntryPoint!.split('/sync');
    const load = (name: string) =>
      require(this.resolveFromProject(`${packageName}/${name}`));
    return {
      api,
      ast: load('ast'),
      fs: load('fs'),
      batch: (requests) => this.loadNativeApi().batch(...requests),
    };
  }

  /** Returns `typescript/ast` of the same installation as the native API. */
  public loadNativeScanner(): NativeScannerModule {
    this.getNativeModule();
    const entryPoint = this.nativeEntryPoint!.replace(/sync$/, 'ast');
    return require(this.resolveFromProject(entryPoint));
  }

  /**
   * Returns a shared API session against the native compiler. The session
   * spawns a `tsc` server process, so it is created lazily and reused.
   */
  public loadNativeApi(): NativeApi {
    if (this.nativeApi) {
      return this.nativeApi;
    }
    this.nativeApi = new (this.getNativeModule().API)({ cwd: process.cwd() });
    return this.nativeApi;
  }

  public closeNativeApi(): void {
    if (!this.nativeApi) {
      return;
    }
    try {
      this.nativeApi.close();
    } finally {
      this.nativeApi = undefined;
    }
  }

  private loadInstalledTypeScript(): typeof ts {
    if (this.installedTypeScript) {
      return this.installedTypeScript;
    }
    try {
      this.installedTypeScript = require(this.resolveFromProject('typescript'));
      return this.installedTypeScript!;
    } catch {
      throw new Error(
        'TypeScript could not be found! Please, install "typescript" package.',
      );
    }
  }

  private resolveFromProject(specifier: string): string {
    return require.resolve(specifier, {
      paths: [process.cwd(), ...this.getModulePaths()],
    });
  }

  private getInstalledVersion(): string {
    try {
      return this.loadInstalledTypeScript().version ?? 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private assertProgrammaticApiIsSupported(tsBinary: typeof ts): void {
    if (hasClassicApi(tsBinary)) {
      return;
    }
    // A caller reaching for the classic API while the native one is present
    // is a feature the native path does not cover yet (plugins, swc type
    // checking, webpack); say so instead of asking to install 7.1.
    throw new Error(
      this.hasNativeApi()
        ? CLI_ERRORS.CLASSIC_API_REQUIRED_ON_NATIVE_TYPESCRIPT(tsBinary.version)
        : CLI_ERRORS.UNSUPPORTED_TYPESCRIPT_VERSION(tsBinary.version),
    );
  }

  public getModulePaths() {
    const modulePaths = require.resolve.paths('typescript') ?? [];
    const packageDeps = modulePaths.slice(0, 3);
    return [
      ...packageDeps.reverse(),
      ...modulePaths.slice(3, modulePaths.length).reverse(),
    ];
  }
}

function hasClassicApi(tsBinary: typeof ts): boolean {
  return typeof tsBinary.getParsedCommandLineOfConfigFile === 'function';
}

/**
 * Guards against shape drift: the CLI needs `API.parseConfigFile`,
 * `API.createProgram` and the diagnostics formatter.
 */
function isCompleteNativeModule(
  candidate: Partial<NativeTypeScriptModule>,
): candidate is NativeTypeScriptModule {
  return (
    typeof candidate.API === 'function' &&
    'createProgram' in candidate.API.prototype &&
    'parseConfigFile' in candidate.API.prototype &&
    typeof candidate.formatDiagnosticsWithColorAndContext === 'function'
  );
}
