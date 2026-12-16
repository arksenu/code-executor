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
import { DockerSandbox } from '../../src/core/sandbox.js';
import { registerRunRoutes } from '../../src/routes/runs.js';
import { Logger } from '../../src/util/logger.js';
import type { SandboxResult, SandboxRunSpec, SandboxRunner } from '../../src/core/types.js';

/**
 * Security property: a failed code-execution request must not leave a sandbox
 * directory (or any files written into it) on the host work volume after the
 * response is sent. Residue here is permanent: nothing in the request path
 * schedules a later deletion when preparation or execution throws.
 */

const PLACEHOLDER_TOKEN = 'placeholder-token';

interface Residue {
  entries: string[];
  directories: number;
  files: number;
  fileBytes: number;
}

function sandboxResidue(workRoot: string): Residue {
  let directories = 0;
  let files = 0;
  let fileBytes = 0;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        directories += 1;
        walk(full);
      } else if (entry.isFile()) {
        files += 1;
        fileBytes += fs.statSync(full).size;
      }
    }
  };
  walk(workRoot);
  return { entries: fs.readdirSync(workRoot), directories, files, fileBytes };
}

function expectNoSandboxResidue(workRoot: string) {
  expect(sandboxResidue(workRoot)).toEqual({
    entries: [],
    directories: 0,
    files: 0,
    fileBytes: 0
  });
}

class ScriptedSandbox implements SandboxRunner {
  constructor(private readonly impl: (spec: SandboxRunSpec) => Promise<SandboxResult> | SandboxResult) {}

  async run(spec: SandboxRunSpec): Promise<SandboxResult> {
    return this.impl(spec);
  }
}

function succeeded(spec: SandboxRunSpec): SandboxResult {
  return {
    status: 'succeeded',
    exitCode: 0,
    stdout: Buffer.from(''),
    stderr: Buffer.alloc(0),
    usage: { wall_ms: 1, cpu_ms: 1, max_rss_mb: 1 },
    artifacts: []
  };
}

function createHarness(sandbox: SandboxRunner) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-leak-'));
  const workRoot = path.join(tmp, 'sandbox');
  const storage = new ArtifactStorage({
    baseDir: path.join(tmp, 'storage'),
    baseUrl: 'http://localhost:8080',
    signingKey: 'placeholder-signing-key',
    urlTtlSeconds: 600
  });
  const tokenLimits = {
    [PLACEHOLDER_TOKEN]: { label: 'test', rateLimitRps: 100, burst: 100 }
  };
  const orchestrator = new Orchestrator({
    workRoot,
    artifactStorage: storage,
    sandboxRunner: sandbox,
    logger: new Logger({ test: 'sandbox-leak' })
  });
  const app = express();
  app.use(bodyParser.json({ limit: '1mb' }));
  app.use('/v1', new Authenticator({ tokens: tokenLimits }).middleware());
  registerRunRoutes(app, {
    orchestrator,
    runStore: new RunStore(),
    limiter: new TokenBucketLimiter(100, 100),
    tokenLimits
  });
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (Boom.isBoom(err)) {
      res.status(err.output.statusCode).json({ error: err.output.payload });
      return;
    }
    res.status(500).json({ error: 'internal_error' });
  });
  return {
    tmp,
    workRoot,
    storage,
    app,
    cleanup() {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

function productSandbox(workRoot: string): DockerSandbox {
  return new DockerSandbox(
    { workRoot, seccompProfile: path.join(workRoot, 'seccomp.json') },
    new Logger({ test: 'docker-sandbox' })
  );
}

async function postRun(app: express.Express, body: Record<string, unknown>) {
  return request(app)
    .post('/v1/runs')
    .set('Authorization', `Bearer ${PLACEHOLDER_TOKEN}`)
    .send(body);
}

function expectRejected(status: number) {
  expect(status).toBeGreaterThanOrEqual(400);
  expect(status).not.toBe(401);
  expect(status).not.toBe(429);
}

function writeTempFile(dir: string, name: string, size: number): string {
  const filePath = path.join(dir, name);
  const fd = fs.openSync(filePath, 'w');
  fs.writeSync(fd, Buffer.alloc(size));
  fs.closeSync(fd);
  return filePath;
}

describe('sandbox directories are removed when a run fails', () => {
  const harnesses: Array<{ cleanup(): void }> = [];

  afterEach(() => {
    while (harnesses.length > 0) {
      harnesses.pop()?.cleanup();
    }
  });

  function harness(sandbox?: SandboxRunner) {
    const created = createHarness(sandbox ?? new ScriptedSandbox(() => {
      throw new Error('sandbox must not be required for this failure');
    }));
    harnesses.push(created);
    return created;
  }

  it('does not keep a host sandbox directory when the referenced upload was never created', async () => {
    const { app, workRoot } = harness(productSandbox(path.join(os.tmpdir(), 'unused-work-root')));
    const response = await postRun(app, {
      language: 'python',
      code: 'print(1)',
      files: [{ id: 'file_never_created', path: 'inputs/data.txt' }]
    });

    expectRejected(response.status);
    expectNoSandboxResidue(workRoot);
  });

  it('does not accumulate sandbox directories across repeated missing-upload runs', async () => {
    const { app, workRoot } = harness(productSandbox(path.join(os.tmpdir(), 'unused-work-root')));
    const attempts = 6;

    for (let i = 0; i < attempts; i += 1) {
      const response = await postRun(app, {
        language: 'python',
        code: 'print(1)',
        files: [{ id: `file_never_created_${i}`, path: 'data.txt' }]
      });
      expectRejected(response.status);
    }

    expectNoSandboxResidue(workRoot);
  });

  it('does not keep a sandbox directory when a referenced file path is rejected', async () => {
    const { app, workRoot } = harness();
    const escaped = await postRun(app, {
      language: 'node',
      code: 'console.log(1)',
      files: [{ id: 'file_never_created', path: '../outside.txt' }]
    });
    expectRejected(escaped.status);

    const absolute = await postRun(app, {
      language: 'node',
      code: 'console.log(1)',
      files: [{ id: 'file_never_created', path: '/tmp/outside.txt' }]
    });
    expectRejected(absolute.status);
    expectNoSandboxResidue(workRoot);
  });

  it('does not keep a sandbox directory when a file entry cannot be staged', async () => {
    const { app, workRoot } = harness();
    const response = await postRun(app, {
      language: 'ruby',
      code: 'puts 1',
      files: [{}]
    });

    expectRejected(response.status);
    expectNoSandboxResidue(workRoot);
  });

  it('does not keep a sandbox directory when a referenced upload is too large to stage', async () => {
    const { app, workRoot, storage, tmp } = harness();
    const tempFile = writeTempFile(tmp, 'too-large.bin', 10 * 1024 * 1024 + 1);
    const uploaded = storage.storeUploadedFile(tempFile, 'too-large.bin', 'application/octet-stream');

    const response = await postRun(app, {
      language: 'python',
      code: 'print(1)',
      files: [{ id: uploaded.id, path: 'too-large.bin' }]
    });

    expectRejected(response.status);
    expectNoSandboxResidue(workRoot);
  });

  it('does not keep a sandbox directory when referenced uploads together exceed the staging cap', async () => {
    const { app, workRoot, storage, tmp } = harness();
    const files = [];
    for (let i = 0; i < 3; i += 1) {
      const tempFile = writeTempFile(tmp, `part-${i}.bin`, 9 * 1024 * 1024);
      const uploaded = storage.storeUploadedFile(tempFile, `part-${i}.bin`, 'application/octet-stream');
      files.push({ id: uploaded.id, path: `part-${i}.bin` });
    }

    const response = await postRun(app, {
      language: 'python',
      code: 'print(1)',
      files
    });

    expectRejected(response.status);
    expectNoSandboxResidue(workRoot);
  });

  it('does not keep sandbox files when the runner fails after writing into the work directory', async () => {
    const payloadBytes = 1024 * 1024;
    const { app, workRoot } = harness(new ScriptedSandbox((spec) => {
      fs.writeFileSync(path.join(spec.workdir, 'inputs', 'payload.bin'), Buffer.alloc(payloadBytes, 7));
      throw new Error('runner failed after using the work directory');
    }));

    const response = await postRun(app, {
      language: 'python',
      code: 'print(1)'
    });

    expectRejected(response.status);
    expectNoSandboxResidue(workRoot);
  });

  it('does not keep a sandbox directory when storing a returned artifact fails', async () => {
    const { app, workRoot } = harness(new ScriptedSandbox((spec) => ({
      status: 'succeeded',
      exitCode: 0,
      stdout: Buffer.from('ok'),
      stderr: Buffer.alloc(0),
      usage: { wall_ms: 1, cpu_ms: 1, max_rss_mb: 1 },
      artifacts: [
        {
          path: path.join(spec.workdir, 'outputs', 'missing.bin'),
          name: 'missing.bin',
          size: 4
        }
      ]
    })));

    const response = await postRun(app, {
      language: 'go',
      code: 'package main\nfunc main() {}'
    });

    expectRejected(response.status);
    expectNoSandboxResidue(workRoot);
  });

  it('removes the work directory when staging metadata disappears before the runner copies it', async () => {
    const { app, workRoot, storage, tmp } = createDisappearingUploadHarness();
    harnesses.push({ cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) });
    const tempFile = writeTempFile(tmp, 'present.txt', 32);
    const uploaded = storage.storeUploadedFile(tempFile, 'present.txt', 'text/plain');

    const response = await postRun(app, {
      language: 'php',
      code: '<?php echo 1;',
      files: [{ id: uploaded.id, path: 'present.txt' }]
    });

    expectRejected(response.status);
    expectNoSandboxResidue(workRoot);
  });
});

/**
 * First lookup of an upload succeeds, then the bytes are removed so a later
 * lookup or copy fails. A fix that checks the upload and then looks it up
 * again still has to remove the sandbox directory created between those steps.
 */
function createDisappearingUploadHarness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-leak-'));
  const workRoot = path.join(tmp, 'sandbox');
  const storage = new DisappearingUploadStorage({
    baseDir: path.join(tmp, 'storage'),
    baseUrl: 'http://localhost:8080',
    signingKey: 'placeholder-signing-key',
    urlTtlSeconds: 600
  });
  const sandbox = new ScriptedSandbox((spec) => {
    for (const file of spec.stagedFiles) {
      if (file.destPath.includes('..') || path.isAbsolute(file.destPath)) {
        continue;
      }
      const dest = path.join(spec.workdir, 'inputs', file.destPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(file.sourcePath, dest);
    }
    return succeeded(spec);
  });
  const tokenLimits = {
    [PLACEHOLDER_TOKEN]: { label: 'test', rateLimitRps: 100, burst: 100 }
  };
  const orchestrator = new Orchestrator({
    workRoot,
    artifactStorage: storage,
    sandboxRunner: sandbox,
    logger: new Logger({ test: 'sandbox-leak' })
  });
  const app = express();
  app.use(bodyParser.json({ limit: '1mb' }));
  app.use('/v1', new Authenticator({ tokens: tokenLimits }).middleware());
  registerRunRoutes(app, {
    orchestrator,
    runStore: new RunStore(),
    limiter: new TokenBucketLimiter(100, 100),
    tokenLimits
  });
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (Boom.isBoom(err)) {
      res.status(err.output.statusCode).json({ error: err.output.payload });
      return;
    }
    res.status(500).json({ error: 'internal_error' });
  });
  return { tmp, workRoot, storage, app };
}

class DisappearingUploadStorage extends ArtifactStorage {
  private reads = 0;

  public override getUploadedFile(id: string) {
    const uploaded = super.getUploadedFile(id);
    this.reads += 1;
    if (this.reads === 1) {
      fs.rmSync(path.dirname(uploaded.path), { recursive: true, force: true });
    }
    if (this.reads > 1) {
      return super.getUploadedFile(id);
    }
    return uploaded;
  }
}
