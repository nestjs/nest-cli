import { readFileSync } from 'fs';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InfoAction } from '../../actions/info.action.js';
import { PackageManagerFactory } from '../../lib/package-managers/index.js';

vi.mock('fs', () => ({
  readFileSync: vi.fn(() => '{"version": "1.2.3"}'),
}));

vi.mock('../../lib/package-managers/index.js', () => ({
  PackageManagerFactory: {
    find: vi.fn(() => ({
      name: 'MockedPackageManager',
      version: vi.fn(() => '1.0.0'),
    })),
  },
}));

describe('InfoAction', () => {
  let infoAction: InfoAction;

  beforeEach(() => {
    infoAction = new InfoAction();
  });

  describe('displaySystemInformation', () => {
    it('should include a space between the OS name and release version', async () => {
      const consoleSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

      await infoAction.handle();

      const osVersionCall = consoleSpy.mock.calls.find(
        (call) => typeof call[0] === 'string' && call[0].includes('OS Version'),
      );
      expect(osVersionCall).toBeDefined();
      // The second argument (blue-colored string) should have a space
      // between the OS name and the kernel release
      const osVersionValue: string = osVersionCall![1];
      expect(osVersionValue).toMatch(/\w\s+\d/);

      consoleSpy.mockRestore();
    });
  });

  describe('format', () => {
    it('should return the input untouched when there are no @nestjs/* deps', () => {
      // Calling `format([])` used to throw `Cannot read properties of
      // undefined (reading 'name')` because it dereferenced `sorted[0]`
      // without first checking the array length. That exception would
      // bubble up to `displayNestInformationFromPackage` and be swallowed
      // as the misleading "cannot read your project package.json file"
      // error, even though the file had been read successfully.
      expect(() => (infoAction as any).format([])).not.toThrow();
      expect((infoAction as any).format([])).toEqual([]);
    });

    it('should pad and clean version ranges when deps are present', () => {
      const result = (infoAction as any).format([
        { name: 'core', value: '^1.2.3', packageName: '@nestjs/core' },
        {
          name: 'platform-express',
          value: '~1.2.4',
          packageName: '@nestjs/platform-express',
        },
      ]);
      // Sorted by name length desc; longest gets ' :' appended directly,
      // shorter names are padded to the longest length before the suffix.
      expect(result[0].name).toBe('platform-express :');
      expect(result[1].name).toBe('core             :');
      expect(result[0].value).toBe('1.2.4');
      expect(result[1].value).toBe('1.2.3');
    });
  });

  describe('displayNestVersions', () => {
    it('should print a clear note when no @nestjs/* deps are declared', () => {
      const consoleSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

      // Empty deps map mirrors a project with no @nestjs/* packages — the
      // common cause being running `nest info` from a non-Nest project
      // (or before installing dependencies).
      (infoAction as any).displayNestVersions({});

      const messages = consoleSpy.mock.calls.map((call) => call.join(' '));
      expect(
        messages.some((line) =>
          line.includes('No @nestjs/* dependencies were found'),
        ),
      ).toBe(true);

      consoleSpy.mockRestore();
    });
  });

  describe('buildNestVersionsWarningMessage', () => {
    it('should return an empty object for one or zero minor versions', () => {
      const dependencies = [
        { packageName: '@nestjs/core', name: 'core', value: '1.2.3' },
        { packageName: '@nestjs/common', name: 'common', value: '1.2.4' },
      ];
      const result = (infoAction as any).buildNestVersionsWarningMessage(
        dependencies,
      );
      expect(result).toEqual({});
    });

    it('should return an object only with whitelisted dependencies', () => {
      const dependencies = [
        { packageName: '@nestjs/core', name: 'core', value: '1.2.3' },
        { packageName: '@nestjs/common', name: 'common', value: '1.2.4' },
        {
          packageName: '@nestjs/schematics',
          name: 'schematics',
          value: '1.2.4',
        },
        {
          packageName: '@nestjs/platform-express',
          name: 'platform-express',
          value: '1.2.4',
        },
        {
          packageName: '@nestjs/platform-fastify',
          name: 'platform-fastify',
          value: '1.2.4',
        },
        {
          packageName: '@nestjs/platform-socket.io',
          name: 'platform-socket.io',
          value: '1.2.4',
        },
        {
          packageName: '@nestjs/platform-ws',
          name: 'platform-ws',
          value: '2.1.0',
        },
        {
          packageName: '@nestjs/websockets',
          name: 'websockets',
          value: '2.1.0',
        },
        { packageName: '@nestjs/test1', name: 'test1', value: '1.2.4' },
        { packageName: '@nestjs/test2', name: 'test2', value: '1.2.4' },
      ];
      const result = (infoAction as any).buildNestVersionsWarningMessage(
        dependencies,
      );
      const expected = {
        '1': [
          { packageName: '@nestjs/core', name: 'core', value: '1.2.3' },
          { packageName: '@nestjs/common', name: 'common', value: '1.2.4' },
          {
            packageName: '@nestjs/schematics',
            name: 'schematics',
            value: '1.2.4',
          },
          {
            packageName: '@nestjs/platform-express',
            name: 'platform-express',
            value: '1.2.4',
          },
          {
            packageName: '@nestjs/platform-fastify',
            name: 'platform-fastify',
            value: '1.2.4',
          },
          {
            packageName: '@nestjs/platform-socket.io',
            name: 'platform-socket.io',
            value: '1.2.4',
          },
        ],
        '2': [
          {
            packageName: '@nestjs/platform-ws',
            name: 'platform-ws',
            value: '2.1.0',
          },
          {
            packageName: '@nestjs/websockets',
            name: 'websockets',
            value: '2.1.0',
          },
        ],
      };
      expect(result).toEqual(expected);
    });

    it('should group dependencies by minor versions and sort them in descending order', () => {
      const dependencies = [
        {
          name: 'schematics',
          packageName: '@nestjs/schematics',
          value: '1.2.3',
        },
        {
          name: 'platform-express',
          packageName: '@nestjs/platform-express',
          value: '1.2.4',
        },
        {
          name: 'platform-fastify',
          packageName: '@nestjs/platform-fastify',
          value: '2.1.0',
        },
        {
          packageName: '@nestjs/platform-socket.io',
          name: 'platform-socket.io',
          value: '1.2$$.4',
        },
        {
          packageName: '@nestjs/websockets',
          name: 'websockets',
          value: '^2.*&1.0',
        },
        {
          name: 'platform-socket.io',
          packageName: '@nestjs/platform-socket.io',
          value: '2.0.1',
        },
      ];

      const result = (infoAction as any).buildNestVersionsWarningMessage(
        dependencies,
      );
      const expected = {
        '2': [
          {
            name: 'platform-fastify',
            packageName: '@nestjs/platform-fastify',
            value: '2.1.0',
          },
          {
            packageName: '@nestjs/websockets',
            name: 'websockets',
            value: '^2.*&1.0',
          },
          {
            name: 'platform-socket.io',
            packageName: '@nestjs/platform-socket.io',
            value: '2.0.1',
          },
        ],
        '1': [
          {
            name: 'schematics',
            packageName: '@nestjs/schematics',
            value: '1.2.3',
          },
          {
            name: 'platform-express',
            packageName: '@nestjs/platform-express',
            value: '1.2.4',
          },
          {
            packageName: '@nestjs/platform-socket.io',
            name: 'platform-socket.io',
            value: '1.2$$.4',
          },
        ],
      };

      expect(result).toEqual(expected);
    });
  });

  describe('handle --json', () => {
    const defaultReadFileMock = () => '{"version": "1.2.3"}';
    const defaultManagerFactoryMock = () => ({
      name: 'MockedPackageManager',
      version: vi.fn(() => '1.0.0'),
    });

    beforeEach(() => {
      vi.mocked(readFileSync).mockImplementation(defaultReadFileMock as any);
      vi.mocked(PackageManagerFactory.find).mockImplementation(
        defaultManagerFactoryMock as any,
      );
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.mocked(readFileSync).mockImplementation(defaultReadFileMock as any);
      vi.mocked(PackageManagerFactory.find).mockImplementation(
        defaultManagerFactoryMock as any,
      );
    });

    it('outputs valid ANSI-free JSON with sorted normalized packages', async () => {
      vi.spyOn(process, 'cwd').mockReturnValue('/mock-project');
      const projectPkgPath = join('/mock-project', 'package.json').replace(
        /\\/g,
        '/',
      );
      vi.mocked(PackageManagerFactory.find).mockResolvedValue({
        name: 'PNPM',
        version: vi.fn().mockResolvedValue('9.1.0\n'),
      } as any);
      vi.mocked(readFileSync).mockImplementation(((filePath: string) => {
        const normalized = String(filePath).replace(/\\/g, '/');
        if (normalized.endsWith('node_modules/@nestjs/core/package.json')) {
          return JSON.stringify({ version: '11.0.2' });
        }
        if (normalized.endsWith('node_modules/@nestjs/common/package.json')) {
          return JSON.stringify({ version: '11.0.1' });
        }
        if (normalized === projectPkgPath) {
          return JSON.stringify({
            dependencies: {
              '@nestjs/core': '^11.0.0',
              '@nestjs/common': '^11.0.0',
              rxjs: '^7.8.0',
            },
            devDependencies: {
              '@nestjs/schematics': '~11.5.0',
            },
          });
        }
        if (
          normalized.endsWith('/package.json') &&
          !normalized.includes('node_modules')
        ) {
          return JSON.stringify({ version: '12.0.15' });
        }
        throw new Error('ENOENT');
      }) as any);

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await infoAction.handle({ json: true });

      expect(infoSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledTimes(1);

      const raw = String(logSpy.mock.calls[0][0]);
      expect(raw).not.toMatch(/\x1b\[/);

      const parsed = JSON.parse(raw);
      expect(Object.keys(parsed)).toEqual([
        'system',
        'cli',
        'packages',
        'warnings',
      ]);
      expect(parsed.system).toEqual({
        os: expect.stringMatching(/\w\s+\d/),
        node: process.version,
        packageManager: {
          name: 'pnpm',
          version: '9.1.0',
        },
      });
      expect(parsed.cli).toEqual({ version: '12.0.15' });
      expect(Object.keys(parsed.packages)).toEqual([
        '@nestjs/common',
        '@nestjs/core',
        '@nestjs/schematics',
      ]);
      expect(parsed.packages).toEqual({
        '@nestjs/common': '11.0.1',
        '@nestjs/core': '11.0.2',
        '@nestjs/schematics': '11.5.0',
      });
      expect(parsed.warnings).toEqual({});
    });

    it('returns packages: null when project package.json cannot be read', async () => {
      vi.spyOn(process, 'cwd').mockReturnValue('/missing-project');
      const projectPkgPath = join('/missing-project', 'package.json');
      vi.mocked(readFileSync).mockImplementation(((filePath: string) => {
        if (String(filePath) === projectPkgPath) {
          throw new Error('ENOENT');
        }
        return JSON.stringify({ version: '12.0.15' });
      }) as any);

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await infoAction.handle({ json: true });

      expect(errorSpy).not.toHaveBeenCalled();
      const parsed = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(parsed.cli).toEqual({ version: '12.0.15' });
      expect(parsed.packages).toBeNull();
      expect(parsed.warnings).toEqual({});
    });

    it('returns packages: {} when package.json has no @nestjs/* dependencies', async () => {
      vi.mocked(readFileSync).mockImplementation(() =>
        JSON.stringify({
          version: '1.0.0',
          dependencies: { express: '^4.0.0' },
        }),
      );

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await infoAction.handle({ json: true });

      const parsed = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(parsed.packages).toEqual({});
      expect(parsed.warnings).toEqual({});
    });

    it('returns packageManager.version: null when manager.version() fails', async () => {
      vi.mocked(PackageManagerFactory.find).mockResolvedValue({
        name: 'NPM',
        version: vi.fn().mockRejectedValue(new Error('not found')),
      } as any);

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await infoAction.handle({ json: true });

      expect(errorSpy).not.toHaveBeenCalled();
      const parsed = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(parsed.system.packageManager).toEqual({
        name: 'npm',
        version: null,
      });
    });

    it('includes grouped major-version warnings without padded UI names', async () => {
      vi.mocked(readFileSync).mockImplementation(((filePath: string) => {
        const normalized = String(filePath).replace(/\\/g, '/');
        if (
          normalized.endsWith('/package.json') &&
          !normalized.includes('node_modules')
        ) {
          return JSON.stringify({
            version: '12.0.15',
            dependencies: {
              '@nestjs/core': '^11.0.0',
              '@nestjs/common': '^10.4.0',
            },
          });
        }
        throw new Error('ENOENT');
      }) as any);

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await infoAction.handle({ json: true });

      const parsed = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(parsed.warnings).toEqual({
        '11': [{ packageName: '@nestjs/core', version: '11.0.0' }],
        '10': [{ packageName: '@nestjs/common', version: '10.4.0' }],
      });
    });

    it('keeps human-readable output when json is false', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

      await infoAction.handle({ json: false });

      expect(logSpy).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalled();
    });
  });
});
