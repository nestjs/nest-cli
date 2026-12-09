import { describe, it, expect, vi, afterAll, Mock } from 'vitest';
import * as fs from 'fs';
import { dirname } from 'path';
import {
  BunPackageManager,
  NpmPackageManager,
  PackageManagerFactory,
  PnpmPackageManager,
  YarnPackageManager,
} from '../../../lib/package-managers/index.js';

vi.mock('fs', () => ({
  promises: {
    readdir: vi.fn(),
  },
}));

describe('PackageManagerFactory', () => {
  afterAll(() => {
    vi.clearAllMocks();
  });

  describe('.prototype.find()', () => {
    it('should return NpmPackageManager when no lock file is found', async () => {
      (fs.promises.readdir as Mock).mockResolvedValue([]);

      const whenPackageManager = PackageManagerFactory.find();
      await expect(whenPackageManager).resolves.toBeInstanceOf(
        NpmPackageManager,
      );
    });

    it('should return YarnPackageManager when "yarn.lock" file is found', async () => {
      (fs.promises.readdir as Mock).mockResolvedValue(['yarn.lock']);

      const whenPackageManager = PackageManagerFactory.find();
      await expect(whenPackageManager).resolves.toBeInstanceOf(
        YarnPackageManager,
      );
    });

    it('should return PnpmPackageManager when "pnpm-lock.yaml" file is found', async () => {
      (fs.promises.readdir as Mock).mockResolvedValue(['pnpm-lock.yaml']);

      const whenPackageManager = PackageManagerFactory.find();
      await expect(whenPackageManager).resolves.toBeInstanceOf(
        PnpmPackageManager,
      );
    });

    it('should return BunPackageManager when "bun.lock" file is found', async () => {
      (fs.promises.readdir as Mock).mockResolvedValue(['bun.lock']);

      const whenPackageManager = PackageManagerFactory.find();
      await expect(whenPackageManager).resolves.toBeInstanceOf(
        BunPackageManager,
      );
    });

    it('should return BunPackageManager when "bun.lockb" file is found', async () => {
      (fs.promises.readdir as Mock).mockResolvedValue(['bun.lockb']);

      const whenPackageManager = PackageManagerFactory.find();
      await expect(whenPackageManager).resolves.toBeInstanceOf(
        BunPackageManager,
      );
    });

    it('should fall back to NpmPackageManager when readdir rejects', async () => {
      (fs.promises.readdir as Mock).mockRejectedValue(
        Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
      );

      const whenPackageManager = PackageManagerFactory.find();
      await expect(whenPackageManager).resolves.toBeInstanceOf(
        NpmPackageManager,
      );
    });

    it('should find the shared pnpm lockfile above a workspace package', async () => {
      const workspace = dirname(dirname(process.cwd()));
      (fs.promises.readdir as Mock).mockImplementation(async (path) =>
        path === workspace ? ['pnpm-workspace.yaml', 'pnpm-lock.yaml'] : [],
      );

      await expect(PackageManagerFactory.find()).resolves.toBeInstanceOf(
        PnpmPackageManager,
      );
    });

    it.each(['package-lock.json', 'npm-shrinkwrap.json', '.git'])(
      'should stop at %s before using a parent package manager',
      async (marker) => {
        const readDirectory = fs.promises.readdir as Mock;
        readDirectory.mockClear();
        readDirectory.mockImplementation(async (path) =>
          path === process.cwd() ? [marker] : ['pnpm-lock.yaml'],
        );

        await expect(PackageManagerFactory.find()).resolves.toBeInstanceOf(
          NpmPackageManager,
        );
        expect(readDirectory).toHaveBeenCalledTimes(1);
      },
    );

    describe('when there are all supported lock files', () => {
      it('should prioritize "yarn.lock" file over all the others lock files', async () => {
        (fs.promises.readdir as Mock).mockResolvedValue([
          'pnpm-lock.yaml',
          'package-lock.json',
          'bun.lock',
          'bun.lockb',
          // This is intentionally the last element in this array
          'yarn.lock',
        ]);

        const whenPackageManager = PackageManagerFactory.find();
        await expect(whenPackageManager).resolves.toBeInstanceOf(
          YarnPackageManager,
        );
      });
    });
  });
});
