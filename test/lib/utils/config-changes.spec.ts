import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { configChanges } from '../../../lib/utils/config-changes.js';

it('reports only tracked config locations and counts across staged and unstaged edits', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'nest-info-'));
  try {
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd });
    const put = (file: string, content: string) =>
      writeFileSync(join(cwd, file), content);
    git('init', '-q');
    put('nest-cli.json', '{\n  "a": 1\n}\n');
    put('tsconfig.json', '{\n  "b": true\n}\n');
    put('other.ts', 'before');
    git('add', '.');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'base',
    );
    expect(await configChanges(cwd)).toEqual([]);
    put('nest-cli.json', '{\n  "secret": "never echo"\n}\n');
    git('add', 'nest-cli.json');
    put('tsconfig.json', '{\n}\n');
    put('other.ts', 'after');
    expect(await configChanges(cwd)).toEqual([
      'nest-cli.json:2 (+1 -1)',
      'tsconfig.json (+0 -1)',
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
