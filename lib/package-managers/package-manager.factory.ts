import * as fs from 'fs';
import { dirname } from 'path';
import { AbstractPackageManager } from './abstract.package-manager.js';
import { NpmPackageManager } from './npm.package-manager.js';
import { PackageManager } from './package-manager.js';
import { YarnPackageManager } from './yarn.package-manager.js';
import { PnpmPackageManager } from './pnpm.package-manager.js';
import { BunPackageManager } from './bun.package-manager.js';

export class PackageManagerFactory {
  public static create(name: PackageManager | string): AbstractPackageManager {
    switch (name) {
      case PackageManager.NPM:
        return new NpmPackageManager();
      case PackageManager.YARN:
        return new YarnPackageManager();
      case PackageManager.PNPM:
        return new PnpmPackageManager();
      case PackageManager.BUN:
        return new BunPackageManager();
      default:
        throw new Error(`Package manager ${name} is not managed.`);
    }
  }

  public static async find(): Promise<AbstractPackageManager> {
    const DEFAULT_PACKAGE_MANAGER = PackageManager.NPM;

    try {
      let directory = process.cwd();
      while (true) {
        const files = await fs.promises.readdir(directory);
        if (files.includes('yarn.lock')) {
          return this.create(PackageManager.YARN);
        }
        if (files.includes('pnpm-lock.yaml')) {
          return this.create(PackageManager.PNPM);
        }
        if (files.includes('bun.lock') || files.includes('bun.lockb')) {
          return this.create(PackageManager.BUN);
        }

        const parent = dirname(directory);
        if (
          parent === directory ||
          files.includes('package-lock.json') ||
          files.includes('npm-shrinkwrap.json') ||
          files.includes('.git')
        ) {
          break;
        }
        directory = parent;
      }

      return this.create(DEFAULT_PACKAGE_MANAGER);
    } catch {
      return this.create(DEFAULT_PACKAGE_MANAGER);
    }
  }
}
