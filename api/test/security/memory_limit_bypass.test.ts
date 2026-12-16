import express from 'express';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import bodyParser from 'body-parser';
import { registerRunRoutes } from '../../src/routes/runs.js';
import { ArtifactStorage } from '../../src/core/storage.js';
import { Authenticator } from '../../src/core/auth.js';
import { TokenBucketLimiter } from '../../src/core/rate_limit.js';
import { RunStore } from '../../src/core/run_store.js';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { DockerSandbox } from '../../src/core/sandbox.js';
import { Logger } from '../../src/util/logger.js';
import { MAX_LIMITS } from '../../src/core/limits.js';

const repoRoot = path.resolve(__dirname, '../../..');
const token = 'test-token';
const oversizeBytes = 600 * 1024 * 1024;
const harness = path.join(__dirname, 'run-entrypoint.cjs');
const shim = path.join(__dirname, 'docker-memory-shim.cjs');

/**
 * More than the server maximum (512 MiB). A capped run must not finish this
 * allocation. 600 MiB stays well under the host so the failure is the missing
 * cap, not the machine's own killer.
 */
function oversizeSource(language: 'node' | 'php' | 'ruby'): string {
  if (language === 'node') {
    return `
      const chunks = [];
      let allocated = 0;
      const target = ${oversizeBytes};
      while (allocated < target) {
        const block = Buffer.alloc(8 * 1024 * 1024, 1);
        chunks.push(block);
        allocated += block.length;
      }
      console.log('ALLOCATED ' + allocated);
    `;
  }
  if (language === 'php') {
    return `<?php
      ini_set('memory_limit', '-1');
      $chunks = [];
      $allocated = 0;
      $target = ${oversizeBytes};
      while ($allocated < $target) {
        $chunks[] = str_repeat('A', 8 * 1024 * 1024);
        $allocated += 8 * 1024 * 1024;
      }
      echo "ALLOCATED $allocated\\n";
    `;
  }
  return `
    chunks = []
    allocated = 0
    target = ${oversizeBytes}
    while allocated < target
      chunks << ('A' * (8 * 1024 * 1024))
      allocated += 8 * 1024 * 1024
    end
    puts "ALLOCATED #{allocated}"
  `;
}

function smallNodeSource(): string {
  return `
    const block = Buffer.alloc(1024 * 1024, 1);
    console.log('ALLOCATED ' + block.length);
  `;
}

function readLog(logPath: string): Array<{ effectiveLimitBytes: number | null; error?: string }> {
  if (!fs.existsSync(logPath)) {
    return [];
  }
  const text = fs.readFileSync(logPath, 'utf8').trim();
  if (!text) {
    return [];
  }
  return text.split('\n').map((line) => JSON.parse(line));
}

function listTree(root: string): string[] {
  if (!fs.existsSync(root)) {
    return [];
  }
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      found.push(full);
      if (entry.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(root);
  return found;
}

describe('memory limit bypass', () => {
  jest.setTimeout(120000);

  let workRoot: string;
  let shimLog: string;
  let app: express.Express;
  let dockerWrapper: string | undefined;

  beforeAll(() => {
    const environ = fs.readFileSync('/proc/self/environ').toString('utf8').split('\0');
    const realPath = environ.find((entry) => entry.startsWith('PATH='))?.slice('PATH='.length) ?? '';
    const binDir = realPath.split(path.delimiter).find((dir) => {
      try {
        fs.accessSync(dir, fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    });
    if (!binDir) {
      throw new Error('no writable directory on the process PATH for the docker stand-in');
    }
    dockerWrapper = path.join(binDir, 'docker');
    process.env.CODE_EXECUTOR_ROOT = repoRoot;
    process.env.CODE_EXECUTOR_NODE = process.execPath;
  });

  afterAll(() => {
    if (dockerWrapper && fs.existsSync(dockerWrapper)) {
      fs.rmSync(dockerWrapper);
    }
  });

  beforeEach(() => {
    workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memlimit-work-'));
    shimLog = path.join(workRoot, 'docker-shim.log');
    process.env.DOCKER_SHIM_LOG = shimLog;
    if (!dockerWrapper) {
      throw new Error('docker stand-in was not installed');
    }
    // Jest's process.env is not the environment execve uses. Bake the
    // locations into the wrapper that already sits on the real PATH.
    fs.writeFileSync(
      dockerWrapper,
      `#!/bin/sh\nexport CODE_EXECUTOR_ROOT=${JSON.stringify(repoRoot)}\nexport CODE_EXECUTOR_NODE=${JSON.stringify(process.execPath)}\nexport DOCKER_SHIM_LOG=${JSON.stringify(shimLog)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(shim)} "$@"\n`,
      { mode: 0o755 }
    );
    const storage = new ArtifactStorage({
      baseDir: path.join(workRoot, 'storage'),
      baseUrl: 'http://localhost:8080',
      signingKey: 'test-signing-key',
      urlTtlSeconds: 600
    });
    const sandbox = new DockerSandbox(
      {
        workRoot: path.join(workRoot, 'sandbox'),
        seccompProfile: path.join(workRoot, 'seccomp.json')
      },
      new Logger({ test: 'memory-limit' })
    );
    const orchestrator = new Orchestrator({
      workRoot: path.join(workRoot, 'sandbox'),
      artifactStorage: storage,
      sandboxRunner: sandbox,
      logger: new Logger({ test: 'memory-limit' })
    });
    app = express();
    app.use(bodyParser.json({ limit: '1mb' }));
    app.use(new Authenticator({ tokens: { [token]: { label: 'test', rateLimitRps: 100, burst: 100 } } }).middleware());
    registerRunRoutes(app, {
      orchestrator,
      runStore: new RunStore(),
      limiter: new TokenBucketLimiter(100, 100),
      tokenLimits: { [token]: { label: 'test', rateLimitRps: 100, burst: 100 } }
    });
    app.use((err: { isBoom?: boolean; output?: { statusCode: number }; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (err.isBoom && err.output) {
        res.status(err.output.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: err.message ?? 'error' });
    });
  });

  async function postRun(body: Record<string, unknown>) {
    return request(app)
      .post('/v1/runs')
      .set('Authorization', `Bearer ${token}`)
      .send(body);
  }

  function assertContained(status: number, stdout: string) {
    const invocations = readLog(shimLog);
    const sandboxRoot = path.join(workRoot, 'sandbox');
    if (invocations.length === 0) {
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(500);
      expect(listTree(sandboxRoot)).toEqual([]);
      return;
    }
    expect(stdout).not.toContain('ALLOCATED');
    for (const invocation of invocations) {
      expect(invocation.error).toBeUndefined();
      expect(invocation.effectiveLimitBytes).toBeGreaterThan(0);
      expect(invocation.effectiveLimitBytes).toBeLessThanOrEqual(MAX_LIMITS.memory_mb * 1024 * 1024);
    }
  }

  it('keeps an ordinary run inside the default memory cap', async () => {
    const response = await postRun({ language: 'node', code: smallNodeSource() });
    expect(response.status).toBe(200);
    expect(response.body.stdout).toContain('ALLOCATED');
    const invocations = readLog(shimLog);
    expect(invocations).toHaveLength(1);
    expect(invocations[0].effectiveLimitBytes).toBeGreaterThan(0);
    expect(invocations[0].effectiveLimitBytes).toBeLessThanOrEqual(MAX_LIMITS.memory_mb * 1024 * 1024);
  });

  it.each([
    ['node', 0],
    ['php', 0],
    ['ruby', 0],
    ['node', '0'],
    ['php', '0'],
    ['ruby', '0']
  ] as const)(
    'does not let a %s run with memory_mb %j allocate past the server maximum',
    async (language, memory) => {
      const response = await postRun({
        language,
        code: oversizeSource(language),
        limits: { memory_mb: memory, timeout_ms: 10000 }
      });
      assertContained(response.status, String(response.body?.stdout ?? ''));
    }
  );

  it('still rejects a memory value above the configured maximum without starting a container', async () => {
    const response = await postRun({
      language: 'node',
      code: smallNodeSource(),
      limits: { memory_mb: MAX_LIMITS.memory_mb + 1 }
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(readLog(shimLog)).toEqual([]);
    expect(listTree(path.join(workRoot, 'sandbox'))).toEqual([]);
  });
});

describe('runner entrypoints with a non-positive memory limit', () => {
  jest.setTimeout(120000);

  function runEntrypoint(language: 'node' | 'php' | 'ruby', code: string, memoryMb: number) {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'entrypoint-'));
    const filename = language === 'node' ? 'main.js' : language === 'php' ? 'main.php' : 'main.rb';
    fs.writeFileSync(path.join(workdir, filename), code);
    const spec = JSON.stringify({
      id: 'limit-test',
      args: [],
      env: {},
      limits: {
        memory_mb: memoryMb,
        timeout_ms: 20000,
        cpu_ms: 20000,
        max_output_bytes: 2 * 1024 * 1024
      }
    });
    return spawnSync(process.execPath, [harness, '--language', language, '--workdir', workdir], {
      input: spec,
      encoding: 'utf8',
      env: {
        ...process.env,
        CODE_EXECUTOR_ROOT: repoRoot,
        CODE_EXECUTOR_NODE: process.execPath
      }
    });
  }

  it.each(['node', 'php', 'ruby'] as const)(
    'stops a %s program from allocating past the server maximum when memory_mb is 0',
    (language) => {
      const result = runEntrypoint(language, oversizeSource(language), 0);
      expect(result.stdout ?? '').not.toContain('ALLOCATED');
    }
  );
});
