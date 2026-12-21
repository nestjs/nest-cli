import { readFileSync } from 'fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InfoAction } from '../../actions/info.action.js';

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

  describe('json', () => {
    it('should print the details as JSON with installed and requested versions', async () => {
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({
          version: '1.2.3',
          dependencies: { '@nestjs/core': '^12.0.0', rxjs: '^7.8.0' },
          devDependencies: { '@nestjs/testing': '^12.0.0' },
        }),
      );
      vi.spyOn(infoAction as any, 'readInstalledVersion').mockImplementation(
        (packageName) =>
          packageName === '@nestjs/core' ? '12.7.4' : undefined,
      );
      const consoleSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

      await infoAction.handle({ json: true });

      expect(consoleSpy).toHaveBeenCalledTimes(1);
      const info = JSON.parse(consoleSpy.mock.calls[0][0]);
      expect(info.cli).toEqual({ version: '1.2.3' });
      expect(info.system.packageManager).toEqual({
        name: 'mockedpackagemanager',
        version: '1.0.0',
      });
      expect(info.packages).toEqual({
        '@nestjs/core': { installed: '12.7.4', requested: '^12.0.0' },
        '@nestjs/testing': { installed: null, requested: '^12.0.0' },
      });

      consoleSpy.mockRestore();
      vi.mocked(readFileSync).mockReturnValue('{"version": "1.2.3"}');
    });
  });

  describe('displayNestVersions', () => {
    it('should print the installed version next to the requested one', () => {
      vi.spyOn(infoAction as any, 'readInstalledVersion').mockImplementation(
        (packageName) =>
          packageName === '@nestjs/core' ? '12.7.4' : undefined,
      );
      const consoleSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

      (infoAction as any).displayNestVersions({
        '@nestjs/core': { version: '^12.0.0' },
        '@nestjs/testing': { version: '~12.1.0' },
      });

      const messages = consoleSpy.mock.calls.map((call) => call.join(' '));
      expect(messages).toContain(
        'core version    : 12.7.4 (requested ^12.0.0)',
      );
      expect(messages).toContain(
        'testing version : not installed (requested ~12.1.0)',
      );

      consoleSpy.mockRestore();
    });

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

  describe('collectNestDependencies', () => {
    it('should list only the packages of the @nestjs scope', () => {
      const dependencies = (infoAction as any).collectNestDependencies({
        '@nestjs/core': { version: '^11.0.0' },
        '@nestjs-modules/mailer': { version: '^2.0.2' },
        '@nestjsx/crud': { version: '^5.0.0' },
      });

      expect(
        dependencies.map((dependency: any) => dependency.packageName),
      ).toEqual(['@nestjs/core']);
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
});
