import express from 'express';
import request from 'supertest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import v8 from 'node:v8';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import bodyParser from 'body-parser';
import { registerRunRoutes } from '../../src/routes/runs.js';
import { ArtifactStorage } from '../../src/core/storage.js';
import { Authenticator } from '../../src/core/auth.js';
import { TokenBucketLimiter } from '../../src/core/rate_limit.js';
import { RunStore } from '../../src/core/run_store.js';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { Logger } from '../../src/util/logger.js';
import { MAX_LIMITS } from '../../src/core/limits.js';
import type { SandboxResult, SandboxRunSpec, SandboxRunner } from '../../src/core/types.js';

/**
 * Executes submitted code and applies the same output cap the node runner and
 * Docker sandbox apply before the API keeps the result:
 * - runners/node/entrypoint.sh slices each stream to limits.max_output_bytes
 * - api/src/core/sandbox.ts slices the captured streams again to that limit
 * Bytes beyond the cap never reach the run history. Bytes within the cap do.
 */
class CappedProcessRunner implements SandboxRunner {
  async run(spec: SandboxRunSpec): Promise<SandboxResult> {
    const codeFile = path.join(spec.workdir, 'main.js');
    fs.writeFileSync(codeFile, spec.code);
    const child = spawn(process.execPath, [codeFile], {
      cwd: spec.workdir,
      env: spec.env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), spec.limits.timeout_ms);
    const [code, signal] = (await once(child, 'exit')) as [number | null, NodeJS.Signals | null];
    clearTimeout(timer);
    const limit = spec.limits.max_output_bytes;
    const stdout = Buffer.concat(stdoutChunks).subarray(0, limit);
    const stderr = Buffer.concat(stderrChunks).subarray(0, limit);
    let status: SandboxResult['status'] = 'succeeded';
    if (signal === 'SIGKILL') {
      status = 'timeout';
    } else if (code !== 0) {
      status = 'failed';
    }
    return {
      status,
      exitCode: code,
      stdout,
      stderr,
      usage: { wall_ms: 1, cpu_ms: 1, max_rss_mb: 1 },
      artifacts: []
    };
  }
}

const FILL_BOTH_STREAMS = `
const n = Number(process.env.OUT_BYTES);
const seed = Number(process.env.SEED || '1');
function write(stream, labelCode) {
  const fill = ((seed + labelCode) % 251) + 1;
  const header = Buffer.from(String(seed) + ':' + String(labelCode) + '\\n');
  const take = Math.min(header.length, n);
  const chunks = [header.subarray(0, take)];
  let left = n - take;
  const block = Buffer.alloc(Math.min(left, 64 * 1024), fill);
  while (left > 0) {
    const slice = left >= block.length ? block : block.subarray(0, left);
    chunks.push(slice);
    left -= slice.length;
  }
  stream.write(Buffer.concat(chunks));
}
write(process.stdout, 1);
write(process.stderr, 2);
`;

function enableGc(): () => void {
  v8.setFlagsFromString('--expose-gc');
  return vm.runInNewContext('gc') as () => void;
}

function residentBytes(gc: () => void): number {
  gc();
  gc();
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.external;
}

describe('run history retention', () => {
  // Default token-bucket settings shipped in api/src/index.ts (5 rps, burst 10).
  // The waves below fit in that burst, so the default limiter accepts them.
  const rateLimitRps = 5;
  const burst = 10;
  const token = 'placeholder-token';

  let app: express.Express;
  const gc = enableGc();

  beforeEach(() => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'retain-'));
    const storage = new ArtifactStorage({
      baseDir: path.join(tmp, 'storage'),
      baseUrl: 'http://localhost:8080',
      signingKey: 'placeholder-signing-key',
      urlTtlSeconds: 600
    });
    const orchestrator = new Orchestrator({
      workRoot: path.join(tmp, 'sandbox'),
      artifactStorage: storage,
      sandboxRunner: new CappedProcessRunner(),
      logger: new Logger({ test: 'retention' })
    });
    const runStore = new RunStore();
    const limiter = new TokenBucketLimiter(rateLimitRps, burst);
    const tokenLimits = { [token]: { label: 'client', rateLimitRps, burst } };
    const authenticator = new Authenticator({ tokens: tokenLimits });
    app = express();
    app.use(bodyParser.json({ limit: '1mb' }));
    app.use(authenticator.middleware());
    registerRunRoutes(app, { orchestrator, runStore, limiter, tokenLimits });
    app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (err.isBoom) {
        res.status(err.output.statusCode).json({ error: err.message });
      } else {
        res.status(500).json({ error: err.message });
      }
    });
  });

  async function submitWave(count: number, seedStart: number): Promise<number> {
    let returnedStreamBytes = 0;
    for (let i = 0; i < count; i++) {
      const response = await request(app)
        .post('/v1/runs')
        .set('Authorization', `Bearer ${token}`)
        .send({
          language: 'node',
          code: FILL_BOTH_STREAMS,
          env: {
            OUT_BYTES: String(MAX_LIMITS.max_output_bytes),
            SEED: String(seedStart + i)
          },
          limits: {
            max_output_bytes: MAX_LIMITS.max_output_bytes,
            timeout_ms: MAX_LIMITS.timeout_ms
          }
        });
      expect(response.status).toBe(200);
      const stdoutBytes = Buffer.byteLength(response.body.stdout ?? '', 'utf8');
      const stderrBytes = Buffer.byteLength(response.body.stderr ?? '', 'utf8');
      expect(stdoutBytes).toBe(MAX_LIMITS.max_output_bytes);
      expect(stderrBytes).toBe(MAX_LIMITS.max_output_bytes);
      returnedStreamBytes += stdoutBytes + stderrBytes;
    }
    return returnedStreamBytes;
  }

  it('does not keep growing process memory with each finished run', async () => {
    const runsPerWave = 4;
    // Prime the process so later waves are not charged for first-time setup.
    await submitWave(1, 1);
    residentBytes(gc);

    const firstWaveBytes = await submitWave(runsPerWave, 10);
    const afterFirstWave = residentBytes(gc);
    const secondWaveBytes = await submitWave(runsPerWave, 20);
    const afterSecondWave = residentBytes(gc);
    const growth = afterSecondWave - afterFirstWave;

    expect(firstWaveBytes).toBe(runsPerWave * 2 * MAX_LIMITS.max_output_bytes);
    expect(secondWaveBytes).toBe(runsPerWave * 2 * MAX_LIMITS.max_output_bytes);
    // A later wave of maximum-size runs must not remain resident in proportion
    // to the output just returned. Unbounded history keeps roughly the whole wave.
    expect(growth).toBeLessThan(secondWaveBytes / 2);
  }, 120_000);
});
