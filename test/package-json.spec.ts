import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, it, expect, beforeAll } from 'vitest';

describe('package.json', () => {
  let packageJson: Record<string, any>;

  beforeAll(() => {
    const content = readFileSync(
      join(__dirname, '..', 'package.json'),
      'utf-8',
    );
    packageJson = JSON.parse(content);
  });

  describe('typescript dependency', () => {
    it('should be the one of the project, not a second copy', () => {
      expect(packageJson.dependencies.typescript).toBeUndefined();
      expect(packageJson.peerDependencies.typescript).toBeDefined();
    });
  });
});
