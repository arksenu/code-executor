import express from 'express';
import request from 'supertest';
import bodyParser from 'body-parser';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ArtifactStorage } from '../../src/core/storage.js';
import { Authenticator } from '../../src/core/auth.js';
import { TokenBucketLimiter } from '../../src/core/rate_limit.js';
import { RunStore } from '../../src/core/run_store.js';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { DockerSandbox } from '../../src/core/sandbox.js';
import { Logger } from '../../src/util/logger.js';
import { registerRunRoutes } from '../../src/routes/runs.js';

function findRepoRoot(): string {
  const candidates = [process.cwd(), path.resolve(process.cwd(), '..')];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'runners', 'php', 'entrypoint.sh'))) {
      return candidate;
    }
  }
  throw new Error('repository root not found from cwd');
}

const repoRoot = findRepoRoot();
const shimSource = path.join(repoRoot, 'api', 'test', 'security', 'docker-cpu-shim.cjs');
const token = 'test-token';

// One run may use a small fixed parallelism budget. It must not grow with cpu_ms.
const maxCoresPerRun = 2;
// Processor-time accounting is coarser than a millisecond, so allow a short grace.
const cpuGraceMs = 1500;
// One client must not turn a burst of requests into that many overlapping sandboxes.
const maxInFlightPerClient = 4;

const languages = ['python', 'node', 'ruby', 'php', 'go'] as const;
type Language = (typeof languages)[number];

const harmless: Record<Language, string> = {
  python: 'print(1)',
  node: 'console.log(1)',
  ruby: 'puts 1',
  php: '<?php echo 1;',
  go: 'package main\nimport "fmt"\nfunc main() { fmt.Println(1) }\n'
};

const singleLoop: Partial<Record<Language, string>> = {
  php: '<?php while (true) {}',
  node: 'while (true) {}',
  ruby: 'loop {}'
};

function parallelLoop(language: Language, workers: number): string {
  if (language === 'php') {
    return `<?php
$workers = ${workers};
for ($i = 0; $i < $workers; $i++) {
    $pid = pcntl_fork();
    if ($pid === 0) {
        fclose(STDIN);
        fclose(STDOUT);
        fclose(STDERR);
        while (true) {}
    }
}
while (true) { sleep(30); }
`;
  }
  if (language === 'node') {
    return `const { spawn } = require('child_process');
const workers = ${workers};
for (let i = 0; i < workers; i++) {
  spawn(process.execPath, ['-e', 'while (true) {}'], { stdio: 'ignore' });
}
setInterval(() => {}, 1 << 30);
`;
  }
  if (language === 'ruby') {
    return `${workers}.times do
  fork do
    $stdin.close
    $stdout.close
    $stderr.close
    loop {}
  end
end
sleep
`;
  }
  if (language === 'python') {
    return `import os
import time
workers = ${workers}
for _ in range(workers):
    if os.fork() == 0:
        os.close(0)
        os.close(1)
        os.close(2)
        while True:
            pass
while True:
    time.sleep(30)
`;
  }
  throw new Error(`no parallel workload for ${language}`);
}

interface ShimResult {
  cores: number;
  cpuMs?: number;
  leakCpuMs?: number;
  hung?: boolean;
  exitCode?: number;
  error?: string;
  stderr?: string;
}

const originalPath = process.env.PATH ?? '';
const originalSecurity = process.env.DISABLE_SANDBOX_SECURITY;
const originalHostSandbox = process.env.HOST_SANDBOX_DIR;
let binDir = '';

function installShim(): string {
  // npm places node_modules/.bin at the front of PATH. A later edit to
  // process.env.PATH is not what child processes inherit under Jest, so the
  // stand-in docker CLI has to be installed on the PATH the process already has.
  const dir = path.join(repoRoot, 'api', 'node_modules', '.bin');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'docker');
  fs.copyFileSync(shimSource, dest);
  fs.chmodSync(dest, 0o755);
  return dir;
}

const controlPath = '/tmp/code-executor-cpu-test.json';

function useShim(mode: 'record' | 'exec' | 'hold', resultDir: string, releaseFile?: string): void {
  // The sandbox reads these in-process. The docker stand-in is a child and, under
  // Jest, does not observe later process.env edits, so it reads the control file.
  process.env.DISABLE_SANDBOX_SECURITY = '1';
  delete process.env.HOST_SANDBOX_DIR;
  fs.mkdirSync(resultDir, { recursive: true });
  fs.writeFileSync(
    controlPath,
    JSON.stringify({
      mode,
      resultDir,
      repo: repoRoot,
      release: releaseFile ?? ''
    })
  );
}

function restoreEnv(): void {
  process.env.PATH = originalPath;
  if (originalSecurity === undefined) {
    delete process.env.DISABLE_SANDBOX_SECURITY;
  } else {
    process.env.DISABLE_SANDBOX_SECURITY = originalSecurity;
  }
  if (originalHostSandbox === undefined) {
    delete process.env.HOST_SANDBOX_DIR;
  } else {
    process.env.HOST_SANDBOX_DIR = originalHostSandbox;
  }
  fs.rmSync(controlPath, { force: true });
}

function buildApp(burst: number): express.Express {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-api-'));
  const workRoot = path.join(tmp, 'sandbox');
  const storage = new ArtifactStorage({
    baseDir: path.join(tmp, 'storage'),
    baseUrl: 'http://localhost:8080',
    signingKey: 'signing',
    urlTtlSeconds: 600
  });
  const logger = new Logger({ component: 'cpu-budget-test' });
  const sandbox = new DockerSandbox(
    {
      workRoot,
      seccompProfile: path.join(repoRoot, 'seccomp', 'default.json')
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
  const authenticator = new Authenticator({
    tokens: { [token]: { label: 'test', rateLimitRps: 100, burst } }
  });
  app.use(authenticator.middleware());
  registerRunRoutes(app, {
    orchestrator,
    runStore: new RunStore(),
    limiter: new TokenBucketLimiter(100, burst),
    tokenLimits: { [token]: { rateLimitRps: 100, burst } }
  });
  app.use((err: { isBoom?: boolean; output?: { statusCode: number }; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err.isBoom && err.output) {
      res.status(err.output.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: err.message ?? 'error' });
  });
  return app;
}

function readResults(dir: string): ShimResult[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as ShimResult)
    .filter((result) => typeof result.cores === 'number');
}

async function postRun(app: express.Express, body: Record<string, unknown>) {
  return request(app)
    .post('/v1/runs')
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

describe('cpu budget', () => {
  jest.setTimeout(30000);

  beforeAll(() => {
    binDir = installShim();
    // Runner entrypoints reset PATH to the standard directories. The Node image
    // provides `node` on that PATH; this host may only have it elsewhere.
    if (!fs.existsSync('/usr/local/bin/node')) {
      const nodePath = spawnSync('bash', ['-lc', 'command -v node'], { encoding: 'utf8' }).stdout.trim();
      if (nodePath) {
        spawnSync('sudo', ['-n', 'ln', '-sfn', nodePath, '/usr/local/bin/node']);
      }
    }
  });

  afterEach(() => {
    restoreEnv();
  });

  afterAll(() => {
    fs.rmSync(path.join(binDir, 'docker'), { force: true });
    spawnSync('sudo', ['-n', 'bash', '-c', 'for d in /sys/fs/cgroup/ce-*; do [ -d "$d" ] || continue; while read -r p; do kill -9 "$p" 2>/dev/null || true; done < "$d/cgroup.procs"; rmdir "$d" 2>/dev/null || true; done'], { stdio: 'ignore' });
  });

  describe('container cpu allowance', () => {
    it.each(languages)('keeps %s at a small core cap for the maximum cpu budget', async (language) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-record-'));
      useShim('record', dir);
      const res = await postRun(buildApp(5), {
        language,
        code: harmless[language],
        limits: { timeout_ms: 10000, cpu_ms: 20000 }
      });
      expect(res.status).toBe(200);
      const results = readResults(dir);
      expect(results).toHaveLength(1);
      expect(results[0].cores).toBeLessThanOrEqual(maxCoresPerRun);
    });

    it.each(languages)('keeps %s at a small core cap when the client omits limits', async (language) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-record-'));
      useShim('record', dir);
      const res = await postRun(buildApp(5), {
        language,
        code: harmless[language]
      });
      expect(res.status).toBe(200);
      const results = readResults(dir);
      expect(results).toHaveLength(1);
      expect(results[0].cores).toBeLessThanOrEqual(maxCoresPerRun);
    });
  });

  describe('processor time of one busy loop', () => {
    it.each(['php', 'node', 'ruby'] as const)(
      'stops a %s loop once processor time passes the cpu budget',
      async (language) => {
        const cpuMs = 1000;
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-exec-'));
        useShim('exec', dir);
        const res = await postRun(buildApp(5), {
          language,
          code: singleLoop[language],
          limits: { timeout_ms: 5000, cpu_ms: cpuMs, memory_mb: 256 }
        });
        expect(res.status).toBe(200);
        const results = readResults(dir);
        expect(results).toHaveLength(1);
        const result = results[0];
        expect(result.error).toBeUndefined();
        expect(result.hung).toBe(false);
        expect(result.cpuMs).toBeGreaterThan(200);
        expect(result.cpuMs).toBeLessThan(cpuMs + cpuGraceMs);
        expect(result.leakCpuMs).toBeLessThan(250);
      }
    );
  });

  describe('parallel cpu burn inside one run', () => {
    const workers = Math.min(4, os.cpus().length);

    it.each(['php', 'node', 'ruby', 'python'] as const)(
      'does not let one %s run occupy several cores for the whole wall-clock timeout',
      async (language) => {
        expect(workers).toBeGreaterThanOrEqual(2);
        const cpuMs = workers * 1000;
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-parallel-'));
        useShim('exec', dir);
        const res = await postRun(buildApp(5), {
          language,
          code: parallelLoop(language, workers),
          limits: { timeout_ms: 2500, cpu_ms: cpuMs, memory_mb: 256 }
        });
        expect(res.status).toBe(200);
        const results = readResults(dir);
        expect(results).toHaveLength(1);
        const result = results[0];
        expect(result.error).toBeUndefined();
        expect(result.hung).toBe(false);
        expect(result.cpuMs).toBeGreaterThan(200);
        expect(result.cpuMs).toBeLessThan(cpuMs + cpuGraceMs);
        expect(result.leakCpuMs).toBeLessThan(250);
        expect(result.cores).toBeLessThanOrEqual(maxCoresPerRun);
      }
    );
  });

  it('does not run a burst of sandboxes at the same time for one client', async () => {
    const burst = 16;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-hold-'));
    const release = path.join(dir, 'release');
    useShim('hold', dir, release);
    const app = buildApp(burst);
    const pending = Promise.all(
      Array.from({ length: burst }, () =>
        postRun(app, { language: 'php', code: harmless.php, limits: { timeout_ms: 10000, cpu_ms: 20000 } })
      )
    );
    let peak = 0;
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      const inFlight = fs.existsSync(dir)
        ? fs.readdirSync(dir).filter((name) => name.endsWith('.hold')).length
        : 0;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    fs.writeFileSync(release, 'go');
    const responses = await pending;
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(maxInFlightPerClient);
    expect(responses.some((res) => res.status === 200)).toBe(true);
  });
});
