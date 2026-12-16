import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync, chmodSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const launchScript = `#!/bin/bash
set -eu
ROOT="$1"
WORK="$2"
INTERP="$3"
ENTRY="$4"
mkdir -p "$ROOT/work" "$ROOT/dev" "$ROOT/proc" "$ROOT/tmp"
mount --bind "$WORK" "$ROOT/work"
for d in bin sbin lib lib64 usr etc opt agent; do
  if [ -d "/$d" ]; then
    mkdir -p "$ROOT/$d"
    mount --bind "/$d" "$ROOT/$d"
  fi
done
for n in null zero urandom random; do
  if [ -e "/dev/$n" ]; then
    touch "$ROOT/dev/$n"
    mount --bind "/dev/$n" "$ROOT/dev/$n"
  fi
done
mount -t proc proc "$ROOT/proc"
printf '%s' "$SPEC" | chroot "$ROOT" "$INTERP" "$ENTRY"
`;

function runEntrypoint({ interpreter, entrypoint, fileName, source, timeoutMs, memoryMb, cpuMs, deadlineMs }) {
  const root = mkdtempSync(path.join(tmpdir(), 'ce-root-'));
  const work = mkdtempSync(path.join(tmpdir(), 'ce-work-'));
  const scriptDir = mkdtempSync(path.join(tmpdir(), 'ce-sh-'));
  const script = path.join(scriptDir, 'launch.sh');
  writeFileSync(path.join(work, fileName), source);
  writeFileSync(script, launchScript);
  chmodSync(script, 0o755);
  mkdirSync(root, { recursive: true });

  const spec = JSON.stringify({
    args: [],
    env: {},
    limits: {
      timeout_ms: timeoutMs,
      memory_mb: memoryMb,
      cpu_ms: cpuMs,
      max_output_bytes: 1024 * 1024
    }
  });

  const child = spawn(
    'unshare',
    ['--user', '--map-root-user', '--mount', '--pid', '--fork', 'bash', script, root, work, interpreter, entrypoint],
    {
      detached: true,
      env: { ...process.env, SPEC: spec },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );

  const stdout = [];
  const stderr = [];
  child.stdout.on('data', (chunk) => stdout.push(chunk));
  child.stderr.on('data', (chunk) => stderr.push(chunk));

  let settled = false;
  let killedByHarness = false;
  const started = Date.now();
  const exitPromise = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      settled = true;
      resolve({ code, signal });
    });
  });

  const timer = setTimeout(() => {
    if (!settled) {
      killedByHarness = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  }, deadlineMs);

  return exitPromise.then((result) => {
    clearTimeout(timer);
    const elapsedMs = Date.now() - started;
    const spawned = existsSync(path.join(work, 'spawned.txt'));
    rmSync(root, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
    rmSync(scriptDir, { recursive: true, force: true });
    return {
      ...result,
      elapsedMs,
      killedByHarness,
      spawned,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8')
    };
  });
}

function assertReleased(result, timeoutMs) {
  assert.equal(
    result.killedByHarness,
    false,
    `runner was still blocked after ${result.elapsedMs}ms with a ${timeoutMs}ms wall-clock limit ` +
      `(helper started: ${result.spawned}). stderr=${JSON.stringify(result.stderr)} stdout=${JSON.stringify(result.stdout)}`
  );
  assert.ok(
    result.spawned,
    `runner exited in ${result.elapsedMs}ms before the helper inherited the output pipes. ` +
      `stderr=${JSON.stringify(result.stderr)}`
  );
}

const goSource = `package main
import (
  "os"
  "os/exec"
)
func main() {
  cmd := exec.Command("sleep", "120")
  cmd.Stdout = os.Stdout
  cmd.Stderr = os.Stderr
  if err := cmd.Start(); err != nil {
    os.Exit(2)
  }
  if err := os.WriteFile("spawned.txt", []byte("1"), 0644); err != nil {
    os.Exit(3)
  }
}
`;

const pythonSource = `import subprocess
proc = subprocess.Popen(["sleep", "120"])
open("spawned.txt", "w").write(str(proc.pid))
`;

const rubySource = `pid = Process.spawn("sleep", "120")
File.write("spawned.txt", pid.to_s)
`;

const phpSource = `<?php
$proc = proc_open(["sleep", "120"], [1 => STDOUT, 2 => STDERR], $pipes);
if (!is_resource($proc)) {
  exit(2);
}
file_put_contents("spawned.txt", "1");
`;

test('go runner releases the wall-clock limit when a helper inherits its pipes', async () => {
  const timeoutMs = 1000;
  const result = await runEntrypoint({
    interpreter: 'python3',
    entrypoint: path.join(repoRoot, 'runners/go/entrypoint.py'),
    fileName: 'main.go',
    source: goSource,
    timeoutMs,
    memoryMb: 512,
    cpuMs: 20000,
    deadlineMs: 20000
  });
  assertReleased(result, timeoutMs);
});

test('python runner releases the wall-clock limit when a helper inherits its pipes', async () => {
  const timeoutMs = 1000;
  const result = await runEntrypoint({
    interpreter: 'python3',
    entrypoint: path.join(repoRoot, 'runners/python/entrypoint.sh'),
    fileName: 'main.py',
    source: pythonSource,
    timeoutMs,
    memoryMb: 512,
    cpuMs: 20000,
    deadlineMs: 8000
  });
  assertReleased(result, timeoutMs);
});

test('ruby runner releases the wall-clock limit when a helper inherits its pipes', async () => {
  const timeoutMs = 1000;
  const result = await runEntrypoint({
    interpreter: 'ruby',
    entrypoint: path.join(repoRoot, 'runners/ruby/entrypoint.sh'),
    fileName: 'main.rb',
    source: rubySource,
    timeoutMs,
    memoryMb: 512,
    cpuMs: 20000,
    deadlineMs: 8000
  });
  assertReleased(result, timeoutMs);
});

test('php runner releases the wall-clock limit when a helper inherits its pipes', async () => {
  const timeoutMs = 1000;
  const result = await runEntrypoint({
    interpreter: 'php',
    entrypoint: path.join(repoRoot, 'runners/php/entrypoint.sh'),
    fileName: 'main.php',
    source: phpSource,
    timeoutMs,
    memoryMb: 512,
    cpuMs: 20000,
    deadlineMs: 8000
  });
  assertReleased(result, timeoutMs);
});
