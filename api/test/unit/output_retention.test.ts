import express from 'express';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bodyParser from 'body-parser';
import Boom from '@hapi/boom';
import { registerRunRoutes } from '../../src/routes/runs.js';
import { ArtifactStorage } from '../../src/core/storage.js';
import { Authenticator } from '../../src/core/auth.js';
import { TokenBucketLimiter } from '../../src/core/rate_limit.js';
import { RunStore } from '../../src/core/run_store.js';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { DockerSandbox } from '../../src/core/sandbox.js';
import { Logger } from '../../src/util/logger.js';
import { MAX_LIMITS } from '../../src/core/limits.js';

const SERVER_OUTPUT_CEILING = MAX_LIMITS.max_output_bytes;
// More output than a fix can retain while still keeping a capped copy and the HTTP body.
const FLOOD_BYTES = SERVER_OUTPUT_CEILING * 8;
const RETENTION_BUDGET = SERVER_OUTPUT_CEILING * 3 + 2 * 1024 * 1024;
const PLACEHOLDER_TOKEN = 'test-token';

function findRepoRoot(start: string): string {
  let dir = path.resolve(start);
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'runners/python/entrypoint.sh'))) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  throw new Error(`repository root not found from ${start}`);
}

const repoRoot = findRepoRoot(process.cwd());

function pythonFlood(fd: 1 | 2, bytes: number): string {
  return [
    'import os, time',
    `fd = os.open("/proc/%d/fd/${fd}" % os.getppid(), os.O_WRONLY)`,
    'chunk = b"A" * 65536',
    `left = ${bytes}`,
    'while left > 0:',
    '    take = chunk if left >= len(chunk) else chunk[:left]',
    '    written = os.write(fd, take)',
    '    if written <= 0:',
    '        break',
    '    left -= written',
    'os.close(fd)',
    'time.sleep(0.8)',
    ''
  ].join('\n');
}

async function withPeakArrayBuffers<T>(work: () => Promise<T>): Promise<{ value: T; peakDelta: number }> {
  const start = process.memoryUsage().arrayBuffers;
  let peak = start;
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().arrayBuffers);
  }, 15);
  try {
    const value = await work();
    peak = Math.max(peak, process.memoryUsage().arrayBuffers);
    return { value, peakDelta: peak - start };
  } finally {
    clearInterval(timer);
  }
}

function writablePathDirectory(pathValue: string | undefined): string {
  for (const dir of (pathValue ?? '').split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    try {
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch {
      // Try the next PATH entry.
    }
  }
  throw new Error('no writable directory on PATH for the docker shim');
}

describe('sandbox output retention', () => {
  const previousHostSandbox = process.env.HOST_SANDBOX_DIR;
  let tmpDir: string;
  let installedShim: string | undefined;
  let app: express.Express;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'output-retention-'));
    const pidDir = path.join(tmpDir, 'pids');
    fs.mkdirSync(pidDir);
    const pathDir = writablePathDirectory(process.env.PATH);
    installedShim = path.join(pathDir, 'docker');
    if (fs.existsSync(installedShim)) {
      throw new Error(`refusing to replace existing docker at ${installedShim}`);
    }
    const shim = path.join(repoRoot, 'api/test/fixtures/docker-shim.sh');
    const nodeBin = process.execPath;
    fs.writeFileSync(
      installedShim,
      [
        '#!/bin/bash',
        `export CODE_EXECUTOR_ROOT=${JSON.stringify(repoRoot)}`,
        `export CODE_EXECUTOR_SHIM_PIDS=${JSON.stringify(pidDir)}`,
        `export CODE_EXECUTOR_NODE_BIN=${JSON.stringify(nodeBin)}`,
        `exec bash ${JSON.stringify(shim)} "$@"`,
        ''
      ].join('\n')
    );
    fs.chmodSync(installedShim, 0o755);
    delete process.env.HOST_SANDBOX_DIR;

    const storage = new ArtifactStorage({
      baseDir: path.join(tmpDir, 'storage'),
      baseUrl: 'http://localhost:8080',
      signingKey: 'test-signing-key',
      urlTtlSeconds: 600
    });
    const sandbox = new DockerSandbox(
      {
        workRoot: path.join(tmpDir, 'sandbox'),
        seccompProfile: path.join(tmpDir, 'seccomp.json')
      },
      new Logger({ test: 'output-retention' })
    );
    const orchestrator = new Orchestrator({
      workRoot: path.join(tmpDir, 'sandbox'),
      artifactStorage: storage,
      sandboxRunner: sandbox,
      logger: new Logger({ test: 'output-retention' })
    });
    const tokens = { [PLACEHOLDER_TOKEN]: { label: 'test', rateLimitRps: 100, burst: 100 } };
    app = express();
    app.use(bodyParser.json({ limit: '1mb' }));
    app.use(new Authenticator({ tokens }).middleware());
    registerRunRoutes(app, {
      orchestrator,
      runStore: new RunStore(),
      limiter: new TokenBucketLimiter(100, 100),
      tokenLimits: tokens
    });
    app.use((err: Boom.Boom | Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (Boom.isBoom(err)) {
        res.status(err.output.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: err.message });
    });
  });

  afterAll(() => {
    if (installedShim) {
      fs.rmSync(installedShim, { force: true });
    }
    if (previousHostSandbox === undefined) {
      delete process.env.HOST_SANDBOX_DIR;
    } else {
      process.env.HOST_SANDBOX_DIR = previousHostSandbox;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function execute(language: 'python', code: string, limits?: Record<string, number>) {
    const tracked = await withPeakArrayBuffers(() =>
      request(app)
        .post('/v1/runs')
        .set('Authorization', `Bearer ${PLACEHOLDER_TOKEN}`)
        .send({ language, code, limits })
    );
    const response = tracked.value;
    const stdoutBytes = Buffer.byteLength(String(response.body?.stdout ?? ''), 'utf8');
    const stderrBytes = Buffer.byteLength(String(response.body?.stderr ?? ''), 'utf8');
    return { response, stdoutBytes, stderrBytes, peakDelta: tracked.peakDelta };
  }

  function expectBounded(outcome: { response: request.Response; stdoutBytes: number; stderrBytes: number; peakDelta: number }) {
    const status = outcome.response.status;
    if (status !== 200 && status !== 400) {
      throw new Error(`unexpected status ${status}: ${JSON.stringify(outcome.response.body)}`);
    }
    if (status === 200) {
      expect(outcome.stdoutBytes).toBeLessThanOrEqual(SERVER_OUTPUT_CEILING);
      expect(outcome.stderrBytes).toBeLessThanOrEqual(SERVER_OUTPUT_CEILING);
    }
    expect(outcome.peakDelta).toBeLessThanOrEqual(RETENTION_BUDGET);
    const detail = `${outcome.response.body?.stderr ?? ''}\n${outcome.response.body?.error ?? ''}`;
    expect(detail).not.toContain('No such device or address');
    expect(detail).not.toContain('docker-shim:');
  }

  it('does not retain entrypoint stdout beyond the server ceiling', async () => {
    const outcome = await execute('python', pythonFlood(1, FLOOD_BYTES), {
      max_output_bytes: SERVER_OUTPUT_CEILING
    });
    expectBounded(outcome);
  }, 30000);

  it('does not retain output when the client output limit is negative', async () => {
    const outcome = await execute('python', pythonFlood(1, FLOOD_BYTES), { max_output_bytes: -1 });
    expectBounded(outcome);
  }, 30000);
});
