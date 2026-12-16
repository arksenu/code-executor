import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DockerSandbox } from "../../src/core/sandbox.js";
import type { SandboxRunSpec } from "../../src/core/types.js";
import { Logger } from "../../src/util/logger.js";

/**
 * Security property: a guest that exits after starting another process which
 * inherits the runner's stdout and stderr pipes must not keep the runner
 * open past the configured wall-clock timeout, and that process must not
 * keep running afterwards.
 *
 * The PHP, Python, Ruby, and Go runners wait for those pipes to close after
 * the direct child stops, and they signal only that direct child. Node's
 * runner returns on the direct child's exit event and is not covered here.
 */

const repoRoot = path.resolve(__dirname, "../../..");
const TIMEOUT_MS = 800;
const SLACK_MS = 3500;

jest.setTimeout(60000);

function markerToken(): string {
  return `burner-${crypto.randomBytes(8).toString("hex")}`;
}

function pidsWithMarker(marker: string): number[] {
  const found: number[] = [];
  let entries: string[] = [];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    try {
      const cmd = fs.readFileSync(`/proc/${entry}/cmdline`);
      if (cmd.includes(marker)) {
        found.push(Number(entry));
      }
    } catch {
      // Process exited while we were reading /proc.
    }
  }
  return found;
}

function killPids(pids: number[]) {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(
  predicate: () => boolean,
  budgetMs: number,
): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await sleep(50);
  }
  return predicate();
}

interface RunnerCase {
  interpreter: string;
  entrypoint: string;
  fileName: string;
  code: string;
}

function specJson(): string {
  return JSON.stringify({
    id: "timeout-reap",
    args: [],
    env: {},
    limits: {
      timeout_ms: TIMEOUT_MS,
      cpu_ms: 20000,
      memory_mb: 512,
      max_output_bytes: 1024 * 1024,
    },
  });
}

/**
 * Run a runner entrypoint as it runs inside its image: the guest tree is pid 1
 * of a new pid namespace, with the work directory bind-mounted at /work.
 * Returns once the entrypoint has exited, or when `deadlineMs` elapses.
 */
async function runEntrypoint(
  entry: RunnerCase,
  deadlineMs: number,
): Promise<{ exited: boolean; elapsedMs: number }> {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "reap-"));
  fs.mkdirSync(path.join(hostDir, "tmp"));
  fs.mkdirSync(path.join(hostDir, "outputs"));
  fs.writeFileSync(path.join(hostDir, entry.fileName), entry.code);
  const entrypoint = path.join(repoRoot, entry.entrypoint);
  const child = spawn(
    "unshare",
    [
      "--user",
      "--map-root-user",
      "--mount",
      "--pid",
      "--fork",
      "--mount-proc",
      "bash",
      "-c",
      'mkdir -p /work && mount --bind "$1" /work && exec "$2" "$3"',
      "bash",
      hostDir,
      entry.interpreter,
      entrypoint,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stdin.write(specJson());
  child.stdin.end();
  child.stdout.resume();
  child.stderr.resume();
  const started = Date.now();
  let exited = false;
  try {
    exited = await waitFor(() => !alive(child.pid!), deadlineMs);
  } finally {
    if (alive(child.pid!)) {
      killPids([child.pid!]);
    }
  }
  return { exited, elapsedMs: Date.now() - started };
}

function shellGrandchild(marker: string): string {
  return `echo started > /work/grandchild.started; while true; do :; done # ${marker}`;
}

function phpShellProgram(marker: string): string {
  const script = shellGrandchild(marker)
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'");
  return `<?php
$proc = proc_open(
    ['sh', '-c', '${script}'],
    [0 => ['file', '/dev/null', 'r'], 1 => STDOUT, 2 => STDERR],
    $pipes
);
if (!is_resource($proc)) { fwrite(STDERR, "spawn failed\\n"); exit(2); }
exit(0);
`;
}

function phpInterpreterProgram(marker: string): string {
  return `<?php
$proc = proc_open(
    ['php', '-r', 'file_put_contents("/work/grandchild.started", "started\\n"); while (true) {} /* ${marker} */'],
    [0 => ['file', '/dev/null', 'r'], 1 => STDOUT, 2 => STDERR],
    $pipes
);
if (!is_resource($proc)) { fwrite(STDERR, "spawn failed\\n"); exit(2); }
exit(0);
`;
}

function pythonProgram(marker: string): string {
  const script = shellGrandchild(marker);
  return `import subprocess, sys
proc = subprocess.Popen(
    ["sh", "-c", ${JSON.stringify(script)}],
    stdout=sys.stdout,
    stderr=sys.stderr,
    stdin=subprocess.DEVNULL,
)
if proc.pid is None:
    raise SystemExit(2)
raise SystemExit(0)
`;
}

function rubyProgram(marker: string): string {
  const script = shellGrandchild(marker);
  return `pid = spawn("sh", "-c", ${JSON.stringify(script)}, in: "/dev/null", out: $stdout, err: $stderr)
exit(pid ? 0 : 2)
`;
}

function goProgram(marker: string): string {
  const script = shellGrandchild(marker);
  return `package main

import (
    "os"
    "os/exec"
)

func main() {
    cmd := exec.Command("sh", "-c", ${JSON.stringify(script)})
    cmd.Stdout = os.Stdout
    cmd.Stderr = os.Stderr
    if err := cmd.Start(); err != nil {
        os.Exit(2)
    }
    os.Exit(0)
}
`;
}

async function expectGrandchildReaped(
  entry: RunnerCase,
  marker: string,
  startupBudgetMs: number,
) {
  const child = startEntrypoint(entry);
  try {
    const sawGrandchild = await waitFor(
      () =>
        pidsWithMarker(marker).length > 0 ||
        fs.existsSync(path.join(child.hostDir, "grandchild.started")),
      startupBudgetMs,
    );
    expect(sawGrandchild).toBe(true);
    const finished = await waitFor(() => !alive(child.proc.pid!), SLACK_MS);
    await sleep(200);
    expect(finished).toBe(true);
    expect(pidsWithMarker(marker)).toEqual([]);
  } finally {
    killPids([child.proc.pid!, ...pidsWithMarker(marker)]);
    await sleep(100);
    try {
      fs.rmSync(child.hostDir, { recursive: true, force: true });
    } catch {
      // The guest directory can still be busy while a killed process exits.
    }
  }
}

function writeFileAsRoot(target: string, contents: string | Buffer) {
  try {
    fs.writeFileSync(target, contents);
    fs.chmodSync(target, 0o755);
    return;
  } catch {
    const proc = spawnSync("sudo", ["tee", target], { input: contents });
    if (proc.status !== 0) {
      throw new Error(`unable to write ${target}`);
    }
    const mode = spawnSync("sudo", ["chmod", "755", target]);
    if (mode.status !== 0) {
      throw new Error(`unable to chmod ${target}`);
    }
  }
}

function removeFileAsRoot(target: string) {
  try {
    fs.rmSync(target, { force: true });
  } catch {
    spawnSync("sudo", ["rm", "-f", target]);
  }
}

/** Put `docker` on the PATH the process was started with, which is what the launcher searches. */
function installDockerCommand(contents: string): () => void {
  const target = "/usr/local/bin/docker";
  const backup = fs.existsSync(target) ? fs.readFileSync(target) : null;
  writeFileAsRoot(target, contents);
  return () => {
    if (backup) {
      writeFileAsRoot(target, backup);
    } else {
      removeFileAsRoot(target);
    }
  };
}

function startEntrypoint(entry: RunnerCase): {
  proc: ChildProcess;
  hostDir: string;
} {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "reap-"));
  fs.mkdirSync(path.join(hostDir, "tmp"));
  fs.mkdirSync(path.join(hostDir, "outputs"));
  fs.writeFileSync(path.join(hostDir, entry.fileName), entry.code);
  const proc = spawn(
    "unshare",
    [
      "--user",
      "--map-root-user",
      "--mount",
      "--pid",
      "--fork",
      "--mount-proc",
      "bash",
      "-c",
      'mkdir -p /work && mount --bind "$1" /work && exec "$2" "$3"',
      "bash",
      hostDir,
      entry.interpreter,
      path.join(repoRoot, entry.entrypoint),
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  proc.stdin.write(specJson());
  proc.stdin.end();
  proc.stdout.resume();
  proc.stderr.resume();
  return { proc, hostDir };
}

describe("runner wall-clock timeout reaps inherited-pipe grandchildren", () => {
  it("stops a PHP guest that leaves a busy shell holding its pipes", async () => {
    const marker = markerToken();
    await expectGrandchildReaped(
      {
        interpreter: "php",
        entrypoint: "runners/php/entrypoint.sh",
        fileName: "main.php",
        code: phpShellProgram(marker),
      },
      marker,
      3000,
    );
  });

  it("stops a PHP guest that leaves another PHP process holding its pipes", async () => {
    const marker = markerToken();
    await expectGrandchildReaped(
      {
        interpreter: "php",
        entrypoint: "runners/php/entrypoint.sh",
        fileName: "main.php",
        code: phpInterpreterProgram(marker),
      },
      marker,
      3000,
    );
  });

  it("still enforces the wall-clock timeout when the PHP guest itself does not exit", async () => {
    const started = Date.now();
    const outcome = await runEntrypoint(
      {
        interpreter: "php",
        entrypoint: "runners/php/entrypoint.sh",
        fileName: "main.php",
        code: "<?php while (true) {}",
      },
      TIMEOUT_MS + SLACK_MS,
    );
    expect(outcome.exited).toBe(true);
    expect(outcome.elapsedMs).toBeGreaterThan(TIMEOUT_MS / 2);
    expect(outcome.elapsedMs).toBeLessThan(TIMEOUT_MS + SLACK_MS);
    expect(Date.now() - started).toBeLessThan(TIMEOUT_MS + SLACK_MS + 1000);
  });

  it("stops a Python guest that leaves a busy shell holding its pipes", async () => {
    const marker = markerToken();
    await expectGrandchildReaped(
      {
        interpreter: "python3",
        entrypoint: "runners/python/entrypoint.sh",
        fileName: "main.py",
        code: pythonProgram(marker),
      },
      marker,
      3000,
    );
  });

  it("stops a Ruby guest that leaves a busy shell holding its pipes", async () => {
    const marker = markerToken();
    await expectGrandchildReaped(
      {
        interpreter: "ruby",
        entrypoint: "runners/ruby/entrypoint.sh",
        fileName: "main.rb",
        code: rubyProgram(marker),
      },
      marker,
      4000,
    );
  });

  it("stops a Go guest that leaves a busy shell holding its pipes", async () => {
    const marker = markerToken();
    await expectGrandchildReaped(
      {
        interpreter: "python3",
        entrypoint: "runners/go/entrypoint.py",
        fileName: "main.go",
        code: goProgram(marker),
      },
      marker,
      20000,
    );
  });

  it("does not leave the sandbox launcher waiting after the PHP timeout", async () => {
    const marker = markerToken();
    const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-reap-"));
    const workdir = path.join(workRoot, "run");
    const entrypoint = path.join(repoRoot, "runners/php/entrypoint.sh");
    const previousDisable = process.env.DISABLE_SANDBOX_SECURITY;
    process.env.DISABLE_SANDBOX_SECURITY = "1";
    const restoreDocker = installDockerCommand(`#!/bin/bash
src=""
for arg in "$@"; do
  case "$arg" in
    type=bind,src=*,dst=/work)
      src=\${arg#type=bind,src=}
      src=\${src%,dst=/work}
      ;;
  esac
done
if [ -z "$src" ]; then
  echo "docker shim: missing work mount" >&2
  exit 1
fi
exec unshare --user --map-root-user --mount --pid --fork --mount-proc \\
  bash -c 'mkdir -p /work && mount --bind "$1" /work && exec php "$2"' \\
  bash "$src" ${JSON.stringify(entrypoint)}
`);
    const spec: SandboxRunSpec = {
      id: "reap",
      language: "php",
      code: phpShellProgram(marker),
      args: [],
      env: {},
      workdir,
      limits: {
        timeout_ms: TIMEOUT_MS,
        memory_mb: 256,
        cpu_ms: 20000,
        max_output_bytes: 1024 * 1024,
        max_artifact_bytes: 1024,
        max_artifact_files: 1,
      },
      stagedFiles: [],
    };
    const sandbox = new DockerSandbox(
      { workRoot, seccompProfile: path.join(repoRoot, "seccomp/default.json") },
      new Logger({ test: "timeout-reap" }),
    );
    const runPromise = sandbox.run(spec).then(
      (result) => ({ settled: true as const, result }),
      (error: unknown) => ({ settled: false as const, error }),
    );
    try {
      const sawGrandchild = await waitFor(
        () =>
          fs.existsSync(path.join(workdir, "grandchild.started")) ||
          pidsWithMarker(marker).length > 0,
        5000,
      );
      expect(sawGrandchild).toBe(true);
      const outcome = await Promise.race([
        runPromise,
        sleep(SLACK_MS).then(() => ({
          settled: false as const,
          error: "launcher still waiting",
        })),
      ]);
      await sleep(200);
      expect(outcome.settled).toBe(true);
      expect(pidsWithMarker(marker)).toEqual([]);
    } finally {
      killPids(pidsWithMarker(marker));
      for (const pid of pidsWithMarker(workdir)) {
        killPids([pid]);
      }
      restoreDocker();
      if (previousDisable === undefined) {
        delete process.env.DISABLE_SANDBOX_SECURITY;
      } else {
        process.env.DISABLE_SANDBOX_SECURITY = previousDisable;
      }
      try {
        fs.rmSync(workRoot, { recursive: true, force: true });
      } catch {
        // Guest files can still be busy while a killed process exits.
      }
    }
  });
});
