import { execSync, spawnSync } from 'child_process';
import { readdirSync, readFileSync } from 'fs';

export function treeKillSync(pid: number, signal?: string | number): void {
  if (process.platform === 'win32') {
    taskkill(pid);
    return;
  }

  const children = getAllChildren(pid);
  children.forEach(function (pid) {
    killPid(pid, signal);
  });

  killPid(pid, signal);
  return;
}

function getAllPid(): {
  pid: number;
  ppid: number;
}[] {
  const result = spawnSync('ps', ['-A', '-o', 'pid,ppid'], {
    encoding: 'utf-8',
    stdio: 'pipe',
  });

  if (
    result.error ||
    (result.status != null && result.status !== 0) ||
    !result.stdout
  ) {
    return process.platform === 'linux' ? getAllPidFromProc() : [];
  }

  const rows = result.stdout.trim().split('\n').slice(1);

  return rows
    .map(function (row) {
      const parts = row.match(/\s*(\d+)\s*(\d+)/);

      if (parts === null) {
        return null;
      }

      return {
        pid: Number(parts[1]),
        ppid: Number(parts[2]),
      };
    })
    .filter(<T>(input: null | undefined | T): input is T => {
      return input != null;
    });
}

function getAllPidFromProc(): { pid: number; ppid: number }[] {
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }

  const pids: { pid: number; ppid: number }[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf-8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen === -1) {
        continue;
      }
      const fields = stat
        .slice(closeParen + 1)
        .trim()
        .split(/\s+/);
      if (fields.length >= 2 && /^\d+$/.test(fields[1])) {
        pids.push({ pid: Number(entry), ppid: Number(fields[1]) });
      }
    } catch {
      // Ignore processes that exit or cannot be read mid-scan.
    }
  }

  return pids;
}

function getAllChildren(pid: number) {
  const allpid = getAllPid();

  const ppidHash: {
    [key: number]: number[];
  } = {};

  const result: number[] = [];

  allpid.forEach(function (item) {
    ppidHash[item.ppid] = ppidHash[item.ppid] || [];
    ppidHash[item.ppid].push(item.pid);
  });

  const find = function (pid: number) {
    ppidHash[pid] = ppidHash[pid] || [];
    ppidHash[pid].forEach(function (childPid) {
      result.push(childPid);
      find(childPid);
    });
  };

  find(pid);
  return result;
}

function killPid(pid: number, signal?: string | number) {
  try {
    process.kill(pid, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw err;
    }
  }
}

function taskkill(pid: number) {
  try {
    execSync('taskkill /pid ' + pid + ' /T /F', { stdio: 'pipe' });
  } catch (err) {
    // The process can also exit on its own before or while taskkill runs, for
    // example when the app crashes or when Ctrl+C reached every process
    // attached to the console. The exit code depends on the moment (128, 255).
    if (isRunning(pid)) {
      throw err;
    }
  }
}

function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
