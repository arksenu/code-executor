import express from 'express';
import request from 'supertest';
import bodyParser from 'body-parser';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DockerSandbox } from '../../src/core/sandbox.js';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { ArtifactStorage } from '../../src/core/storage.js';
import { Authenticator } from '../../src/core/auth.js';
import { TokenBucketLimiter } from '../../src/core/rate_limit.js';
import { RunStore } from '../../src/core/run_store.js';
import { Logger } from '../../src/util/logger.js';
import { registerRunRoutes } from '../../src/routes/runs.js';

// Shipped compose sets this, which is what lets a guest create a fifo.
process.env.DISABLE_SANDBOX_SECURITY = '1';
delete process.env.HOST_SANDBOX_DIR;

const TOKEN = 'tenant-token';
const IMAGE = process.env.RUNNER_IMAGE_GO ?? 'code-executor-runner-go:latest';
// Compile needs a few seconds; a leaked docker client never exits.
const DEADLINE_MS = 45_000;

const FIFO_AT_USAGE = `package main
import (
  "os"
  "syscall"
)
func main() {
  if err := syscall.Mkfifo("usage.json", 0600); err != nil {
    os.Exit(2)
  }
}
`;

const SYMLINK_TO_FIFO = `package main
import (
  "os"
  "syscall"
)
func main() {
  if err := syscall.Mkfifo("usage.fifo", 0600); err != nil {
    os.Exit(2)
  }
  if err := os.Symlink("usage.fifo", "usage.json"); err != nil {
    os.Exit(2)
  }
}
`;

const HELLO = `package main
import "fmt"
func main() { fmt.Println("ok") }
`;

function cpuMs(): number {
  // --cpus is cpu_ms/1000 and Docker rejects a quota above the host CPU count.
  return Math.min(20_000, Math.max(1, os.cpus().length) * 1000);
}

function limits() {
  return {
    timeout_ms: 8_000,
    memory_mb: 512,
    cpu_ms: cpuMs(),
    max_output_bytes: 1024 * 1024,
    max_artifact_bytes: 1024 * 1024,
    max_artifact_files: 2
  };
}

function runningSandboxContainers(): string[] {
  const out = execFileSync('docker', ['ps', '-q', '--filter', 'name=run_'], { encoding: 'utf8' });
  return out.split('\n').map((line) => line.trim()).filter(Boolean);
}

function dockerClientsOfThisProcess(): number[] {
  let out = '';
  try {
    out = execFileSync('ps', ['-o', 'pid=,comm=', '--ppid', String(process.pid)], { encoding: 'utf8' });
  } catch {
    return [];
  }
  const pids: number[] = [];
  for (const line of out.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\S+)/);
    if (match && match[2] === 'docker') {
      pids.push(Number(match[1]));
    }
  }
  return pids;
}

function reapSandboxes(): void {
  const ids = execFileSync('docker', ['ps', '-aq', '--filter', 'name=run_'], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (ids.length > 0) {
    execFileSync('docker', ['rm', '-f', ...ids], { stdio: 'ignore' });
  }
  for (const pid of dockerClientsOfThisProcess()) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

async function settled<T>(promise: Promise<T>, ms: number): Promise<{ done: true; value: T } | { done: false }> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<{ done: false }>((resolve) => {
    timer = setTimeout(() => resolve({ done: false }), ms);
  });
  const result = await Promise.race([
    promise.then((value) => ({ done: true as const, value })),
    timeout
  ]);
  clearTimeout(timer!);
  return result;
}

interface RunResponse {
  statusCode: number;
  body: { status?: string; exit_code?: number | null; stdout?: string; stderr?: string };
}

function buildApp(workRoot: string): express.Express {
  const storage = new ArtifactStorage({
    baseDir: path.join(workRoot, 'storage'),
    baseUrl: 'http://localhost:8080',
    signingKey: 'test-signing-key',
    urlTtlSeconds: 600
  });
  const sandbox = new DockerSandbox(
    {
      workRoot,
      seccompProfile: path.join(workRoot, 'unused-seccomp.json')
    },
    new Logger({ test: 'sandbox-deadline' })
  );
  const orchestrator = new Orchestrator({
    workRoot,
    artifactStorage: storage,
    sandboxRunner: sandbox,
    logger: new Logger({ test: 'sandbox-deadline' })
  });
  const tokenLimits = { [TOKEN]: { label: 'tenant', rateLimitRps: 5, burst: 10 } };
  const app = express();
  app.use(bodyParser.json({ limit: '1mb' }));
  app.use('/v1', new Authenticator({ tokens: tokenLimits }).middleware());
  registerRunRoutes(app, {
    orchestrator,
    runStore: new RunStore(),
    limiter: new TokenBucketLimiter(5, 10),
    tokenLimits
  });
  app.use((err: { isBoom?: boolean; output?: { statusCode: number }; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err?.isBoom && err.output) {
      res.status(err.output.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: err?.message ?? 'internal_error' });
  });
  return app;
}

function postRun(app: express.Express, code: string): Promise<RunResponse> {
  return request(app)
    .post('/v1/runs')
    .set('Authorization', `Bearer ${TOKEN}`)
    .send({ language: 'go', code, limits: limits() })
    .then((res) => ({ statusCode: res.status, body: res.body as RunResponse['body'] }));
}

describe('sandbox run deadline', () => {
  let workRoot = '';
  let app: express.Express;
  const previousUmask = process.umask();

  beforeAll(() => {
    execFileSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' });
    // The API process owns the workdir. In the shipped image that user is root,
    // so the root Go entrypoint can write /work even with every capability dropped.
    // As a non-root test user, a world-writable workdir is what gives that same
    // entrypoint write access. mkdir follows the process umask.
    process.umask(0o000);
    workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-deadline-'));
    app = buildApp(workRoot);
  });

  afterEach(() => {
    reapSandboxes();
  });

  afterAll(() => {
    reapSandboxes();
    process.umask(previousUmask);
    if (!workRoot) {
      return;
    }
    // The guest and entrypoint run as root, so the workdir contains root-owned files.
    try {
      execFileSync(
        'docker',
        ['run', '--rm', '--mount', `type=bind,src=${workRoot},dst=/clean`, 'alpine:3.20', 'chmod', '-R', 'a+rwX', '/clean'],
        { stdio: 'ignore' }
      );
    } catch {
      // best-effort
    }
    fs.rmSync(workRoot, { recursive: true, force: true });
  });

  async function expectReaped(pending: Promise<RunResponse> | Array<Promise<RunResponse>>) {
    const promises = Array.isArray(pending) ? pending : [pending];
    const outcome = await settled(Promise.all(promises), DEADLINE_MS);
    const containers = runningSandboxContainers();
    const clients = dockerClientsOfThisProcess();
    try {
      expect({
        settled: outcome.done,
        runningContainers: containers,
        dockerClients: clients
      }).toEqual({
        settled: true,
        runningContainers: [],
        dockerClients: []
      });
      if (outcome.done) {
        for (const response of outcome.value) {
          const stderr = response.body.stderr ?? '';
          // These mean the guest never reached the usage path, so the leak was not exercised.
          expect(stderr).not.toContain('Permission denied');
          expect(stderr).not.toContain('Compilation failed');
          // Exit code 2 is the guest reporting that it could not plant the blocking node.
          expect(response.body.exit_code).not.toBe(2);
        }
      }
    } finally {
      reapSandboxes();
      await Promise.race([
        Promise.all(promises.map((p) => p.then(() => undefined, () => undefined))),
        new Promise((resolve) => setTimeout(resolve, 8_000))
      ]);
    }
  }

  it('returns a normal Go run without leaving a container', async () => {
    const outcome = await settled(postRun(app, HELLO), DEADLINE_MS);
    try {
      expect(outcome.done).toBe(true);
      if (outcome.done) {
        expect(outcome.value.statusCode).toBe(200);
        expect(outcome.value.body.status).toBe('succeeded');
      }
      expect(runningSandboxContainers()).toEqual([]);
      expect(dockerClientsOfThisProcess()).toEqual([]);
    } finally {
      reapSandboxes();
    }
  }, 60_000);

  it('reaps the container when guest code leaves a fifo at the usage path', async () => {
    await expectReaped(postRun(app, FIFO_AT_USAGE));
  }, 60_000);

  it('reaps the container when guest code points the usage path at a fifo through a symlink', async () => {
    await expectReaped(postRun(app, SYMLINK_TO_FIFO));
  }, 60_000);

  it('reaps every in-flight run one key is allowed to start together', async () => {
    await expectReaped([postRun(app, FIFO_AT_USAGE), postRun(app, FIFO_AT_USAGE)]);
  }, 60_000);
});
