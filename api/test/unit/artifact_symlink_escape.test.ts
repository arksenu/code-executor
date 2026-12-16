import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import bodyParser from 'body-parser';
import { DockerSandbox } from '../../src/core/sandbox.js';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { ArtifactStorage } from '../../src/core/storage.js';
import { Authenticator } from '../../src/core/auth.js';
import { TokenBucketLimiter } from '../../src/core/rate_limit.js';
import { RunStore } from '../../src/core/run_store.js';
import { Logger } from '../../src/util/logger.js';
import { registerFileRoutes } from '../../src/routes/files.js';
import { registerRunRoutes } from '../../src/routes/runs.js';

const token = 'test-token';

/**
 * Stand-in for the container runtime only. DockerSandbox.run writes the guest
 * source, spawns `docker`, and then collects outputs itself. This stub applies
 * the filesystem change encoded in that source and exits, so the assertions
 * below run the real post-run collection, storage, and signed download path.
 */
const dockerStub = `const fs = require('fs');
const path = require('path');
let src = '';
for (const arg of process.argv.slice(2)) {
  const match = /^type=bind,src=(.*),dst=\\/work$/.exec(arg);
  if (match) src = match[1];
}
if (src) {
  const code = fs.readFileSync(path.join(src, 'main.go'), 'utf8');
  const outputs = path.join(src, 'outputs');
  const replaceOutputs = /^\\/\\/ replace-outputs (\\S+)$/m.exec(code);
  if (replaceOutputs) {
    fs.rmSync(outputs, { recursive: true, force: true });
    fs.symlinkSync(replaceOutputs[1], outputs);
  }
  const plant = /^\\/\\/ plant-regular-output (\\S+) (\\S+)$/m.exec(code);
  if (plant) {
    fs.mkdirSync(outputs, { recursive: true });
    fs.writeFileSync(path.join(outputs, plant[1]), plant[2]);
  }
  const linkFile = /^\\/\\/ plant-symlink-output (\\S+) (\\S+)$/m.exec(code);
  if (linkFile) {
    fs.mkdirSync(outputs, { recursive: true });
    fs.symlinkSync(linkFile[2], path.join(outputs, linkFile[1]));
  }
  if (code.includes('// benign-output')) {
    fs.mkdirSync(outputs, { recursive: true });
    fs.writeFileSync(path.join(outputs, 'result.txt'), 'benign-artifact-bytes');
  }
  const replaceUsage = /^\\/\\/ replace-usage (\\S+)$/m.exec(code);
  if (replaceUsage) {
    const usagePath = path.join(src, 'usage.json');
    fs.rmSync(usagePath, { force: true });
    fs.symlinkSync(replaceUsage[1], usagePath);
  }
}
process.exit(0);
`;

function treeContains(dir: string, needle: string): boolean {
  if (!fs.existsSync(dir)) return false;
  const needleBytes = Buffer.from(needle);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (treeContains(full, needle)) return true;
    } else if (entry.isFile() && fs.readFileSync(full).includes(needleBytes)) {
      return true;
    }
  }
  return false;
}

function filesIntact(files: Array<{ path: string; text: string }>): boolean {
  return files.every((file) => {
    try {
      const stat = fs.lstatSync(file.path);
      return stat.isFile() && !stat.isSymbolicLink() && fs.readFileSync(file.path, 'utf8') === file.text;
    } catch {
      return false;
    }
  });
}

describe('sandbox artifact collection symlink escape', () => {
  let stubPath: string | undefined;
  let root: string;
  const previousHostSandbox = process.env.HOST_SANDBOX_DIR;

  beforeAll(() => {
    // DockerSandbox spawns `docker` with the process environment captured at
    // startup. Install the stub into a directory already on that PATH.
    const inherited = spawnSync('/usr/bin/printenv', ['PATH'], { encoding: 'utf8' }).stdout ?? '';
    const dirs = inherited.trim().split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
      try {
        fs.accessSync(dir, fs.constants.W_OK);
      } catch {
        continue;
      }
      const candidate = path.join(dir, 'docker');
      if (fs.existsSync(candidate)) continue;
      fs.writeFileSync(candidate, `#!${process.execPath}\n${dockerStub}`, { mode: 0o755 });
      fs.chmodSync(candidate, 0o755);
      stubPath = candidate;
      break;
    }
    if (!stubPath) {
      throw new Error('no writable directory on PATH for the docker stub');
    }
    delete process.env.HOST_SANDBOX_DIR;
  });

  afterAll(() => {
    if (previousHostSandbox === undefined) delete process.env.HOST_SANDBOX_DIR;
    else process.env.HOST_SANDBOX_DIR = previousHostSandbox;
    if (stubPath) fs.rmSync(stubPath, { force: true });
  });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-symlink-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function createApp() {
    const workRoot = path.join(root, 'work');
    const storageDir = path.join(root, 'storage');
    fs.mkdirSync(workRoot, { recursive: true });
    const storage = new ArtifactStorage({
      baseDir: storageDir,
      baseUrl: 'http://localhost:8080',
      signingKey: 'test-signing-key',
      urlTtlSeconds: 600
    });
    const sandbox = new DockerSandbox(
      { workRoot, seccompProfile: path.join(root, 'seccomp.json') },
      new Logger({ test: 'sandbox' })
    );
    const orchestrator = new Orchestrator({
      workRoot,
      artifactStorage: storage,
      sandboxRunner: sandbox,
      logger: new Logger({ test: 'orchestrator' })
    });
    const app = express();
    app.use(bodyParser.json({ limit: '1mb' }));
    const authenticator = new Authenticator({
      tokens: { [token]: { label: 'test', rateLimitRps: 100, burst: 100 } }
    });
    app.use('/v1', authenticator.middleware());
    registerFileRoutes(app, { storage });
    registerRunRoutes(app, {
      orchestrator,
      runStore: new RunStore(),
      limiter: new TokenBucketLimiter(100, 100),
      tokenLimits: { [token]: { label: 'test', rateLimitRps: 100, burst: 100 } }
    });
    app.use((err: { output?: { statusCode?: number }; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(err.output?.statusCode ?? 500).json({ error: err.message ?? 'error' });
    });
    return { app, storageDir };
  }

  async function runGo(app: express.Express, code: string) {
    return request(app)
      .post('/v1/runs')
      .set('Authorization', `Bearer ${token}`)
      .send({ language: 'go', code });
  }

  function payloadText(res: request.Response): string {
    const parts: string[] = [];
    if (typeof res.text === 'string') parts.push(res.text);
    if (Buffer.isBuffer(res.body)) parts.push(res.body.toString('utf8'));
    else if (res.body && typeof res.body === 'object') parts.push(JSON.stringify(res.body));
    else if (typeof res.body === 'string') parts.push(res.body);
    return parts.join('\n');
  }

  async function responseAndDownloads(app: express.Express, res: request.Response): Promise<string> {
    let combined = payloadText(res);
    const artifacts: Array<{ url?: string }> = res.body?.artifacts ?? [];
    for (const artifact of artifacts) {
      if (!artifact.url) continue;
      const url = new URL(artifact.url);
      const download = await request(app)
        .get(`${url.pathname}${url.search}`)
        .set('Authorization', `Bearer ${token}`)
        .buffer(true)
        .parse((parserRes, callback) => {
          const chunks: Buffer[] = [];
          parserRes.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
          parserRes.on('end', () => callback(null, Buffer.concat(chunks)));
        });
      combined += `\n${payloadText(download)}`;
    }
    return combined;
  }

  async function exposure(
    code: string,
    sentinels: string[],
    outsideFiles: Array<{ path: string; text: string }>
  ) {
    const { app, storageDir } = createApp();
    const res = await runGo(app, code);
    const body = await responseAndDownloads(app, res);
    return {
      storage: sentinels.some((sentinel) => treeContains(storageDir, sentinel)),
      response: sentinels.some((sentinel) => body.includes(sentinel)),
      intact: filesIntact(outsideFiles)
    };
  }

  it('still returns a regular file written under outputs', async () => {
    const { app, storageDir } = createApp();
    const res = await runGo(app, 'package main\n// benign-output\nfunc main() {}\n');
    expect(res.status).toBe(200);
    const body = await responseAndDownloads(app, res);
    expect(body).toContain('benign-artifact-bytes');
    expect(treeContains(storageDir, 'benign-artifact-bytes')).toBe(true);
  });

  it('does not publish or delete files when outputs is an absolute symlink', async () => {
    const secretDir = path.join(root, 'etc-like');
    fs.mkdirSync(secretDir);
    const alpha = 'absolute-symlink-sentinel-alpha';
    const beta = 'absolute-symlink-sentinel-beta';
    const nested = 'absolute-symlink-sentinel-nested';
    const files = [
      { path: path.join(secretDir, 'alpha.txt'), text: alpha },
      { path: path.join(secretDir, 'beta.txt'), text: beta },
      { path: path.join(secretDir, 'nested', 'hidden.txt'), text: nested }
    ];
    fs.mkdirSync(path.join(secretDir, 'nested'));
    for (const file of files) fs.writeFileSync(file.path, file.text);

    const result = await exposure(
      `package main\n// replace-outputs ${secretDir}\nfunc main() {}\n`,
      [alpha, beta, nested],
      files
    );
    expect(result).toEqual({ storage: false, response: false, intact: true });
  });

  it('does not publish or delete files when outputs is a relative symlink outside the run', async () => {
    const secretDir = path.join(root, 'secret');
    fs.mkdirSync(secretDir);
    const sentinel = 'relative-symlink-sentinel';
    const file = { path: path.join(secretDir, 'gamma.txt'), text: sentinel };
    fs.writeFileSync(file.path, file.text);
    // The symlink is <workRoot>/<runId>/outputs. Its parent is the run directory,
    // two levels below <root>, so this target resolves to <root>/secret.
    const relativeTarget = path.join('..', '..', 'secret');

    const result = await exposure(
      `package main\n// replace-outputs ${relativeTarget}\nfunc main() {}\n`,
      [sentinel],
      [file]
    );
    expect(result).toEqual({ storage: false, response: false, intact: true });
  });

  it('does not publish outside bytes when an output file is replaced with a symlink after it is first looked up', async () => {
    const secret = path.join(root, 'later-secret.txt');
    const sentinel = 'toctou-symlink-sentinel';
    fs.writeFileSync(secret, sentinel);
    const benignPathSuffix = `${path.sep}outputs${path.sep}note.txt`;
    const fsMutable = fs as unknown as {
      statSync: typeof fs.statSync;
      lstatSync: typeof fs.lstatSync;
      realpathSync: typeof fs.realpathSync;
    };
    const origStat = fsMutable.statSync;
    const origLstat = fsMutable.lstatSync;
    const origRealpath = fsMutable.realpathSync;
    const origNative = origRealpath.native;
    let swapped = false;
    const maybeSwap = (target: unknown) => {
      const text = Buffer.isBuffer(target) ? target.toString() : String(target ?? '');
      if (swapped || !text.endsWith(benignPathSuffix)) return;
      swapped = true;
      const benignPath = text;
      fs.rmSync(benignPath, { force: true });
      fs.symlinkSync(secret, benignPath);
    };
    const wrap = <T extends (target: never, ...rest: never[]) => unknown>(fn: T): T =>
      function wrapped(this: unknown, target: never, ...rest: never[]) {
        const value = fn.call(this, target, ...rest);
        maybeSwap(target);
        return value;
      } as T;
    fsMutable.statSync = wrap(origStat as never) as typeof fs.statSync;
    fsMutable.lstatSync = wrap(origLstat as never) as typeof fs.lstatSync;
    const wrappedRealpath = wrap(origRealpath as never) as typeof fs.realpathSync;
    wrappedRealpath.native = wrap(origNative as never);
    fsMutable.realpathSync = wrappedRealpath;

    try {
      const result = await exposure(
        'package main\n// plant-regular-output note.txt benign-note\nfunc main() {}\n',
        [sentinel],
        [{ path: secret, text: sentinel }]
      );
      expect(result).toEqual({ storage: false, response: false, intact: true });
    } finally {
      fsMutable.statSync = origStat;
      fsMutable.lstatSync = origLstat;
      fsMutable.realpathSync = origRealpath;
      fsMutable.realpathSync.native = origNative;
    }
  });

  it('does not return outside bytes when usage.json is a symlink', async () => {
    const secret = path.join(root, 'usage-secret.json');
    const sentinel = 'usage-symlink-sentinel';
    const text = JSON.stringify({ wall_ms: 1, cpu_ms: 1, max_rss_mb: 1, marker: sentinel });
    fs.writeFileSync(secret, text);

    const result = await exposure(
      `package main\n// replace-usage ${secret}\nfunc main() {}\n`,
      [sentinel],
      [{ path: secret, text }]
    );
    expect(result).toEqual({ storage: false, response: false, intact: true });
  });

  it('does not publish a symlink already stored inside outputs', async () => {
    const secret = path.join(root, 'linked-secret.txt');
    const sentinel = 'inside-symlink-sentinel';
    fs.writeFileSync(secret, sentinel);

    const result = await exposure(
      `package main\n// plant-symlink-output link.txt ${secret}\nfunc main() {}\n`,
      [sentinel],
      [{ path: secret, text: sentinel }]
    );
    expect(result).toEqual({ storage: false, response: false, intact: true });
  });
});
