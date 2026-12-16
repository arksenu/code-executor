import express from 'express';
import request from 'supertest';
import bodyParser from 'body-parser';
import Boom from '@hapi/boom';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ArtifactStorage } from '../../src/core/storage.js';
import { Authenticator } from '../../src/core/auth.js';
import { TokenBucketLimiter } from '../../src/core/rate_limit.js';
import { RunStore } from '../../src/core/run_store.js';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { DockerSandbox } from '../../src/core/sandbox.js';
import { Logger } from '../../src/util/logger.js';
import { registerRunRoutes } from '../../src/routes/runs.js';

const RUN_MEMORY_MB = 512;
const RUN_MEMORY_BYTES = RUN_MEMORY_BYTES_FROM_MIB(RUN_MEMORY_MB);
const ATTACK_CODE = 'while True:\n    pass\n';
const INFLIGHT_POINTER = '/tmp/code-executor-inflight-pointer';

interface TokenLimit {
  label: string;
  rateLimitRps: number;
  burst: number;
}

/**
 * Docker's `--memory` flag is opts.MemBytes, which parses with go-units RAMInBytes.
 * The `m` suffix is a mebibyte (1024 * 1024), matching the string this service passes
 * through from memory_mb.
 */
function RUN_MEMORY_BYTES_FROM_MIB(mib: number): number {
  return mib * 1024 * 1024;
}

const BINARY_UNITS: Record<string, number> = {
  k: 1024,
  m: 1024 ** 2,
  g: 1024 ** 3,
  t: 1024 ** 4,
  p: 1024 ** 5
};

function ramInBytes(sizeStr: string): number {
  const match = /^([0-9]*\.?[0-9]+)\s*([a-zA-Z]*)$/.exec(sizeStr.trim());
  if (!match) {
    return -1;
  }
  const size = Number(match[1]);
  if (!Number.isFinite(size) || size < 0) {
    return -1;
  }
  const suffix = match[2].toLowerCase();
  if (suffix.length === 0 || suffix === 'b') {
    return Math.trunc(size);
  }
  if (suffix.length > 3) {
    return -1;
  }
  const multiplier = BINARY_UNITS[suffix[0]];
  if (!multiplier) {
    return -1;
  }
  if (suffix.length === 2 && suffix[1] !== 'b') {
    return -1;
  }
  if (suffix.length === 3 && suffix.slice(1) !== 'ib') {
    return -1;
  }
  return Math.trunc(size * multiplier);
}

function memoryLimitBytes(argText: string): number {
  const parsed: unknown = JSON.parse(argText);
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) {
    return -1;
  }
  const args = parsed;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--memory' || arg === '-m') {
      return ramInBytes(args[i + 1] ?? '');
    }
    if (arg.startsWith('--memory=')) {
      return ramInBytes(arg.slice('--memory='.length));
    }
    if (arg.startsWith('-m=')) {
      return ramInBytes(arg.slice('-m='.length));
    }
  }
  return -1;
}

function runsThatExceedHostMemory(): number {
  return Math.floor((os.totalmem() - 1) / RUN_MEMORY_BYTES) + 1;
}

function writeDockerStandIn(dockerPath: string): void {
  const pointer = JSON.stringify(INFLIGHT_POINTER);
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const pointer = ${pointer};
let dir = '';
try {
  dir = fs.readFileSync(pointer, 'utf8').trim();
} catch (err) {
  process.stderr.write('missing inflight pointer\\n');
  process.exit(1);
}
if (!dir) {
  process.stderr.write('empty inflight pointer\\n');
  process.exit(1);
}
const pid = String(process.pid);
fs.mkdirSync(dir + '/live', { recursive: true });
const tmp = dir + '/live/' + pid + '.tmp';
const finalPath = dir + '/live/' + pid;
fs.writeFileSync(tmp, JSON.stringify(process.argv.slice(2)));
fs.renameSync(tmp, finalPath);
fs.appendFileSync(dir + '/starts.log', pid + '\\n');
const timer = setInterval(() => {}, 60000);
function finish() {
  clearInterval(timer);
  try { fs.rmSync(finalPath, { force: true }); } catch (err) {}
  process.exit(0);
}
process.on('SIGTERM', finish);
process.on('SIGINT', finish);
`;
  fs.writeFileSync(dockerPath, script);
  fs.chmodSync(dockerPath, 0o755);
}

function childPathDirectories(): string[] {
  const listed = childProcess.spawnSync('/bin/sh', ['-c', 'printf %s "$PATH"'], { encoding: 'utf8' });
  return (listed.stdout ?? '').split(path.delimiter).filter((entry) => entry.length > 0);
}

function installDockerStandIn(): string {
  const directories = childPathDirectories();
  const writable = directories.find((directory) => {
    try {
      fs.accessSync(directory, fs.constants.W_OK);
    } catch {
      return false;
    }
    return !fs.existsSync(path.join(directory, 'docker'));
  });
  if (!writable) {
    throw new Error(`no writable directory on the process PATH: ${directories.join(path.delimiter)}`);
  }
  const dockerPath = path.join(writable, 'docker');
  writeDockerStandIn(dockerPath);
  return dockerPath;
}

function buildApp(tokens: Record<string, TokenLimit>, workRoot: string, storageDir: string) {
  const storage = new ArtifactStorage({
    baseDir: storageDir,
    baseUrl: 'http://localhost:8080',
    signingKey: 'test-signing-key',
    urlTtlSeconds: 600
  });
  const logger = new Logger({ test: 'inflight' });
  const sandbox = new DockerSandbox(
    {
      workRoot,
      seccompProfile: '/seccomp/default.json'
    },
    logger
  );
  const orchestrator = new Orchestrator({
    workRoot,
    artifactStorage: storage,
    sandboxRunner: sandbox,
    logger
  });
  const app = express();
  app.use(bodyParser.json({ limit: '1mb' }));
  app.use('/v1', new Authenticator({ tokens }).middleware());
  registerRunRoutes(app, {
    orchestrator,
    runStore: new RunStore(),
    limiter: new TokenBucketLimiter(5, 10),
    tokenLimits: tokens
  });
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (Boom.isBoom(err)) {
      res.status(err.output.statusCode).json({ error: err.message });
      return;
    }
    const message = err instanceof Error ? err.message : 'error';
    res.status(500).json({ error: message });
  });
  return app;
}

describe('in-flight sandbox admission', () => {
  let root: string;
  let dockerPath: string;
  let workRoot: string;
  let inflightDir: string;
  let dateNow: jest.SpiedFunction<typeof Date.now> | undefined;
  const pending: Array<Promise<unknown>> = [];

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'inflight-admission-'));
    dockerPath = installDockerStandIn();
    delete process.env.HOST_SANDBOX_DIR;
    delete process.env.DISABLE_SANDBOX_SECURITY;
  });

  beforeEach(() => {
    workRoot = fs.mkdtempSync(path.join(root, 'work-'));
    inflightDir = fs.mkdtempSync(path.join(root, 'inflight-'));
    fs.writeFileSync(INFLIGHT_POINTER, inflightDir);
    pending.length = 0;
  });

  afterEach(async () => {
    dateNow?.mockRestore();
    dateNow = undefined;
    killLive(inflightDir);
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((resolve) => setTimeout(resolve, 2000))
    ]);
    killLive(inflightDir);
  });

  afterAll(() => {
    if (dockerPath) {
      fs.rmSync(dockerPath, { force: true });
    }
    fs.rmSync(INFLIGHT_POINTER, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('does not let one token keep stacking sandboxes as its start-rate bucket refills', async () => {
    const token = 'client-token';
    const tokens = { [token]: { label: 'client', rateLimitRps: 5, burst: 10 } };
    const app = buildApp(tokens, workRoot, path.join(workRoot, 'storage'));
    const needed = runsThatExceedHostMemory();
    const clock = { now: 1_700_000_000_000 };
    dateNow = jest.spyOn(Date, 'now').mockImplementation(() => clock.now);

    let sent = 0;
    const finished: number[] = [];
    const fire = (count: number) => {
      for (let i = 0; i < count; i++) {
        sent += 1;
        pending.push(
          postRun(app, token).then(
            (res) => finished.push(res.status),
            () => finished.push(0)
          )
        );
      }
    };

    fire(Math.min(10, needed));
    await waitUntil(() => startCount(inflightDir) + finished.length >= sent);
    while (sent < needed) {
      clock.now += 1000;
      fire(Math.min(5, needed - sent));
      await waitUntil(() => startCount(inflightDir) + finished.length >= sent);
    }

    expectAdmissionWithinHost(workRoot, inflightDir);
  });

  it('does not let a single burst start more sandboxes than host memory can hold', async () => {
    const token = 'client-token';
    const needed = runsThatExceedHostMemory();
    const tokens = { [token]: { label: 'client', rateLimitRps: needed, burst: needed } };
    const app = buildApp(tokens, workRoot, path.join(workRoot, 'storage'));
    const finished: number[] = [];
    for (let i = 0; i < needed; i++) {
      pending.push(
        postRun(app, token).then(
          (res) => finished.push(res.status),
          () => finished.push(0)
        )
      );
    }
    await waitUntil(() => startCount(inflightDir) + finished.length >= needed);
    expectAdmissionWithinHost(workRoot, inflightDir);
  });

  it('keeps the sum of in-flight sandbox memory within host memory across tokens', async () => {
    const needed = runsThatExceedHostMemory();
    const tokens: Record<string, TokenLimit> = {};
    const names: string[] = [];
    for (let i = 0; i < needed; i++) {
      const name = `client-${i}`;
      names.push(name);
      tokens[name] = { label: 'client', rateLimitRps: 5, burst: 10 };
    }
    const app = buildApp(tokens, workRoot, path.join(workRoot, 'storage'));
    const finished: number[] = [];
    for (const name of names) {
      pending.push(
        postRun(app, name).then(
          (res) => finished.push(res.status),
          () => finished.push(0)
        )
      );
    }
    await waitUntil(() => startCount(inflightDir) + finished.length >= needed);
    expectAdmissionWithinHost(workRoot, inflightDir);
  });
});

function postRun(app: express.Express, token: string) {
  return request(app)
    .post('/v1/runs')
    .set('Authorization', `Bearer ${token}`)
    .send({
      language: 'python',
      code: ATTACK_CODE,
      limits: { timeout_ms: 10000, memory_mb: RUN_MEMORY_MB }
    });
}

function startCount(inflightDir: string): number {
  const logPath = path.join(inflightDir, 'starts.log');
  if (!fs.existsSync(logPath)) {
    return 0;
  }
  return fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line.length > 0).length;
}

function liveMemoryBytes(inflightDir: string): number[] {
  const liveDir = path.join(inflightDir, 'live');
  if (!fs.existsSync(liveDir)) {
    return [];
  }
  const reserved: number[] = [];
  for (const name of fs.readdirSync(liveDir)) {
    if (!/^\d+$/.test(name)) {
      continue;
    }
    const text = fs.readFileSync(path.join(liveDir, name), 'utf8');
    const bytes = memoryLimitBytes(text);
    if (bytes > 0) {
      reserved.push(bytes);
    }
  }
  return reserved;
}

function expectAdmissionWithinHost(workRoot: string, inflightDir: string) {
  const reserved = liveMemoryBytes(inflightDir);
  const reservedBytes = reserved.reduce((sum, bytes) => sum + bytes, 0);
  const runDirectories = fs.existsSync(workRoot)
    ? fs.readdirSync(workRoot).filter((name) => name.startsWith('run_')).length
    : 0;
  expect(reserved.length).toBeGreaterThan(0);
  expect(reservedBytes).toBeLessThan(os.totalmem());
  expect(runDirectories).toBeLessThanOrEqual(startCount(inflightDir));
}

function killLive(inflightDir: string) {
  const logPath = path.join(inflightDir, 'starts.log');
  if (!fs.existsSync(logPath)) {
    return;
  }
  for (const line of fs.readFileSync(logPath, 'utf8').split('\n')) {
    const pid = Number(line);
    if (!Number.isInteger(pid) || pid <= 0) {
      continue;
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // The stand-in already exited.
    }
  }
}

async function waitUntil(predicate: () => boolean) {
  const start = process.hrtime.bigint();
  while (!predicate()) {
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    if (elapsedMs > 8000) {
      throw new Error(`timed out waiting for run admission to settle (${predicate.toString().slice(0, 80)})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
