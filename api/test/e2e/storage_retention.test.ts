import express from 'express';
import request from 'supertest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import bodyParser from 'body-parser';
import { registerFileRoutes } from '../../src/routes/files.js';
import { registerRunRoutes } from '../../src/routes/runs.js';
import { ArtifactStorage } from '../../src/core/storage.js';
import { Authenticator } from '../../src/core/auth.js';
import { TokenBucketLimiter } from '../../src/core/rate_limit.js';
import { RunStore } from '../../src/core/run_store.js';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { Logger } from '../../src/util/logger.js';
import type { SandboxRunner, SandboxRunSpec, SandboxResult } from '../../src/core/types.js';

const TOKEN = 'placeholder-token';
const WAVE = 5;
const PAYLOAD = Buffer.alloc(4 * 1024 * 1024, 0x61);

/**
 * Bytes a second wave of completed writes may add before retention is no longer
 * bounded. Linear retention of the whole wave sits well above this.
 */
const SECOND_WAVE_GROWTH_LIMIT = Math.floor((PAYLOAD.length * WAVE) / 2);

class PayloadSandbox implements SandboxRunner {
  constructor(private readonly payload: Buffer) {}

  async run(spec: SandboxRunSpec): Promise<SandboxResult> {
    const outputDir = path.join(spec.workdir, 'outputs');
    fs.mkdirSync(outputDir, { recursive: true });
    const artifactPath = path.join(outputDir, 'report.bin');
    fs.writeFileSync(artifactPath, this.payload);
    return {
      status: 'succeeded',
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      usage: { wall_ms: 1, cpu_ms: 1, max_rss_mb: 1 },
      artifacts: [
        {
          path: artifactPath,
          name: 'report.bin',
          size: this.payload.length,
          contentType: 'application/octet-stream'
        }
      ]
    };
  }
}

function retainedBytes(root: string): number {
  if (!fs.existsSync(root)) {
    return 0;
  }
  let total = 0;
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop() as string;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(full);
      } else if (entry.isFile()) {
        total += fs.statSync(full).size;
      }
    }
  }
  return total;
}

function buildApp(baseDir: string, urlTtlSeconds: number) {
  const storageDir = path.join(baseDir, 'storage');
  const storage = new ArtifactStorage({
    baseDir: storageDir,
    baseUrl: 'http://localhost:8080',
    signingKey: 'placeholder-signing-key',
    urlTtlSeconds
  });
  const orchestrator = new Orchestrator({
    workRoot: path.join(baseDir, 'sandbox'),
    artifactStorage: storage,
    sandboxRunner: new PayloadSandbox(PAYLOAD),
    logger: new Logger({ test: 'storage-retention' })
  });
  const limiter = new TokenBucketLimiter(100, 100);
  const runStore = new RunStore();
  const authenticator = new Authenticator({
    tokens: { [TOKEN]: { label: 'test', rateLimitRps: 100, burst: 100 } }
  });
  const app = express();
  app.use(bodyParser.json({ limit: '1mb' }));
  app.use(authenticator.middleware());
  registerFileRoutes(app, { storage });
  registerRunRoutes(app, {
    orchestrator,
    runStore,
    limiter,
    tokenLimits: { [TOKEN]: { label: 'test', rateLimitRps: 100, burst: 100 } }
  });
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err?.isBoom) {
      res.status(err.output.statusCode).json({ error: err.message });
      return;
    }
    const status = typeof err?.status === 'number' ? err.status : 500;
    res.status(status).json({ error: err?.message ?? 'error' });
  });
  return { app, storageDir };
}

async function waitPast(isoTimestamps: string[]): Promise<void> {
  if (isoTimestamps.length === 0) {
    return;
  }
  const latest = Math.max(...isoTimestamps.map((value) => Date.parse(value)));
  const delay = latest + 1500 - Date.now();
  if (delay > 0) {
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

describe('storage retention', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-retention-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('does not retain completed uploads in proportion to how many were accepted', async () => {
    const { app, storageDir } = buildApp(tmp, 600);

    const send = async () => {
      const before = retainedBytes(storageDir);
      const res = await request(app)
        .post('/v1/files')
        .set('Authorization', `Bearer ${TOKEN}`)
        .attach('file', PAYLOAD, 'blob.bin');
      const after = retainedBytes(storageDir);
      if (res.status >= 400) {
        expect(after).toBeLessThanOrEqual(before);
      }
      return res;
    };

    const first = await send();
    expect(first.status).toBe(200);

    for (let i = 1; i < WAVE; i++) {
      await send();
    }
    const afterFirstWave = retainedBytes(storageDir);

    for (let i = 0; i < WAVE; i++) {
      await send();
    }
    const afterSecondWave = retainedBytes(storageDir);

    expect(afterSecondWave).toBeLessThan(afterFirstWave + SECOND_WAVE_GROWTH_LIMIT);
  }, 120000);

  it('does not keep accumulating sandbox artifacts after their signed urls expire', async () => {
    const { app, storageDir } = buildApp(tmp, 8);

    const send = async () => {
      const before = retainedBytes(storageDir);
      const res = await request(app)
        .post('/v1/runs')
        .set('Authorization', `Bearer ${TOKEN}`)
        .send({ language: 'python', code: 'print("artifact")' });
      const after = retainedBytes(storageDir);
      if (res.status >= 400) {
        expect(after).toBeLessThanOrEqual(before);
      }
      return res;
    };

    const first = await send();
    expect(first.status).toBe(200);
    expect(first.body.artifacts?.length ?? 0).toBeGreaterThan(0);

    const expiresAt = [first.body.artifacts[0].expires_at as string];
    const downloads = [first.body.artifacts[0].url as string];
    for (let i = 1; i < WAVE; i++) {
      const res = await send();
      const artifact = res.body.artifacts?.[0];
      if (artifact?.expires_at && artifact?.url) {
        expiresAt.push(artifact.expires_at);
        downloads.push(artifact.url);
      }
    }
    const afterFirstWave = retainedBytes(storageDir);

    await waitPast(expiresAt);
    for (const artifactUrl of downloads) {
      const url = new URL(artifactUrl);
      const before = retainedBytes(storageDir);
      const res = await request(app)
        .get(`${url.pathname}${url.search}`)
        .set('Authorization', `Bearer ${TOKEN}`);
      const after = retainedBytes(storageDir);
      if (res.status >= 400) {
        expect(after).toBeLessThanOrEqual(before);
      }
    }

    for (let i = 0; i < WAVE; i++) {
      await send();
    }
    const afterSecondWave = retainedBytes(storageDir);

    expect(afterSecondWave).toBeLessThan(afterFirstWave + SECOND_WAVE_GROWTH_LIMIT);
  }, 120000);
});
