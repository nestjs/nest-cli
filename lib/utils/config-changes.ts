import { patchCoordinates } from '@mattbusel/throng-review/coordinates';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const configFiles = [
  'package.json',
  'nest-cli.json',
  'tsconfig.json',
  'tsconfig.build.json',
];

export async function configChanges(cwd: string): Promise<string[]> {
  // Worktree against HEAD includes staged and unstaged changes exactly once.
  const { stdout } = await run(
    'git',
    [
      '--literal-pathspecs',
      'diff',
      '--relative',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--no-renames',
      '--no-prefix',
      '--unified=0',
      'HEAD',
      '--',
      ...configFiles,
    ],
    { cwd, windowsHide: true },
  );
  const result: string[] = [];
  for (const section of stdout.split(/^diff --git /m)) {
    const name = configFiles.find((file) =>
      section.startsWith(file + ' ' + file + '\n'),
    );
    if (!name) continue;
    let added = 0;
    let removed = 0;
    let first: number | undefined;
    for (const row of patchCoordinates(section)) {
      if (row.type === 'added') {
        first ??= row.newLine;
        added++;
      } else if (row.type === 'removed') {
        removed++;
      }
    }
    // Only print known paths and numeric locations. Never include config values.
    const location = first === undefined ? name : name + ':' + first;
    result.push(
      added || removed
        ? location + ' (+' + added + ' -' + removed + ')'
        : name + ' (no text changes)',
    );
  }
  return result;
}
