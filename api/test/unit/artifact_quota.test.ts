import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import bodyParser from 'body-parser';
import Boom from '@hapi/boom';
import { ArtifactStorage } from '../../src/core/storage.js';
import { Authenticator } from '../../src/core/auth.js';
import { TokenBucketLimiter } from '../../src/core/rate_limit.js';
import { RunStore } from '../../src/core/run_store.js';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { Logger } from '../../src/util/logger.js';
import { MAX_LIMITS } from '../../src/core/limits.js';
import { registerRunRoutes } from '../../src/routes/runs.js';
import type { SandboxResult, SandboxRunSpec, SandboxRunner } from '../../src/core/types.js';

/**
 * Reports every regular file the guest left in the run's outputs directory.
 * Mirrors DockerSandbox.collectArtifacts, which applies no file-count or byte quota.
 */
class OutputListingSandbox implements SandboxRunner {
  public outputs: Array<{ name: string; contents: Buffer }> = [];

  public async run(spec: SandboxRunSpec): Promise<SandboxResult> {
    const outputDir = path.join(spec.workdir, 'outputs');
    fs.mkdirSync(outputDir, { recursive: true });
    for (const file of this.outputs) {
      fs.writeFileSync(path.join(outputDir, file.name), file.contents);
    }
    const artifacts: SandboxResult['artifacts'] = [];
    for (const entry of fs.readdirSync(outputDir, { withFileTypes: true })) {
      if (!entry.isFile()) {
        continue;
      }
      const fullPath = path.join(outputDir, entry.name);
      const stat = fs.statSync(fullPath);
      artifacts.push({ path: fullPath, name: entry.name, size: stat.size, contentType: 'application/octet-stream' });
    }
    return {
      status: 'succeeded',
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      usage: { wall_ms: 1, cpu_ms: 1, max_rss_mb: 1 },
      artifacts
    };
  }
}

const PLACEHOLDER_TOKEN = 'placeholder-token';

function goProgramThatWritesOutputs(count: number, payload: string): string {
  return `package main
import (
  "os"
  "path/filepath"
)
func main() {
  _ = os.MkdirAll("outputs", 0o755)
  for i := 0; i < ${count}; i++ {
    name := filepath.Join("outputs", "out-" + filepath.Clean(string(rune('a'+(i%26)))) + ".bin")
    _ = os.WriteFile(name, []byte(${JSON.stringify(payload)}), 0o644)
  }
}
`;
}

function measurePersisted(storageDir: string): { files: number; bytes: number } {
  const root = path.join(storageDir, 'artifacts');
  if (!fs.existsSync(root)) {
    return { files: 0, bytes: 0 };
  }
  let files = 0;
  let bytes = 0;
  for (const id of fs.readdirSync(root)) {
    const dir = path.join(root, id);
    if (!fs.statSync(dir).isDirectory()) {
      continue;
    }
    for (const name of fs.readdirSync(dir)) {
      if (name === 'meta.json') {
        continue;
      }
      const content = path.join(dir, name);
      const stat = fs.statSync(content);
      if (stat.isFile()) {
        files += 1;
        bytes += stat.size;
      }
    }
  }
  return { files, bytes };
}

function leftoverRunDirs(workRoot: string): string[] {
  if (!fs.existsSync(workRoot)) {
    return [];
  }
  return fs.readdirSync(workRoot).filter((name) => name.startsWith('run_'));
}

describe('artifact quotas reject non-numeric caller limits', () => {
  let tmp: string;
  let storageDir: string;
  let workRoot: string;
  let sandbox: OutputListingSandbox;
  let app: express.Express;
  let orchestrator: Orchestrator;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-quota-'));
    storageDir = path.join(tmp, 'storage');
    workRoot = path.join(tmp, 'sandbox');
    sandbox = new OutputListingSandbox();
    const storage = new ArtifactStorage({
      baseDir: storageDir,
      baseUrl: 'http://localhost:8080',
      signingKey: 'test-signing-key',
      urlTtlSeconds: 600
    });
    orchestrator = new Orchestrator({
      workRoot,
      artifactStorage: storage,
      sandboxRunner: sandbox,
      logger: new Logger({ test: 'artifact-quota' })
    });
    const tokenLimits = { [PLACEHOLDER_TOKEN]: { label: 'test', rateLimitRps: 5, burst: 5 } };
    app = express();
    app.use(bodyParser.json({ limit: '1mb' }));
    app.use(new Authenticator({ tokens: tokenLimits }).middleware());
    registerRunRoutes(app, {
      orchestrator,
      runStore: new RunStore(),
      limiter: new TokenBucketLimiter(5, 5),
      tokenLimits
    });
    app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (Boom.isBoom(err)) {
        res.status(err.output.statusCode).json({ error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : 'internal_error';
      res.status(500).json({ error: message });
    });
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function plantOutputs(count: number, bytesEach: number) {
    sandbox.outputs = Array.from({ length: count }, (_, index) => ({
      name: `out-${index}.bin`,
      contents: Buffer.alloc(bytesEach, index % 251)
    }));
  }

  async function postRun(limits: Record<string, unknown>, fileCount: number) {
    const payload = {
      language: 'go',
      code: goProgramThatWritesOutputs(fileCount, 'x'),
      limits
    };
    const response = await request(app)
      .post('/v1/runs')
      .set('Authorization', `Bearer ${PLACEHOLDER_TOKEN}`)
      .set('Content-Type', 'application/json')
      .send(JSON.parse(JSON.stringify(payload)));
    return response;
  }

  function expectWithinServerCeiling(status: number) {
    const persisted = measurePersisted(storageDir);
    expect(persisted.files).toBeLessThanOrEqual(MAX_LIMITS.max_artifact_files);
    expect(persisted.bytes).toBeLessThanOrEqual(MAX_LIMITS.max_artifact_bytes);
    if (status >= 400) {
      expect(persisted.files).toBe(0);
      expect(persisted.bytes).toBe(0);
      expect(leftoverRunDirs(workRoot)).toEqual([]);
    }
  }

  it('does not persist every sandbox output when artifact quotas are non-numeric strings', async () => {
    const fileCount = MAX_LIMITS.max_artifact_files + 15;
    plantOutputs(fileCount, 128);
    const response = await postRun(
      { max_artifact_files: 'x', max_artifact_bytes: 'x' },
      fileCount
    );
    expectWithinServerCeiling(response.status);
    if (response.status < 400) {
      expect(response.body.artifacts?.length ?? 0).toBeLessThanOrEqual(MAX_LIMITS.max_artifact_files);
    }
  });

  it('does not persist every sandbox output when artifact quotas are non-numeric strings that look numeric', async () => {
    const fileCount = MAX_LIMITS.max_artifact_files + 15;
    plantOutputs(fileCount, 128);
    const response = await postRun(
      { max_artifact_files: '10abc', max_artifact_bytes: '10abc' },
      fileCount
    );
    expectWithinServerCeiling(response.status);
  });

  it('does not persist every sandbox output when artifact quotas are objects', async () => {
    const fileCount = MAX_LIMITS.max_artifact_files + 15;
    plantOutputs(fileCount, 64);
    const response = await postRun(
      { max_artifact_files: {}, max_artifact_bytes: {} },
      fileCount
    );
    expectWithinServerCeiling(response.status);
  });

  it('does not persist more artifact bytes than the server maximum when the byte quota is a non-numeric string', async () => {
    const fileCount = 3;
    const bytesEach = 8 * 1024 * 1024;
    expect(fileCount).toBeLessThanOrEqual(MAX_LIMITS.max_artifact_files);
    expect(fileCount * bytesEach).toBeGreaterThan(MAX_LIMITS.max_artifact_bytes);
    plantOutputs(fileCount, bytesEach);
    const response = await postRun(
      { max_artifact_files: MAX_LIMITS.max_artifact_files, max_artifact_bytes: 'x' },
      fileCount
    );
    expectWithinServerCeiling(response.status);
    const persisted = measurePersisted(storageDir);
    expect(persisted.bytes).toBeLessThanOrEqual(MAX_LIMITS.max_artifact_bytes);
  });

  it('enforces the same ceiling when createRun receives the parsed JSON body directly', async () => {
    const fileCount = MAX_LIMITS.max_artifact_files + 15;
    plantOutputs(fileCount, 128);
    const body = JSON.parse(
      JSON.stringify({
        language: 'go',
        code: goProgramThatWritesOutputs(fileCount, 'x'),
        limits: { max_artifact_files: 'x', max_artifact_bytes: 'x' }
      })
    );
    let status = 200;
    try {
      await orchestrator.createRun(body, PLACEHOLDER_TOKEN);
    } catch (err) {
      status = Boom.isBoom(err) ? err.output.statusCode : 500;
    }
    expectWithinServerCeiling(status);
  });
});
