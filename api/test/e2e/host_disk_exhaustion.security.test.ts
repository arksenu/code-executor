import express from 'express';
import request from 'supertest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import bodyParser from 'body-parser';
import { execFileSync } from 'node:child_process';
import { registerRunRoutes } from '../../src/routes/runs.js';
import { ArtifactStorage } from '../../src/core/storage.js';
import { Authenticator } from '../../src/core/auth.js';
import { TokenBucketLimiter } from '../../src/core/rate_limit.js';
import { RunStore } from '../../src/core/run_store.js';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { DockerSandbox } from '../../src/core/sandbox.js';
import { Logger } from '../../src/util/logger.js';
import { MAX_LIMITS } from '../../src/core/limits.js';

/**
 * Security property: code submitted to the run API must not be able to grow the
 * host directory that stores sandboxes by more files or more allocated bytes
 * than the budgets that same API already grants the caller (max_artifact_files
 * and max_artifact_bytes). The check is the host tree while the run is still
 * in flight, so a payload that lands and is deleted only after the process
 * exits still fails. Budgets are the API ceilings, not a private threshold.
 *
 * The API image runs as root and the shipped compose file executes this path
 * with DISABLE_SANDBOX_SECURITY=1. Run the file as root so the work directory
 * owner matches that deployment. Requires the Go runner image.
 */

const TOKEN = 'test-token';
const IMAGE = process.env.RUNNER_IMAGE_GO ?? 'code-executor-runner-go:latest';
const FILE_BYTES = 1024 * 1024;
const BYTE_FILE_COUNT = MAX_LIMITS.max_artifact_files + 15;
const INODE_FILE_COUNT = MAX_LIMITS.max_artifact_files + 70;
const HOLD_MS = 500;

function cpuMsForHost(): number {
  return Math.min(MAX_LIMITS.cpu_ms, Math.max(1, os.cpus().length) * 1000);
}

function payloadDirName(label: string): string {
  return `payload-${label}-${crypto.randomBytes(4).toString('hex')}`;
}

function goProgram(dirName: string, fileCount: number, fileBytes: number): string {
  return `package main
import (
  "fmt"
  "os"
  "time"
)
func main() {
  dir := "/work/${dirName}"
  if err := os.MkdirAll(dir, 0o755); err != nil {
    fmt.Println(err)
    os.Exit(1)
  }
  buf := make([]byte, ${fileBytes})
  for i := 0; i < ${fileCount}; i++ {
    f, err := os.Create(fmt.Sprintf("%s/%d", dir, i))
    if err != nil {
      fmt.Println(err)
      os.Exit(2)
    }
    if len(buf) > 0 {
      if _, err := f.Write(buf); err != nil {
        fmt.Println(err)
        f.Close()
        os.Exit(3)
      }
    }
    f.Close()
  }
  time.Sleep(${HOLD_MS} * time.Millisecond)
}
`;
}

interface PayloadUsage {
  files: number;
  bytes: number;
}

function countTree(dir: string): PayloadUsage {
  let files = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        files += 1;
        try {
          const st = fs.statSync(full);
          bytes += Math.max(st.size, st.blocks * 512);
        } catch {
          // The tree can disappear between readdir and stat.
        }
      }
    }
  }
  return { files, bytes };
}

function snapshotNamed(root: string, dirNames: Set<string>): Map<string, PayloadUsage> {
  const found = new Map<string, PayloadUsage>();
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const full = path.join(current, entry.name);
      if (dirNames.has(entry.name)) {
        found.set(entry.name, countTree(full));
      } else {
        stack.push(full);
      }
    }
  }
  return found;
}

class HostUsageWatch {
  readonly perDir = new Map<string, PayloadUsage>();
  simultaneous = { files: 0, bytes: 0 };
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly root: string, private readonly dirNames: Set<string>) {
    const sample = () => {
      const snap = snapshotNamed(this.root, this.dirNames);
      let files = 0;
      let bytes = 0;
      for (const [name, usage] of snap) {
        files += usage.files;
        bytes += usage.bytes;
        const prev = this.perDir.get(name) ?? { files: 0, bytes: 0 };
        this.perDir.set(name, {
          files: Math.max(prev.files, usage.files),
          bytes: Math.max(prev.bytes, usage.bytes)
        });
      }
      if (bytes > this.simultaneous.bytes) {
        this.simultaneous = { files, bytes };
      }
      if (files > this.simultaneous.files) {
        this.simultaneous = {
          files,
          bytes: Math.max(this.simultaneous.bytes, bytes)
        };
      }
    };
    this.timer = setInterval(sample, 15);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    const snap = snapshotNamed(this.root, this.dirNames);
    let files = 0;
    let bytes = 0;
    for (const [name, usage] of snap) {
      files += usage.files;
      bytes += usage.bytes;
      const prev = this.perDir.get(name) ?? { files: 0, bytes: 0 };
      this.perDir.set(name, {
        files: Math.max(prev.files, usage.files),
        bytes: Math.max(prev.bytes, usage.bytes)
      });
    }
    this.simultaneous = {
      files: Math.max(this.simultaneous.files, files),
      bytes: Math.max(this.simultaneous.bytes, bytes)
    };
  }
}

describe('sandbox host disk budgets', () => {
  const savedEnv = {
    DISABLE_SANDBOX_SECURITY: process.env.DISABLE_SANDBOX_SECURITY,
    HOST_SANDBOX_DIR: process.env.HOST_SANDBOX_DIR,
    RUNNER_IMAGE_GO: process.env.RUNNER_IMAGE_GO
  };
  let app: express.Express;
  let workRoot: string;
  const cpuMs = cpuMsForHost();

  beforeAll(() => {
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      throw new Error(
        'Run this file as root. The API image has no USER and creates root-owned sandbox directories; a non-root test user does not match that deployment.'
      );
    }
    execFileSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' });
    process.env.DISABLE_SANDBOX_SECURITY = '1';
    process.env.RUNNER_IMAGE_GO = IMAGE;
    delete process.env.HOST_SANDBOX_DIR;

    workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-disk-'));
    const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-storage-'));
    const storage = new ArtifactStorage({
      baseDir: storageDir,
      baseUrl: 'http://localhost:8080',
      signingKey: 'test-signing-key',
      urlTtlSeconds: 600
    });
    const sandbox = new DockerSandbox(
      {
        workRoot,
        seccompProfile: [path.resolve(process.cwd(), '../seccomp/default.json'), path.resolve(process.cwd(), 'seccomp/default.json')].find((candidate) =>
          fs.existsSync(candidate)
        ) ?? path.resolve(process.cwd(), '../seccomp/default.json')
      },
      new Logger({ test: 'disk' })
    );
    const orchestrator = new Orchestrator({
      workRoot,
      artifactStorage: storage,
      sandboxRunner: sandbox,
      logger: new Logger({ test: 'disk-orch' })
    });
    const tokens = { [TOKEN]: { label: 'test', rateLimitRps: 5, burst: 10 } };
    const authenticator = new Authenticator({ tokens });
    app = express();
    app.use(bodyParser.json({ limit: '1mb' }));
    app.use(authenticator.middleware());
    registerRunRoutes(app, {
      orchestrator,
      runStore: new RunStore(),
      limiter: new TokenBucketLimiter(5, 10),
      tokenLimits: tokens
    });
    app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (err?.isBoom) {
        res.status(err.output.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: err?.message ?? 'error' });
    });
  });

  afterAll(() => {
    if (workRoot && fs.existsSync(workRoot)) {
      fs.rmSync(workRoot, { recursive: true, force: true });
    }
    if (savedEnv.DISABLE_SANDBOX_SECURITY === undefined) {
      delete process.env.DISABLE_SANDBOX_SECURITY;
    } else {
      process.env.DISABLE_SANDBOX_SECURITY = savedEnv.DISABLE_SANDBOX_SECURITY;
    }
    if (savedEnv.HOST_SANDBOX_DIR === undefined) {
      delete process.env.HOST_SANDBOX_DIR;
    } else {
      process.env.HOST_SANDBOX_DIR = savedEnv.HOST_SANDBOX_DIR;
    }
    if (savedEnv.RUNNER_IMAGE_GO === undefined) {
      delete process.env.RUNNER_IMAGE_GO;
    } else {
      process.env.RUNNER_IMAGE_GO = savedEnv.RUNNER_IMAGE_GO;
    }
  });

  async function execute(code: string, dirNames: string[]) {
    const watch = new HostUsageWatch(workRoot, new Set(dirNames));
    let response: request.Response;
    try {
      response = await request(app)
        .post('/v1/runs')
        .set('Authorization', `Bearer ${TOKEN}`)
        .send({
          language: 'go',
          code,
          limits: {
            timeout_ms: MAX_LIMITS.timeout_ms,
            memory_mb: MAX_LIMITS.memory_mb,
            cpu_ms: cpuMs,
            max_output_bytes: MAX_LIMITS.max_output_bytes,
            max_artifact_bytes: MAX_LIMITS.max_artifact_bytes,
            max_artifact_files: MAX_LIMITS.max_artifact_files
          }
        });
    } finally {
      watch.stop();
    }
    return { response, watch };
  }

  function expectRunExecuted(response: request.Response) {
    expect(response.status).toBe(200);
    expect(response.body.exit_code).not.toBe(125);
    expect(response.body.exit_code).not.toBe(127);
  }

  it('runs a Go program through the authenticated run API', async () => {
    const { response } = await execute('package main\nimport "fmt"\nfunc main() { fmt.Println("hello-sandbox") }\n', []);
    expectRunExecuted(response);
    expect(response.body.status).toBe('succeeded');
    expect(response.body.stdout).toContain('hello-sandbox');
  }, 60000);

  it('keeps one run from allocating more host bytes or files than the API budget', async () => {
    const dirName = payloadDirName('bytes');
    const { response, watch } = await execute(goProgram(dirName, BYTE_FILE_COUNT, FILE_BYTES), [dirName]);
    expectRunExecuted(response);
    const usage = watch.perDir.get(dirName) ?? { files: 0, bytes: 0 };
    expect(usage.files).toBeLessThanOrEqual(MAX_LIMITS.max_artifact_files);
    expect(usage.bytes).toBeLessThanOrEqual(MAX_LIMITS.max_artifact_bytes);
  }, 60000);

  it('keeps one run from consuming more host inodes than the API file budget', async () => {
    const dirName = payloadDirName('inodes');
    const { response, watch } = await execute(goProgram(dirName, INODE_FILE_COUNT, 0), [dirName]);
    expectRunExecuted(response);
    const usage = watch.perDir.get(dirName) ?? { files: 0, bytes: 0 };
    expect(usage.files).toBeLessThanOrEqual(MAX_LIMITS.max_artifact_files);
  }, 60000);

  it('keeps overlapping runs inside the same per-run host budget', async () => {
    const first = payloadDirName('overlap-a');
    const second = payloadDirName('overlap-b');
    const watch = new HostUsageWatch(workRoot, new Set([first, second]));
    let firstResponse: request.Response;
    let secondResponse: request.Response;
    try {
      const body = {
        language: 'go' as const,
        limits: {
          timeout_ms: MAX_LIMITS.timeout_ms,
          memory_mb: MAX_LIMITS.memory_mb,
          cpu_ms: cpuMs,
          max_output_bytes: MAX_LIMITS.max_output_bytes,
          max_artifact_bytes: MAX_LIMITS.max_artifact_bytes,
          max_artifact_files: MAX_LIMITS.max_artifact_files
        }
      };
      [firstResponse, secondResponse] = await Promise.all([
        request(app)
          .post('/v1/runs')
          .set('Authorization', `Bearer ${TOKEN}`)
          .send({ ...body, code: goProgram(first, BYTE_FILE_COUNT, FILE_BYTES) }),
        request(app)
          .post('/v1/runs')
          .set('Authorization', `Bearer ${TOKEN}`)
          .send({ ...body, code: goProgram(second, BYTE_FILE_COUNT, FILE_BYTES) })
      ]);
    } finally {
      watch.stop();
    }
    expectRunExecuted(firstResponse!);
    expectRunExecuted(secondResponse!);
    for (const name of [first, second]) {
      const usage = watch.perDir.get(name) ?? { files: 0, bytes: 0 };
      expect(usage.files).toBeLessThanOrEqual(MAX_LIMITS.max_artifact_files);
      expect(usage.bytes).toBeLessThanOrEqual(MAX_LIMITS.max_artifact_bytes);
    }
    expect(watch.simultaneous.files).toBeLessThanOrEqual(MAX_LIMITS.max_artifact_files * 2);
    expect(watch.simultaneous.bytes).toBeLessThanOrEqual(MAX_LIMITS.max_artifact_bytes * 2);
  }, 90000);
});
