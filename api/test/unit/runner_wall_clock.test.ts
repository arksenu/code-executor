import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Wall-clock limit vs a descendant that inherits the guest's output pipes.
 *
 * The runners under test are the real entrypoints. Each case submits a program
 * that leaves a descendant holding stdout and stderr, including one that has
 * left the session, and asserts the runner process itself exits within a
 * bounded grace after the configured wall-clock limit.
 *
 * Not covered here:
 * - runners/node/entrypoint.sh returns when its direct child exits, so a
 *   surviving grandchild does not keep that runner blocked.
 * - runners/go/entrypoint.py's compile step uses the same unbounded retry
 *   after a timeout, but the submitted program is not running in that step.
 * - api/src/core/sandbox.ts waits for `docker run` with no deadline of its
 *   own. These tests do not start Docker; they assert the guest runner
 *   returns, which is what allows that wait to finish.
 */

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SLEEP_SECONDS = 40;
const TIMEOUT_MS = 1000;
const GRACE_MS = 6000;
const GO_GRACE_MS = 15000;

interface RunResult {
  exited: boolean;
  wallMs: number;
  code: number | null;
  stderr: string;
}

function ensureWorkMountpoint(): void {
  try {
    fs.accessSync('/work', fs.constants.W_OK);
  } catch {
    execFileSync('sudo', ['mkdir', '-p', '/work']);
    execFileSync('sudo', ['chmod', '1777', '/work']);
    fs.accessSync('/work', fs.constants.W_OK);
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function killPidsBoundTo(workDir: string): void {
  let entries: string[] = [];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    let info = '';
    try {
      info = fs.readFileSync(`/proc/${entry}/mountinfo`, 'utf8');
    } catch {
      continue;
    }
    if (!info.includes(workDir)) {
      continue;
    }
    try {
      process.kill(Number(entry), 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

function runEntrypoint(command: string, filename: string, source: string, graceMs: number): Promise<RunResult> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallclock-'));
  const specPath = path.join(workDir, 'spec.json');
  fs.writeFileSync(path.join(workDir, filename), source);
  fs.writeFileSync(
    specPath,
    JSON.stringify({
      limits: {
        timeout_ms: TIMEOUT_MS,
        memory_mb: 256,
        cpu_ms: 5000,
        max_output_bytes: 1024 * 1024
      }
    })
  );

  const script = [
    'set -e',
    `mount --bind ${shellQuote(workDir)} /work`,
    `exec ${command} < ${shellQuote(specPath)}`
  ].join('\n');

  const child = spawn('unshare', ['--user', '--map-root-user', '--mount', '--fork', 'bash', '-c', script], {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const stderrChunks: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk);
  });

  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const finish = (exited: boolean, code: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }
      killPidsBoundTo(workDir);
      resolve({
        exited,
        wallMs: Date.now() - started,
        code,
        stderr: Buffer.concat(stderrChunks).toString('utf8')
      });
      fs.rmSync(workDir, { recursive: true, force: true });
    };

    const timer = setTimeout(() => finish(false, null), graceMs);
    child.on('exit', (code) => finish(true, code));
    child.on('error', () => finish(false, null));
  });
}

function assertRunnerReturned(result: RunResult, graceMs: number): void {
  if (!result.exited || result.wallMs >= graceMs) {
    throw new Error(
      `runner still blocked after ${result.wallMs}ms (grace ${graceMs}ms), code=${result.code}, stderr=${result.stderr.slice(0, 500)}`
    );
  }
  expect(result.stderr).not.toMatch(
    /Traceback|PHP Warning|PHP Fatal|setsid:|No such file or directory|failed to launch|Compilation failed|imported and not used/
  );
}

const pythonFork = (leaveSession: boolean, parentStays: boolean): string => `import os, time
pid = os.fork()
if pid == 0:
    ${leaveSession ? 'os.setsid()' : 'pass'}
    time.sleep(${SLEEP_SECONDS})
    os._exit(0)
${parentStays ? `time.sleep(${SLEEP_SECONDS})` : 'os._exit(0)'}
`;

const phpDescendant = (parentStays: boolean): string => `<?php
$desc = [0 => ['pipe', 'r'], 1 => STDOUT, 2 => STDERR];
proc_open(['setsid', 'sleep', '${SLEEP_SECONDS}'], $desc, $pipes);
${parentStays ? `sleep(${SLEEP_SECONDS});` : 'exit(0);'}
`;

const rubyDescendant = (leaveSession: boolean, parentStays: boolean): string => `pid = Process.fork
if pid.nil?
  ${leaveSession ? 'Process.setsid' : ''}
  sleep ${SLEEP_SECONDS}
  exit 0
end
${parentStays ? `sleep ${SLEEP_SECONDS}` : 'exit 0'}
`;

const goDescendant = (leaveSession: boolean, parentStays: boolean): string => {
  const imports = ['"os"', '"os/exec"', leaveSession ? '"syscall"' : '', parentStays ? '"time"' : '']
    .filter(Boolean)
    .join('\n  ');
  return `package main

import (
  ${imports}
)

func main() {
  cmd := exec.Command("sleep", "${SLEEP_SECONDS}")
  cmd.Stdout = os.Stdout
  cmd.Stderr = os.Stderr
  ${leaveSession ? 'cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}' : ''}
  _ = cmd.Start()
  ${parentStays ? `time.Sleep(${SLEEP_SECONDS} * time.Second)` : ''}
}
`;
};

describe('runner wall-clock limit holds when a descendant inherits output pipes', () => {
  beforeAll(() => {
    ensureWorkMountpoint();
  });

  it('stops a direct Python sleep at the wall-clock limit', async () => {
    const result = await runEntrypoint(
      `python3 ${shellQuote(path.join(REPO_ROOT, 'runners/python/entrypoint.sh'))}`,
      'main.py',
      `import time\ntime.sleep(${SLEEP_SECONDS})\n`,
      GRACE_MS
    );
    assertRunnerReturned(result, GRACE_MS);
    expect(result.wallMs).toBeGreaterThanOrEqual(TIMEOUT_MS * 0.5);
  }, 20000);

  it('returns when a Python child inherits the pipes and the parent exits', async () => {
    const result = await runEntrypoint(
      `python3 ${shellQuote(path.join(REPO_ROOT, 'runners/python/entrypoint.sh'))}`,
      'main.py',
      pythonFork(false, false),
      GRACE_MS
    );
    assertRunnerReturned(result, GRACE_MS);
  }, 20000);

  it('returns when a Python child leaves the session and the parent exits', async () => {
    const result = await runEntrypoint(
      `python3 ${shellQuote(path.join(REPO_ROOT, 'runners/python/entrypoint.sh'))}`,
      'main.py',
      pythonFork(true, false),
      GRACE_MS
    );
    assertRunnerReturned(result, GRACE_MS);
  }, 20000);

  it('returns when a Python child leaves the session and the parent outlives the limit', async () => {
    const result = await runEntrypoint(
      `python3 ${shellQuote(path.join(REPO_ROOT, 'runners/python/entrypoint.sh'))}`,
      'main.py',
      pythonFork(true, true),
      GRACE_MS
    );
    assertRunnerReturned(result, GRACE_MS);
    expect(result.wallMs).toBeGreaterThanOrEqual(TIMEOUT_MS * 0.5);
  }, 20000);

  it('returns when a Go descendant inherits the pipes and the parent exits', async () => {
    const result = await runEntrypoint(
      `python3 ${shellQuote(path.join(REPO_ROOT, 'runners/go/entrypoint.py'))}`,
      'main.go',
      goDescendant(false, false),
      GO_GRACE_MS
    );
    assertRunnerReturned(result, GO_GRACE_MS);
  }, 30000);

  it('returns when a Go descendant leaves the session and the parent outlives the limit', async () => {
    const result = await runEntrypoint(
      `python3 ${shellQuote(path.join(REPO_ROOT, 'runners/go/entrypoint.py'))}`,
      'main.go',
      goDescendant(true, true),
      GO_GRACE_MS
    );
    assertRunnerReturned(result, GO_GRACE_MS);
    expect(result.wallMs).toBeGreaterThanOrEqual(TIMEOUT_MS * 0.5);
  }, 30000);

  it('returns when a PHP descendant inherits the pipes and the parent exits', async () => {
    const result = await runEntrypoint(
      `php ${shellQuote(path.join(REPO_ROOT, 'runners/php/entrypoint.sh'))}`,
      'main.php',
      phpDescendant(false),
      GRACE_MS
    );
    assertRunnerReturned(result, GRACE_MS);
  }, 20000);

  it('returns when a PHP descendant inherits the pipes and the parent outlives the limit', async () => {
    const result = await runEntrypoint(
      `php ${shellQuote(path.join(REPO_ROOT, 'runners/php/entrypoint.sh'))}`,
      'main.php',
      phpDescendant(true),
      GRACE_MS
    );
    assertRunnerReturned(result, GRACE_MS);
    expect(result.wallMs).toBeGreaterThanOrEqual(TIMEOUT_MS * 0.5);
  }, 20000);

  it('returns when a Ruby descendant inherits the pipes and the parent exits', async () => {
    const result = await runEntrypoint(
      `ruby ${shellQuote(path.join(REPO_ROOT, 'runners/ruby/entrypoint.sh'))}`,
      'main.rb',
      rubyDescendant(false, false),
      GRACE_MS
    );
    assertRunnerReturned(result, GRACE_MS);
  }, 20000);

  it('returns when a Ruby descendant leaves the session and the parent outlives the limit', async () => {
    const result = await runEntrypoint(
      `ruby ${shellQuote(path.join(REPO_ROOT, 'runners/ruby/entrypoint.sh'))}`,
      'main.rb',
      rubyDescendant(true, true),
      GRACE_MS
    );
    assertRunnerReturned(result, GRACE_MS);
    expect(result.wallMs).toBeGreaterThanOrEqual(TIMEOUT_MS * 0.5);
  }, 20000);
});
