import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import express from 'express';
import bodyParser from 'body-parser';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Boom from '@hapi/boom';
import { Authenticator } from '../../src/core/auth.js';
import { TokenBucketLimiter } from '../../src/core/rate_limit.js';
import { RunStore } from '../../src/core/run_store.js';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { DockerSandbox } from '../../src/core/sandbox.js';
import { ArtifactStorage } from '../../src/core/storage.js';
import { Logger } from '../../src/util/logger.js';
import { registerRunRoutes } from '../../src/routes/runs.js';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const HZ = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim());

/** Requested processor budget. Far below the wall-clock budget on purpose. */
const CPU_BUDGET_MS = 1000;
/**
 * Wall-clock budget the guest must not be allowed to fill with processor time.
 * Kept well above the one-second granularity of a processor-time rlimit.
 */
const WALL_BUDGET_MS = 4000;
/** Slack for whole-second processor-time accounting. A fix may kill on that grid. */
const ACCOUNTING_SLACK_MS = 1500;

const BUSY_MS = 120_000;

interface RunnerCase {
  language: string;
  interpreter: string;
  entrypoint: string;
  guestFile: string;
  guestSource: string;
  /** Executable the guest invokes, which must sit on the runner's sanitized PATH. */
  guestCommand: string;
}

const RUNNERS: RunnerCase[] = [
  {
    language: 'node',
    interpreter: process.execPath,
    entrypoint: path.join(REPO_ROOT, 'runners/node/entrypoint.sh'),
    guestFile: 'main.js',
    guestSource: `const end = Date.now() + ${BUSY_MS};\nwhile (Date.now() < end) {}\n`,
    guestCommand: 'node'
  },
  {
    language: 'ruby',
    interpreter: 'ruby',
    entrypoint: path.join(REPO_ROOT, 'runners/ruby/entrypoint.sh'),
    guestFile: 'main.rb',
    guestSource: `finish = Process.clock_gettime(Process::CLOCK_MONOTONIC) + ${BUSY_MS / 1000}\nwhile Process.clock_gettime(Process::CLOCK_MONOTONIC) < finish; end\n`,
    guestCommand: 'ruby'
  },
  {
    language: 'php',
    interpreter: 'php',
    entrypoint: path.join(REPO_ROOT, 'runners/php/entrypoint.sh'),
    guestFile: 'main.php',
    guestSource: `<?php\n$end = microtime(true) + ${BUSY_MS / 1000};\nwhile (microtime(true) < $end) {}\n`,
    guestCommand: 'php'
  }
];

interface GuestRun {
  cpuMs: number;
  wallMs: number;
  sawGuest: boolean;
  exitCode: number | null;
}

function defaultPathDirs(): string[] {
  return ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
}

function ensureGuestCommand(command: string): void {
  if (defaultPathDirs().some((dir) => fs.existsSync(path.join(dir, command)))) {
    return;
  }
  const found = execFileSync('bash', ['-lc', `command -v ${command}`], { encoding: 'utf8' }).trim();
  if (!found) {
    throw new Error(`cannot find ${command} to place on the runner PATH`);
  }
  execFileSync('sudo', ['-n', 'ln', '-sfn', found, path.join('/usr/local/bin', command)]);
}

function prepareWorkdir(): void {
  execFileSync('sudo', ['-n', 'mkdir', '-p', '/work']);
  const uid = execFileSync('id', ['-u'], { encoding: 'utf8' }).trim();
  const gid = execFileSync('id', ['-g'], { encoding: 'utf8' }).trim();
  execFileSync('sudo', ['-n', 'chown', `${uid}:${gid}`, '/work']);
}

function readProcStat(pid: number): { ppid: number; cpuMs: number } | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rp = stat.lastIndexOf(')');
    if (rp === -1) {
      return null;
    }
    const rest = stat.slice(rp + 2).trim().split(/\s+/);
    const ppid = Number(rest[1]);
    const utime = Number(rest[11]);
    const stime = Number(rest[12]);
    if (![ppid, utime, stime].every((value) => Number.isFinite(value))) {
      return null;
    }
    return { ppid, cpuMs: ((utime + stime) * 1000) / HZ };
  } catch {
    return null;
  }
}

function descendantCpuMs(rootPid: number): { maxCpuMs: number; sawGuest: boolean } {
  const stats = new Map<number, { ppid: number; cpuMs: number }>();
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) {
      continue;
    }
    const pid = Number(name);
    const stat = readProcStat(pid);
    if (stat) {
      stats.set(pid, stat);
    }
  }
  let maxCpuMs = 0;
  let sawGuest = false;
  const stack = [rootPid];
  const seen = new Set<number>();
  while (stack.length > 0) {
    const current = stack.pop() as number;
    for (const [pid, stat] of stats) {
      if (stat.ppid === current && !seen.has(pid)) {
        seen.add(pid);
        sawGuest = true;
        maxCpuMs = Math.max(maxCpuMs, stat.cpuMs);
        stack.push(pid);
      }
    }
  }
  return { maxCpuMs, sawGuest };
}

async function runGuest(runner: RunnerCase, limits: { cpu_ms: number; timeout_ms: number }): Promise<GuestRun> {
  fs.writeFileSync(path.join('/work', runner.guestFile), runner.guestSource);
  const child: ChildProcess = spawn(runner.interpreter, [runner.entrypoint], {
    stdio: ['pipe', 'pipe', 'pipe']
  });
  child.stdin?.write(
    JSON.stringify({
      limits: {
        ...limits,
        memory_mb: 256,
        max_output_bytes: 64 * 1024
      },
      args: [],
      env: {}
    })
  );
  child.stdin?.end();

  const started = Date.now();
  let maxCpuMs = 0;
  let sawGuest = false;
  await new Promise<void>((resolve, reject) => {
    const timer = setInterval(() => {
      const sample = descendantCpuMs(child.pid ?? -1);
      sawGuest = sawGuest || sample.sawGuest;
      maxCpuMs = Math.max(maxCpuMs, sample.maxCpuMs);
    }, 20);
    const killer = setTimeout(() => {
      child.kill('SIGKILL');
    }, limits.timeout_ms + 8000);
    child.on('error', (err) => {
      clearInterval(timer);
      clearTimeout(killer);
      reject(err);
    });
    child.on('exit', () => {
      clearInterval(timer);
      clearTimeout(killer);
      const sample = descendantCpuMs(child.pid ?? -1);
      sawGuest = sawGuest || sample.sawGuest;
      maxCpuMs = Math.max(maxCpuMs, sample.maxCpuMs);
      resolve();
    });
  });

  return {
    cpuMs: maxCpuMs,
    wallMs: Date.now() - started,
    sawGuest,
    exitCode: child.exitCode
  };
}

function assertProcessorTimeHeld(result: GuestRun): void {
  expect(result.sawGuest).toBe(true);
  // The guest must actually run. A failed spawn would report no processor time.
  expect(result.cpuMs).toBeGreaterThan(200);
  // Processor time stays with the requested CPU budget, not the wall-clock budget.
  expect(result.cpuMs).toBeLessThan(CPU_BUDGET_MS + ACCOUNTING_SLACK_MS);
  expect(result.wallMs).toBeLessThan(WALL_BUDGET_MS - ACCOUNTING_SLACK_MS);
}

describe('processor-time limit', () => {
  beforeAll(() => {
    prepareWorkdir();
    for (const runner of RUNNERS) {
      ensureGuestCommand(runner.guestCommand);
    }
  });

  it.each(RUNNERS)(
    '$language guest processor time stays within the requested cpu budget when the wall-clock budget is larger',
    async (runner) => {
      const result = await runGuest(runner, { cpu_ms: CPU_BUDGET_MS, timeout_ms: WALL_BUDGET_MS });
      assertProcessorTimeHeld(result);
    },
    20_000
  );

  it('rejects non-positive cpu and timeout limits before launching the sandbox', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-limit-'));
    // The launcher looks up `docker` on the process PATH. A Jest-assigned PATH is not
    // what that lookup sees, so the stand-in lives on the default PATH instead.
    const marker = path.join(tmp, 'docker-launched');
    const shim = '/usr/local/bin/docker';
    execFileSync('sudo', ['-n', 'tee', shim], {
      input:
        '#!/bin/sh\ncat >/dev/null\nprintf "%s\\n" "$*" >> ' + JSON.stringify(marker) + '\nexit 0\n'
    });
    execFileSync('sudo', ['-n', 'chmod', '755', shim]);

    const tokens = { 'test-token': { label: 'test', rateLimitRps: 100, burst: 100 } };
    const storage = new ArtifactStorage({
      baseDir: path.join(tmp, 'storage'),
      baseUrl: 'http://localhost:8080',
      signingKey: 'test-signing-key',
      urlTtlSeconds: 600
    });
    const logger = new Logger({ test: 'processor-time' });
    const sandbox = new DockerSandbox(
      {
        workRoot: path.join(tmp, 'sandbox'),
        seccompProfile: path.join(tmp, 'seccomp.json')
      },
      logger
    );
    const orchestrator = new Orchestrator({
      workRoot: path.join(tmp, 'sandbox'),
      artifactStorage: storage,
      sandboxRunner: sandbox,
      logger
    });
    const app = express();
    app.use(bodyParser.json());
    app.use('/v1', new Authenticator({ tokens }).middleware());
    registerRunRoutes(app, {
      orchestrator,
      runStore: new RunStore(),
      limiter: new TokenBucketLimiter(100, 100),
      tokenLimits: tokens
    });
    app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (Boom.isBoom(err)) {
        res.status(err.output.statusCode).json({ error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: message });
    });

    try {
      const accepted = await request(app)
        .post('/v1/runs')
        .set('Authorization', 'Bearer test-token')
        .send({
          language: 'node',
          code: 'while (true) {}\n',
          limits: { cpu_ms: CPU_BUDGET_MS, timeout_ms: 10_000 }
        });
      expect(accepted.status).toBe(200);
      expect(fs.existsSync(marker)).toBe(true);
      fs.rmSync(marker, { force: true });

      for (const limits of [
        { cpu_ms: 0, timeout_ms: WALL_BUDGET_MS },
        { cpu_ms: -1, timeout_ms: WALL_BUDGET_MS },
        { cpu_ms: CPU_BUDGET_MS, timeout_ms: 0 },
        { cpu_ms: CPU_BUDGET_MS, timeout_ms: -1 }
      ]) {
        const rejected = await request(app)
          .post('/v1/runs')
          .set('Authorization', 'Bearer test-token')
          .send({ language: 'node', code: 'while (true) {}\n', limits });
        expect(rejected.status).toBe(400);
        expect(fs.existsSync(marker)).toBe(false);
      }
    } finally {
      execFileSync('sudo', ['-n', 'rm', '-f', shim]);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);
});
