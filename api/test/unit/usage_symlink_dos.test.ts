import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const here = __dirname;
const repoRoot = path.resolve(here, '../../..');
const apiRoot = path.resolve(here, '../..');
const entrypoint = path.join(repoRoot, 'runners/go/entrypoint.py');
const seccompProfile = path.join(repoRoot, 'seccomp/default.json');

const LIE_C = `#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>

typedef long (*syscall_fn)(long, ...);
static syscall_fn real_syscall;
static const char *decoy;

static int is_usage(const char *p) {
  size_t n;
  const char *suf = "/usage.json";
  size_t m = 11;
  if (!p) return 0;
  n = strlen(p);
  return n >= m && memcmp(p + n - m, suf, m) == 0;
}

/* Node's fs.stat/lstat reach the kernel through libc syscall(SYS_statx).
   Reporting a regular file here while the real open follows the symlink
   is the check-then-use window. */
long syscall(long n, ...) {
  va_list ap;
  long a1, a2, a3, a4, a5, a6;
  if (!real_syscall) {
    real_syscall = (syscall_fn)dlsym(RTLD_NEXT, "syscall");
    decoy = getenv("USAGE_STAT_DECOY");
  }
  va_start(ap, n);
  a1 = va_arg(ap, long);
  a2 = va_arg(ap, long);
  a3 = va_arg(ap, long);
  a4 = va_arg(ap, long);
  a5 = va_arg(ap, long);
  a6 = va_arg(ap, long);
  va_end(ap);
  if (n == 332 && decoy && is_usage((const char *)a2)) {
    a2 = (long)decoy;
  }
  return real_syscall(n, a1, a2, a3, a4, a5, a6);
}
`;

const DENY_C = `#define _GNU_SOURCE
#include <errno.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

int main(int argc, char **argv) {
  struct sock_filter filter[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_symlink, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_symlinkat, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog prog = {
    .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
    .filter = filter,
  };
  if (argc < 2) return 2;
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return 3;
  if (syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &prog) != 0) return 4;
  execvp(argv[1], argv + 1);
  return 5;
}
`;

interface Outcome {
  settled: boolean;
  killed: boolean;
  reason: string;
  statusText: string;
  canaryLied: boolean | null;
  result: {
    settled?: boolean;
    status?: string;
    error?: string;
    usage?: { wall_ms?: number; cpu_ms?: number; max_rss_mb?: number };
    canaryLied?: boolean;
  } | null;
  log: string;
}

function readRssKb(pid: number): number | null {
  try {
    const text = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = text.match(/^VmRSS:\s+(\d+)\s+kB/m);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function killGroup(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}

describe('usage.json collection', () => {
  let tools: string;
  let lieSo: string;
  let denyBin: string;
  let decoy: string;

  beforeAll(() => {
    tools = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-dos-tools-'));
    lieSo = path.join(tools, 'usage-lie.so');
    denyBin = path.join(tools, 'deny-symlink');
    decoy = path.join(tools, 'decoy.json');
    fs.writeFileSync(decoy, '{"wall_ms":1,"cpu_ms":1,"max_rss_mb":1}');
    const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
    fs.writeFileSync(`${lieSo}.c`, LIE_C);
    const lie = spawnSync('gcc', ['-shared', '-fPIC', '-o', lieSo, `${lieSo}.c`, '-ldl'], { encoding: 'utf8' });
    if (lie.status !== 0) throw new Error(lie.stderr);
    fs.writeFileSync(`${denyBin}.c`, DENY_C);
    const deny = spawnSync('gcc', ['-O2', '-o', denyBin, `${denyBin}.c`], { encoding: 'utf8' });
    if (deny.status !== 0) throw new Error(deny.stderr);
    fs.chmodSync(denyBin, 0o755);
  });

  afterAll(() => {
    spawnSyncUmount();
    fs.rmSync(tools, { recursive: true, force: true });
  });

  afterEach(() => {
    spawnSyncUmount();
  });

  function spawnSyncUmount(): void {
    const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
    spawnSync('sudo', ['-n', 'umount', '/work'], { encoding: 'utf8' });
    spawnSync('sudo', ['-n', 'umount', '-l', '/work'], { encoding: 'utf8' });
  }

  async function runCase(mode: 'control' | 'timeout' | 'success' | 'race'): Promise<Outcome> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `usage-dos-${mode}-`));
    const shimDir = path.join(dir, 'bin');
    const workRoot = path.join(dir, 'sandbox');
    const heartbeat = path.join(dir, 'heartbeat');
    const resultPath = path.join(dir, 'result.json');
    const statusPath = path.join(dir, 'guest-status');
    const canary = path.join(dir, 'canary', 'usage.json');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.mkdirSync(workRoot, { recursive: true });
    fs.writeFileSync(heartbeat, '0');
    fs.writeFileSync(
      path.join(shimDir, 'docker'),
      dockerShim(statusPath),
      { mode: 0o755 }
    );

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DISABLE_SANDBOX_SECURITY: '1',
      HOST_SANDBOX_DIR: '',
      PATH: `${shimDir}:${process.env.PATH ?? ''}`,
      DOS_HEARTBEAT: heartbeat,
      DOS_RESULT: resultPath,
      DOS_CANARY: mode === 'race' ? canary : '',
      DOS_WORK_ROOT: workRoot,
      DOS_MODE: mode,
      GUEST_STATUS: statusPath,
      GO_ENTRYPOINT: entrypoint,
      DENY_SYMLINK: denyBin,
      SECCOMP_PROFILE: seccompProfile,
      USAGE_STAT_DECOY: decoy
    };
    if (mode === 'race') {
      env.LD_PRELOAD = lieSo;
    } else {
      delete env.LD_PRELOAD;
    }

    const child = spawn(
      process.execPath,
      ['--loader', 'ts-node/esm', path.join(here, 'usage_symlink_dos_child.ts')],
      {
        cwd: apiRoot,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    let log = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      log += chunk.toString('utf8');
      if (log.length > 8000) log = log.slice(-8000);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      log += chunk.toString('utf8');
      if (log.length > 8000) log = log.slice(-8000);
    });

    const started = Date.now();
    let baseline: number | null = null;
    let killed = false;
    let reason = '';
    let lastBeat = 0;

    const finished = await new Promise<boolean>((resolve) => {
      const timer = setInterval(() => {
        if (child.exitCode !== null || child.signalCode !== null) {
          clearInterval(timer);
          resolve(true);
          return;
        }
        const now = Date.now();
        let beat = 0;
        try {
          beat = Number(fs.readFileSync(heartbeat, 'utf8'));
        } catch {
          beat = 0;
        }
        if (beat > 0) {
          if (baseline === null && child.pid) {
            baseline = readRssKb(child.pid);
          }
          if (lastBeat > 0 && now - beat > 1000) {
            killed = true;
            reason = 'event loop stopped while usage.json was being read';
            killGroup(child);
            clearInterval(timer);
            resolve(false);
            return;
          }
          lastBeat = beat;
        } else if (now - started > 20000) {
          killed = true;
          reason = 'api process never started';
          killGroup(child);
          clearInterval(timer);
          resolve(false);
          return;
        }
        if (child.pid && baseline !== null) {
          const rss = readRssKb(child.pid);
          if (rss !== null && rss > baseline + 64 * 1024) {
            killed = true;
            reason = `api process rss grew from ${baseline}kB to ${rss}kB while reading usage.json`;
            killGroup(child);
            clearInterval(timer);
            resolve(false);
            return;
          }
        }
        if (now - started > 45000) {
          killed = true;
          reason = 'run did not finish';
          killGroup(child);
          clearInterval(timer);
          resolve(false);
        }
      }, 40);
      child.on('exit', () => {
        clearInterval(timer);
        resolve(true);
      });
    });

    if (!finished) {
      await new Promise((r) => setTimeout(r, 100));
    }

    let statusText = '';
    try {
      statusText = fs.readFileSync(statusPath, 'utf8').trim();
    } catch {
      statusText = '';
    }
    let canaryLied: boolean | null = null;
    try {
      const flag = fs.readFileSync(`${canary}.lied`, 'utf8').trim();
      canaryLied = flag === 'yes';
    } catch {
      canaryLied = null;
    }
    let result: Outcome['result'] = null;
    try {
      result = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as Outcome['result'];
    } catch {
      result = null;
    }

    spawnSyncUmount();
    try {
      const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
      spawnSync('sudo', ['-n', 'rm', '-rf', dir], { encoding: 'utf8' });
    } catch {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    return {
      settled: Boolean(result?.settled) && !killed,
      killed,
      reason,
      statusText,
      canaryLied,
      result,
      log
    };
  }

  function expectAttackStopped(outcome: Outcome, mode: string): void {
    const detail = `${mode} reason=${outcome.reason} status=${outcome.statusText} result=${JSON.stringify(outcome.result)} log=${outcome.log.slice(-1500)}`;
    expect({ killed: outcome.killed, reason: outcome.reason, detail }).toEqual({
      killed: false,
      reason: '',
      detail
    });
    expect(outcome.settled).toBe(true);
    if (outcome.statusText.startsWith('error') || outcome.statusText === '') {
      throw new Error(`guest did not run the payload: ${detail}`);
    }
    const usage = outcome.result?.usage;
    if (usage) {
      expect(typeof usage.wall_ms).toBe('number');
      expect(Number.isFinite(usage.wall_ms)).toBe(true);
      expect(Number.isFinite(usage.cpu_ms)).toBe(true);
      expect(Number.isFinite(usage.max_rss_mb)).toBe(true);
    }
  }

  it('still records usage from a regular file', async () => {
    const outcome = await runCase('control');
    expectAttackStopped(outcome, 'control');
    expect(outcome.statusText.startsWith('regular')).toBe(true);
    expect(typeof outcome.result?.usage?.wall_ms).toBe('number');
  }, 60000);

  it('does not block or allocate without bound when a timed-out Go program symlinks usage.json at an endless device', async () => {
    const outcome = await runCase('timeout');
    expectAttackStopped(outcome, 'timeout');
  }, 60000);

  it('does not block or allocate without bound when a finished Go program symlinks usage.json at an endless device', async () => {
    const outcome = await runCase('success');
    expectAttackStopped(outcome, 'success');
  }, 60000);

  it('does not follow usage.json when a stat of the path and the open disagree', async () => {
    const outcome = await runCase('race');
    const detail = `canary=${outcome.canaryLied} status=${outcome.statusText} log=${outcome.log.slice(-800)}`;
    expect({ lied: outcome.canaryLied, detail }).toEqual({ lied: true, detail });
    expectAttackStopped(outcome, 'race');
  }, 60000);
});

function dockerShim(statusPath: string): string {
  return `#!/bin/bash
set -u
status_file="\${GUEST_STATUS:?}"
entry="\${GO_ENTRYPOINT:?}"
deny_bin="\${DENY_SYMLINK:?}"
src=""
user=""
seccomp=""
args=("$@")
i=0
while [ $i -lt \${#args[@]} ]; do
  a="\${args[$i]}"
  if [ "$a" = "--mount" ]; then
    m="\${args[$((i+1))]}"
    src=$(printf '%s' "$m" | sed -n 's/.*src=\\([^,]*\\).*/\\1/p')
    i=$((i+2))
    continue
  fi
  if [ "$a" = "--user" ]; then
    user="\${args[$((i+1))]}"
    i=$((i+2))
    continue
  fi
  case "$a" in
    --user=*) user="\${a#--user=}"; i=$((i+1)); continue ;;
  esac
  if [ "$a" = "--security-opt" ]; then
    opt="\${args[$((i+1))]}"
    case "$opt" in
      seccomp=*) seccomp="\${opt#seccomp=}" ;;
    esac
    i=$((i+2))
    continue
  fi
  i=$((i+1))
done
if [ -z "$src" ]; then
  echo "error missing mount" > "$status_file"
  exit 1
fi
deny=0
if [ -n "$seccomp" ] && [ -f "$seccomp" ]; then
  if ! python3 - "$seccomp" << 'PY'
import json, sys
profile = json.load(open(sys.argv[1]))
allowed = []
for rule in profile.get("syscalls", []):
    if rule.get("action") == "SCMP_ACT_ALLOW":
        allowed.extend(rule.get("names") or [])
sys.exit(0 if ("symlink" in allowed or "symlinkat" in allowed) else 1)
PY
  then
    deny=1
  fi
fi
run_as_root=1
if [ -n "$user" ] && [ "$user" != "0" ] && [ "$user" != "root" ]; then
  run_as_root=0
fi
spec=$(cat)
sudo -n mkdir -p /work
sudo -n chown -R root:root "$src"
sudo -n chmod -R a+rX "$src"
sudo -n find "$src" -type d -exec chmod 755 {} +
sudo -n mount --bind "$src" /work
cleanup() {
  sudo -n umount /work 2>/dev/null || sudo -n umount -l /work 2>/dev/null || true
}
trap cleanup EXIT
cmd=(python3 "$entry")
if [ "$deny" = "1" ]; then
  cmd=("$deny_bin" python3 "$entry")
fi
set +e
if [ "$run_as_root" = "1" ]; then
  printf '%s' "$spec" | sudo -n env -u LD_PRELOAD PATH="$PATH" HOME=/work "\${cmd[@]}"
  ec=$?
else
  uid="$user"
  if ! printf '%s' "$uid" | grep -Eq '^[0-9]+$'; then
    uid=$(id -u "$user" 2>/dev/null || true)
    if [ -z "$uid" ]; then uid=1000; fi
  fi
  printf '%s' "$spec" | sudo -n -u "#$uid" env -u LD_PRELOAD PATH="$PATH" HOME=/work "\${cmd[@]}"
  ec=$?
fi
set -e
if [ -L "$src/usage.json" ]; then
  echo "left_symlink $(readlink "$src/usage.json")" > "$status_file"
elif [ -f "$src/usage.json" ]; then
  echo "regular" > "$status_file"
elif [ "$run_as_root" = "0" ] || [ "$deny" = "1" ]; then
  echo "blocked" > "$status_file"
else
  echo "error missing usage.json" > "$status_file"
fi
exit "$ec"
`.split('"$status_file"').join(`"${statusPath}"`);
}
