import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeLimits } from '../../src/core/limits.js';

/**
 * Security property: limits.cpu_ms is a processor-time budget for untrusted
 * guest code. A guest that busy-loops must be stopped once it has used about
 * that much CPU, even when limits.timeout_ms is much larger. The wall-clock
 * timeout is a separate cap. Docker's --cpus value (cpu_ms/1000) is a core
 * count, not this budget, so these tests run the real language entrypoints
 * with the same stdin limits object the sandbox writes.
 *
 * Allowance covers whole-second processor rlimits (the kernel signals the
 * process at a one-second boundary) plus a little scheduling noise. It is
 * far below the wall-clock timeout, so a runner that only sleeps until
 * timeout_ms still fails.
 *
 * Go is not covered. Its entrypoint sets RLIMIT_CPU before it execs the
 * guest (runners/go/entrypoint.py). Node, PHP, and Ruby share the missing
 * processor-time cap and are all executed below.
 */

const CPU_SLACK_MS = 1500;
const HZ = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim());
const REPO_ROOT = path.resolve(__dirname, '../../..');
const SANITIZED_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

interface LanguageCase {
  language: 'ruby' | 'node' | 'php' | 'python';
  bin: string;
  entry: string;
  file: string;
  code: string;
}

const LANGUAGES: LanguageCase[] = [
  {
    language: 'ruby',
    bin: 'ruby',
    entry: 'runners/ruby/entrypoint.sh',
    file: 'main.rb',
    code: "STDOUT.sync = true\nputs 'started'\nloop { }\n"
  },
  {
    language: 'node',
    bin: 'node',
    entry: 'runners/node/entrypoint.sh',
    file: 'main.js',
    code: "console.log('started');\nwhile (true) {}\n"
  },
  {
    language: 'php',
    bin: 'php',
    entry: 'runners/php/entrypoint.sh',
    file: 'main.php',
    code: "<?php\necho \"started\\n\";\nflush();\nwhile (true) {}\n"
  },
  {
    language: 'python',
    bin: 'python3',
    entry: 'runners/python/entrypoint.sh',
    file: 'main.py',
    code: "import sys\nprint('started', flush=True)\nwhile True:\n    pass\n"
  }
];

interface RunOutcome {
  cpuMs: number;
  wallMs: number;
  guestStarted: boolean;
  stoppedByHarness: boolean;
  stderr: string;
  stdout: string;
}

function binaryOnSanitizedPath(name: string): string | undefined {
  for (const dir of SANITIZED_PATH.split(':')) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

function ensureInterpreter(name: string): string {
  const existing = binaryOnSanitizedPath(name);
  if (existing) {
    return existing;
  }
  if (name !== 'node') {
    throw new Error(`${name} is not on the runner PATH (${SANITIZED_PATH})`);
  }
  const target = process.execPath;
  execFileSync('sudo', ['ln', '-sfn', target, '/usr/local/bin/node']);
  const linked = binaryOnSanitizedPath('node');
  if (!linked) {
    throw new Error(`unable to place node on ${SANITIZED_PATH}`);
  }
  return linked;
}

function readCpuTicks(pid: number): number {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const marker = stat.lastIndexOf(')');
    if (marker < 0) {
      return 0;
    }
    const fields = stat.slice(marker + 2).trim().split(/\s+/);
    const utime = Number(fields[11] ?? 0);
    const stime = Number(fields[12] ?? 0);
    if (!Number.isFinite(utime) || !Number.isFinite(stime)) {
      return 0;
    }
    return utime + stime;
  } catch {
    return 0;
  }
}

function childPids(pid: number): number[] {
  try {
    return fs
      .readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((value) => Number(value));
  } catch {
    return [];
  }
}

function walkTree(pid: number, seen: Set<number>, visit: (pid: number) => void): void {
  if (seen.has(pid)) {
    return;
  }
  seen.add(pid);
  visit(pid);
  for (const child of childPids(pid)) {
    walkTree(child, seen, visit);
  }
}

function treeCpuMs(pid: number): number {
  let ticks = 0;
  walkTree(pid, new Set<number>(), (current) => {
    ticks += readCpuTicks(current);
  });
  return (ticks * 1000) / HZ;
}

function guestVisible(pid: number, fileName: string): boolean {
  let found = false;
  walkTree(pid, new Set<number>(), (current) => {
    if (found) {
      return;
    }
    try {
      const cmdline = fs.readFileSync(`/proc/${current}/cmdline`);
      const text = cmdline.toString('utf8');
      if (text.includes(fileName)) {
        found = true;
      }
    } catch {
      // process exited between the walk and the read
    }
  });
  return found;
}

function ensureWorkMountPoint(): void {
  if (!fs.existsSync('/work') || !fs.statSync('/work').isDirectory()) {
    execFileSync('sudo', ['mkdir', '-p', '/work']);
  }
}

/**
 * Run one real entrypoint. The process tree is the same one the container
 * runs: the entrypoint reads a limits object on stdin, chdirs to /work, and
 * execs the guest. CPU time is sampled from /proc for the whole tree.
 */
async function runGuest(language: LanguageCase, limits: { cpu_ms: number; timeout_ms: number }): Promise<RunOutcome> {
  const interpreter = ensureInterpreter(language.bin);
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-budget-'));
  fs.writeFileSync(path.join(workdir, language.file), language.code);
  const spec = JSON.stringify({
    id: 'cpu-budget',
    args: [],
    env: {},
    limits: {
      timeout_ms: limits.timeout_ms,
      cpu_ms: limits.cpu_ms,
      memory_mb: 256,
      max_output_bytes: 1024 * 1024
    }
  });
  const entry = path.join(REPO_ROOT, language.entry);
  const harnessMs = Math.max(limits.timeout_ms, 0) + 3000;
  const script = [
    'set -euo pipefail',
    `mount --bind ${shellQuote(workdir)} /work`,
    `exec ${shellQuote(interpreter)} ${shellQuote(entry)}`
  ].join('\n');

  const child = spawn('unshare', ['--user', '--map-root-user', '--mount', 'bash', '-c', script], {
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  child.stdin?.end(spec);

  const stderrChunks: Buffer[] = [];
  const stdoutChunks: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk);
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    stdoutChunks.push(chunk);
  });

  const started = Date.now();
  let cpuMs = 0;
  let guestStarted = false;
  let stoppedByHarness = false;

  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (!child.pid) {
        return;
      }
      cpuMs = Math.max(cpuMs, treeCpuMs(child.pid));
      guestStarted = guestStarted || guestVisible(child.pid, language.file);
      if (Date.now() - started > harnessMs) {
        stoppedByHarness = true;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }
    }, 20);
    child.on('exit', () => {
      if (child.pid) {
        cpuMs = Math.max(cpuMs, treeCpuMs(child.pid));
      }
      clearInterval(timer);
      resolve();
    });
  });

  const stdout = Buffer.concat(stdoutChunks).toString('utf8');
  const usagePath = path.join(workdir, 'usage.json');
  if (fs.existsSync(usagePath) || stdout.includes('started')) {
    guestStarted = true;
  }
  const wallMs = Date.now() - started;
  fs.rmSync(workdir, { recursive: true, force: true });
  return {
    cpuMs,
    wallMs,
    guestStarted,
    stoppedByHarness,
    stderr: Buffer.concat(stderrChunks).toString('utf8'),
    stdout
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function expectBudgetHeld(outcome: RunOutcome, cpuMs: number): void {
  const detail = `cpuMs=${Math.round(outcome.cpuMs)} wallMs=${outcome.wallMs} guestStarted=${outcome.guestStarted} stoppedByHarness=${outcome.stoppedByHarness} stdout=${outcome.stdout.slice(0, 120)} stderr=${outcome.stderr.slice(0, 300)}`;
  const launchFailed = /ENOENT|LoadError|No such file or directory|command not found/i.test(outcome.stderr);
  // A zero budget may kill the guest before a sample sees it. A missing
  // interpreter, or a budget of at least one second with no guest, does not.
  const startedOrImmediateStop =
    outcome.guestStarted || (cpuMs < 1000 && outcome.cpuMs < CPU_SLACK_MS && outcome.wallMs < CPU_SLACK_MS && !launchFailed);
  if (!startedOrImmediateStop || outcome.stoppedByHarness || launchFailed || outcome.cpuMs >= cpuMs + CPU_SLACK_MS) {
    throw new Error(
      `processor-time budget of ${cpuMs}ms was not enforced (allowance ${CPU_SLACK_MS}ms). ${detail}`
    );
  }
}

beforeAll(() => {
  ensureWorkMountPoint();
  for (const language of LANGUAGES) {
    ensureInterpreter(language.bin);
  }
});

describe('processor-time budget', () => {
  jest.setTimeout(120000);

  it('accepts a cpu budget far below the wall-clock maximum', () => {
    const limits = mergeLimits({ cpu_ms: 1000, timeout_ms: 10000 });
    expect(limits.cpu_ms).toBe(1000);
    expect(limits.timeout_ms).toBe(10000);
  });

  it.each(LANGUAGES.filter((language) => language.language !== 'python'))(
    '$language guest cannot occupy a core until timeout_ms when cpu_ms is smaller',
    async (language) => {
      const outcome = await runGuest(language, { cpu_ms: 1000, timeout_ms: 6000 });
      expectBudgetHeld(outcome, 1000);
    }
  );

  it('python guest is held to the cpu_ms budget', async () => {
    const python = LANGUAGES.find((language) => language.language === 'python');
    if (!python) {
      throw new Error('missing python case');
    }
    const outcome = await runGuest(python, { cpu_ms: 1000, timeout_ms: 6000 });
    expectBudgetHeld(outcome, 1000);
  });

  it.each(LANGUAGES.filter((language) => language.language !== 'python'))(
    '$language guest cannot treat a zero cpu_ms budget as the wall-clock timeout',
    async (language) => {
      const outcome = await runGuest(language, { cpu_ms: 0, timeout_ms: 4000 });
      expectBudgetHeld(outcome, 0);
    }
  );

  it('a negative timeout does not let a ruby guest run past its cpu budget', async () => {
    const ruby = LANGUAGES.find((language) => language.language === 'ruby');
    if (!ruby) {
      throw new Error('missing ruby case');
    }
    const outcome = await runGuest(ruby, { cpu_ms: 1000, timeout_ms: -1 });
    expectBudgetHeld(outcome, 1000);
  });
});
