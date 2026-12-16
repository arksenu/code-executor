import express from 'express';
import request from 'supertest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import bodyParser from 'body-parser';
import helmet from 'helmet';
import { registerFileRoutes } from '../../src/routes/files.js';
import { registerRunRoutes } from '../../src/routes/runs.js';
import { ArtifactStorage } from '../../src/core/storage.js';
import { Authenticator } from '../../src/core/auth.js';
import { TokenBucketLimiter } from '../../src/core/rate_limit.js';
import { RunStore } from '../../src/core/run_store.js';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { Logger } from '../../src/util/logger.js';
import type { SandboxRunner, SandboxRunSpec, SandboxResult } from '../../src/core/types.js';

const configuredToken = 'placeholder-api-token';

/**
 * Names that a plain object still resolves because they live on Object.prototype.
 * parseApiKeys() in api/src/index.ts stores API keys on a plain object, and both
 * the authenticator and the run route look tokens up with bracket access.
 */
const inheritedBearerTokens = Object.getOwnPropertyNames(Object.prototype).filter((name) => {
  const plain: Record<string, unknown> = {};
  return Boolean(plain[name]);
});

class RecordingSandbox implements SandboxRunner {
  public readonly calls: SandboxRunSpec[] = [];

  async run(spec: SandboxRunSpec): Promise<SandboxResult> {
    this.calls.push(spec);
    return {
      status: 'succeeded',
      exitCode: 0,
      stdout: Buffer.from(`executed:${spec.code}`),
      stderr: Buffer.alloc(0),
      usage: { wall_ms: 1, cpu_ms: 1, max_rss_mb: 1 },
      artifacts: []
    };
  }
}

function treeContains(dir: string, needle: Buffer): boolean {
  if (!fs.existsSync(dir)) {
    return false;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (treeContains(full, needle)) {
        return true;
      }
    } else if (entry.isFile() && fs.readFileSync(full).includes(needle)) {
      return true;
    }
  }
  return false;
}

describe('bearer tokens must be configured credentials', () => {
  let app: express.Express;
  let sandbox: RecordingSandbox;
  let storageDir: string;
  let workRoot: string;

  beforeEach(() => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bearer-auth-'));
    storageDir = path.join(tmp, 'storage');
    workRoot = path.join(tmp, 'sandbox');
    const storage = new ArtifactStorage({
      baseDir: storageDir,
      baseUrl: 'http://localhost:8080',
      signingKey: 'placeholder-signing-key',
      urlTtlSeconds: 600
    });
    sandbox = new RecordingSandbox();
    const orchestrator = new Orchestrator({
      workRoot,
      artifactStorage: storage,
      sandboxRunner: sandbox,
      logger: new Logger({ test: 'bearer-inherited-auth' })
    });
    // Same shape parseApiKeys() builds: a plain object, shared by auth and runs.
    const tokens: Record<string, { label: string; rateLimitRps: number; burst: number }> = {};
    tokens[configuredToken] = { label: 'placeholder', rateLimitRps: 5, burst: 10 };
    const authenticator = new Authenticator({ tokens });
    const limiter = new TokenBucketLimiter(5, 10);
    const runStore = new RunStore();

    app = express();
    app.use(bodyParser.json({ limit: '1mb' }));
    app.use('/v1', helmet());
    app.use('/v1', authenticator.middleware());
    registerFileRoutes(app, { storage });
    registerRunRoutes(app, { orchestrator, runStore, limiter, tokenLimits: tokens });
    app.use((err: { isBoom?: boolean; output?: { statusCode: number }; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (err?.isBoom && err.output) {
        res.status(err.output.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: err?.message ?? 'internal_error' });
    });
  });

  it('executes code for a configured bearer token', async () => {
    const marker = 'configured-token-may-run';
    const res = await request(app)
      .post('/v1/runs')
      .set('Authorization', `Bearer ${configuredToken}`)
      .send({ language: 'python', code: marker });

    expect(res.ok).toBe(true);
    expect(res.body.stdout).toContain(marker);
    expect(sandbox.calls.map((call) => call.code)).toEqual([marker]);
  });

  it('does not execute code when the bearer token was not configured', async () => {
    const marker = 'unconfigured-token-must-not-run';
    const res = await request(app)
      .post('/v1/runs')
      .set('Authorization', 'Bearer unconfigured-token-placeholder')
      .send({ language: 'python', code: marker });

    expect(res.ok).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(marker);
    expect(sandbox.calls).toEqual([]);
    expect(fs.readdirSync(workRoot)).toEqual([]);
  });

  it.each(inheritedBearerTokens)(
    'does not execute code for inherited bearer token %s',
    async (inheritedName) => {
      const marker = `inherited-token-must-not-run-${inheritedName}`;
      const res = await request(app)
        .post('/v1/runs')
        .set('Authorization', `Bearer ${inheritedName}`)
        .send({ language: 'python', code: marker });

      expect(res.ok).toBe(false);
      expect(JSON.stringify(res.body)).not.toContain(marker);
      expect(sandbox.calls).toEqual([]);
      expect(fs.readdirSync(workRoot)).toEqual([]);
    }
  );

  it('does not execute code when the bearer token trims to an inherited property', async () => {
    const marker = 'trimmed-constructor-must-not-run';
    const res = await request(app)
      .post('/v1/runs')
      .set('Authorization', 'Bearer    constructor   ')
      .send({ language: 'python', code: marker });

    expect(res.ok).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(marker);
    expect(sandbox.calls).toEqual([]);
    expect(fs.readdirSync(workRoot)).toEqual([]);
  });

  it.each(inheritedBearerTokens)(
    'does not store an upload for inherited bearer token %s',
    async (inheritedName) => {
      const marker = `inherited-upload-must-not-persist-${inheritedName}`;
      const res = await request(app)
        .post('/v1/files')
        .set('Authorization', `Bearer ${inheritedName}`)
        .attach('file', Buffer.from(marker), 'note.txt');

      expect(res.ok).toBe(false);
      expect(treeContains(storageDir, Buffer.from(marker))).toBe(false);
      expect(fs.existsSync(path.join(storageDir, 'uploads')) ? fs.readdirSync(path.join(storageDir, 'uploads')) : []).toEqual([]);
    }
  );

  it('does not store an upload when the bearer token trims to an inherited property', async () => {
    const marker = 'trimmed-constructor-upload-must-not-persist';
    const res = await request(app)
      .post('/v1/files')
      .set('Authorization', 'Bearer    constructor   ')
      .attach('file', Buffer.from(marker), 'note.txt');

    expect(res.ok).toBe(false);
    expect(treeContains(storageDir, Buffer.from(marker))).toBe(false);
  });

  it.each(inheritedBearerTokens)(
    'does not return a stored run for inherited bearer token %s',
    async (inheritedName) => {
      const marker = `stored-run-must-stay-private-${inheritedName}`;
      const created = await request(app)
        .post('/v1/runs')
        .set('Authorization', `Bearer ${configuredToken}`)
        .send({ language: 'python', code: marker });
      expect(created.ok).toBe(true);

      const stolen = await request(app)
        .get(`/v1/runs/${created.body.id}`)
        .set('Authorization', `Bearer ${inheritedName}`);

      expect(stolen.ok).toBe(false);
      expect(JSON.stringify(stolen.body)).not.toContain(marker);
      expect(JSON.stringify(stolen.body)).not.toContain(created.body.id);
    }
  );
});
