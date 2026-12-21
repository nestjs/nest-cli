import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type SourceWatcher,
  watchSources,
} from '../../../../lib/compiler/native/source-watcher.js';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('watchSources', () => {
  let dir: string;
  let watcher: SourceWatcher | undefined;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'nest-watch-session-')));
    mkdirSync(join(dir, 'src'));
  });

  afterEach(async () => {
    await watcher?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('finds files saved or renamed before the watcher was ready', async () => {
    const saved = join(dir, 'src/saved.ts');
    const renamed = join(dir, 'src/renamed.ts');
    const added = join(dir, 'src/added.ts');
    writeFileSync(join(dir, 'src/untouched.ts'), '');
    writeFileSync(join(dir, 'src/before.ts'), '');
    // Start times are rounded down to a whole second.
    await wait(1_100);

    const startedAt = Date.now();
    writeFileSync(saved, '');
    writeFileSync(join(dir, 'src/ignored.ts'), '');
    renameSync(join(dir, 'src/before.ts'), renamed);

    const onChange = vi.fn();
    const onMissedChange = vi.fn();
    watcher = watchSources({
      root: dir,
      startedAt,
      isIgnored: (path) => path.endsWith('ignored.ts'),
      onChange,
      onMissedChange,
    });
    await vi.waitFor(() => expect(onMissedChange).toHaveBeenCalledTimes(2), {
      timeout: 20_000,
    });
    expect(onMissedChange.mock.calls.flat().sort()).toEqual([renamed, saved]);

    // A later file is an ordinary event, or found by the last search if the
    // operating system is slow to start delivering events.
    await wait(2_000);
    writeFileSync(added, '');
    await vi.waitFor(
      () =>
        expect([
          ...onChange.mock.calls.map(([, path]) => path),
          ...onMissedChange.mock.calls.flat(),
        ]).toContain(added),
      { timeout: 20_000 },
    );
  }, 45_000);
});
