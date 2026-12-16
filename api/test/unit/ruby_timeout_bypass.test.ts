/**
 * A Ruby program that does not exit must not outlive the configured maximum
 * wall-clock limit when the caller supplies a negative timeout or a string.
 * The entrypoint applies that caller value, and POST /v1/runs forwards it
 * through the real limit check and the Docker launcher.
 *
 * These tests fail while that limit can be skipped.
 */
import express from 'express';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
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

const entrypointPath = path.resolve(__dirname, '../../../runners/ruby/entrypoint.sh');

const TOKEN = 'placeholder-token';
const INFINITE_LOOP = 'loop do\n  sleep 1\nend\n';
const DEADLINE_MS = MAX_LIMITS.timeout_ms + 4000;

jest.setTimeout(DEADLINE_MS + 10000);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidsWithCmdline(fragment: string): number[] {
  const pids: number[] = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const text = fs.readFileSync(`/proc/${pid}/cmdline`).toString('utf8').replace(/\0/g, ' ');
      if (!text.includes(fragment)) continue;
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const state = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[0];
      if (state !== 'Z') pids.push(pid);
    } catch {
      // The process exited while we were reading it.
    }
  }
  return pids;
}

function leftoverWorkloads(): number[] {
  const pids = new Set<number>([
    ...pidsWithCmdline('main.rb'),
    ...pidsWithCmdline(entrypointPath)
  ]);
  return [...pids];
}

function killPid(pid: number) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already exited.
    }
  }
}

function releaseWorkMount() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      execFileSync('sudo', ['-n', 'umount', '/work'], { stdio: 'ignore' });
    } catch {
      return;
    }
  }
}

async function runEntrypoint(limits: unknown, deadlineMs: number) {
  fs.rmSync('/work/main.rb', { force: true });
  fs.writeFileSync('/work/main.rb', INFINITE_LOOP);
  const stderr: Buffer[] = [];
  const child = spawn('ruby', [entrypointPath], {
    stdio: ['pipe', 'ignore', 'pipe'],
    detached: true
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr.push(chunk);
  });
  child.stdin?.end(JSON.stringify({ limits, args: [], env: {} }));
  const started = Date.now();
  let exitCode: number | null = null;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', (code) => {
      exitCode = code;
      resolve();
    });
    child.once('error', () => resolve());
  });
  let settled = false;
  await Promise.race([
    exited.then(() => {
      settled = true;
    }),
    sleep(deadlineMs)
  ]);
  const snapshot = {
    settled,
    elapsedMs: Date.now() - started,
    leftovers: leftoverWorkloads(),
    exitCode,
    stderr: Buffer.concat(stderr).toString('utf8').slice(0, 800)
  };
  if (child.pid) killPid(child.pid);
  for (const pid of snapshot.leftovers) killPid(pid);
  await Promise.race([exited, sleep(2000)]);
  return snapshot;
}

function assertStopped(snapshot: { settled: boolean; leftovers: number[]; elapsedMs: number; stderr: string }) {
  if (!snapshot.settled || snapshot.leftovers.length > 0) {
    throw new Error(
      `entrypoint did not enforce the ${MAX_LIMITS.timeout_ms}ms wall-clock limit ` +
        `(settled=${snapshot.settled}, elapsedMs=${snapshot.elapsedMs}, leftovers=${snapshot.leftovers.join(',')}, stderr=${snapshot.stderr})`
    );
  }
}

describe('Ruby wall-clock limit', () => {
  beforeAll(() => {
    const uid = execFileSync('id', ['-u']).toString().trim();
    const gid = execFileSync('id', ['-g']).toString().trim();
    execFileSync('sudo', ['-n', 'mkdir', '-p', '/work']);
    execFileSync('sudo', ['-n', 'chown', `${uid}:${gid}`, '/work']);
    releaseWorkMount();
  });

  afterEach(() => {
    for (const pid of leftoverWorkloads()) killPid(pid);
    releaseWorkMount();
  });

  describe('runner entrypoint', () => {
    it('stops an infinite loop when timeout_ms is within the maximum', async () => {
      const snapshot = await runEntrypoint({ timeout_ms: 1000 }, 8000);
      expect(snapshot.settled).toBe(true);
      expect(snapshot.leftovers).toEqual([]);
      expect(snapshot.elapsedMs).toBeGreaterThan(500);
      expect(snapshot.exitCode).not.toBeNull();
    });

    it('stops an infinite loop when timeout_ms is negative', async () => {
      const snapshot = await runEntrypoint({ timeout_ms: -1 }, DEADLINE_MS);
      assertStopped(snapshot);
    });

    it('stops an infinite loop when timeout_ms is a non-numeric string', async () => {
      const snapshot = await runEntrypoint({ timeout_ms: 'not-a-number' }, DEADLINE_MS);
      assertStopped(snapshot);
    });

    it('stops an infinite loop when timeout_ms is a numeric string', async () => {
      const snapshot = await runEntrypoint({ timeout_ms: '1000' }, DEADLINE_MS);
      assertStopped(snapshot);
    });
  });

  describe('POST /v1/runs', () => {
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-shim-'));
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-shim-state-'));
    const dockerLink = '/usr/local/bin/docker';
    const savedHostSandbox = process.env.HOST_SANDBOX_DIR;
    let app: express.Express;

    beforeAll(() => {
      const shim = `#!/bin/bash
set -u
STATE=${JSON.stringify(stateDir)}
ENTRYPOINT=${JSON.stringify(entrypointPath)}
mkdir -p "$STATE"
cmd="\${1:-}"
shift || true
if [[ "$cmd" == "kill" || "$cmd" == "stop" || "$cmd" == "rm" ]]; then
  for name in "$@"; do
    [[ "$name" == -* ]] && continue
    pidfile="$STATE/$name.workload.pid"
    if [[ -f "$pidfile" ]]; then
      pid=$(cat "$pidfile")
      kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
    fi
  done
  exit 0
fi
if [[ "$cmd" != "run" ]]; then
  echo "unsupported docker command: $cmd" >&2
  exit 1
fi
src=""
name=""
args=("$@")
i=0
while [[ $i -lt \${#args[@]} ]]; do
  a="\${args[$i]}"
  if [[ "$a" == "--name" ]]; then
    i=$((i + 1))
    name="\${args[$i]}"
  elif [[ "$a" == "--mount" ]]; then
    i=$((i + 1))
    m="\${args[$i]}"
    if [[ "$m" == *"dst=/work"* ]]; then
      src=$(printf '%s' "$m" | sed -n 's/.*src=\\(.*\\),dst=\\/work.*/\\1/p')
    fi
  fi
  i=$((i + 1))
done
if [[ -z "$src" || -z "$name" ]]; then
  printf 'could not parse docker run arguments:\\n' >&2
  printf ' [%s]\\n' "$@" >&2
  exit 1
fi
set -e
sudo -n mount --bind "$src" /work </dev/null
set +e
set -m
ruby "$ENTRYPOINT" &
pid=$!
echo $$ > "$STATE/$name.shim.pid"
echo "$pid" > "$STATE/$name.workload.pid"
cleanup() {
  kill -KILL -- "-$pid" 2>/dev/null || true
  kill -KILL "$pid" 2>/dev/null || true
  sudo -n umount /work </dev/null 2>/dev/null || true
}
trap cleanup EXIT TERM INT
set +e
wait "$pid"
status=$?
exit "$status"
`;
      const shimPath = path.join(shimDir, 'docker');
      fs.writeFileSync(shimPath, shim, { mode: 0o755 });
      // The launcher looks up `docker` on the PATH the process was started with.
      // Point that name at this shim for the duration of the test.
      if (fs.existsSync(dockerLink)) {
        throw new Error(`refusing to replace existing ${dockerLink}`);
      }
      execFileSync('sudo', ['-n', 'ln', '-sfn', shimPath, dockerLink]);
      delete process.env.HOST_SANDBOX_DIR;

      const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ruby-runs-'));
      const storage = new ArtifactStorage({
        baseDir: path.join(workRoot, 'storage'),
        baseUrl: 'http://localhost:8080',
        signingKey: 'signing',
        urlTtlSeconds: 600
      });
      const sandbox = new DockerSandbox(
        {
          workRoot,
          seccompProfile: path.resolve(entrypointPath, '../../../seccomp/default.json')
        },
        new Logger({ test: 'ruby-timeout' })
      );
      const orchestrator = new Orchestrator({
        workRoot,
        artifactStorage: storage,
        sandboxRunner: sandbox,
        logger: new Logger({ test: 'ruby-timeout' })
      });
      app = express();
      app.use(bodyParser.json({ limit: '1mb' }));
      app.use(new Authenticator({
        tokens: { [TOKEN]: { label: 'test', rateLimitRps: 100, burst: 100 } }
      }).middleware());
      registerRunRoutes(app, {
        orchestrator,
        runStore: new RunStore(),
        limiter: new TokenBucketLimiter(100, 100),
        tokenLimits: { [TOKEN]: { label: 'test', rateLimitRps: 100, burst: 100 } }
      });
      app.use((err: { isBoom?: boolean; output?: { statusCode: number }; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        if (err?.isBoom && err.output) {
          res.status(err.output.statusCode).json({ error: err.message });
          return;
        }
        res.status(500).json({ error: err?.message ?? 'error' });
      });
    });

    afterAll(() => {
      for (const name of fs.readdirSync(stateDir)) {
        const pid = Number(fs.readFileSync(path.join(stateDir, name), 'utf8').trim());
        if (Number.isFinite(pid)) killPid(pid);
      }
      releaseWorkMount();
      try {
        if (fs.readlinkSync(dockerLink) === path.join(shimDir, 'docker')) {
          execFileSync('sudo', ['-n', 'rm', '-f', dockerLink]);
        }
      } catch {
        // The link was already removed.
      }
      if (savedHostSandbox === undefined) delete process.env.HOST_SANDBOX_DIR;
      else process.env.HOST_SANDBOX_DIR = savedHostSandbox;
    });

    async function postRun(limits: unknown, deadlineMs: number) {
      const started = Date.now();
      let settled = false;
      let status = 0;
      let body: unknown;
      const pending = request(app)
        .post('/v1/runs')
        .set('Authorization', `Bearer ${TOKEN}`)
        .send({ language: 'ruby', code: INFINITE_LOOP, limits })
        .then((res) => {
          settled = true;
          status = res.status;
          body = res.body;
        })
        .catch((err: Error) => {
          settled = true;
          body = err.message;
        });
      await Promise.race([pending, sleep(deadlineMs)]);
      const snapshot = {
        settled,
        status,
        body,
        elapsedMs: Date.now() - started,
        leftovers: leftoverWorkloads(),
        startedWorkload: fs.readdirSync(stateDir).some((name) => name.endsWith('.workload.pid'))
      };
      for (const name of fs.readdirSync(stateDir)) {
        const pid = Number(fs.readFileSync(path.join(stateDir, name), 'utf8').trim());
        if (Number.isFinite(pid)) killPid(pid);
      }
      releaseWorkMount();
      await Promise.race([pending, sleep(5000)]);
      for (const name of fs.readdirSync(stateDir)) {
        fs.rmSync(path.join(stateDir, name), { force: true });
      }
      return snapshot;
    }

    it('stops an infinite loop when timeout_ms is within the maximum', async () => {
      const snapshot = await postRun({ timeout_ms: 1000 }, 8000);
      expect(snapshot.settled).toBe(true);
      expect(snapshot.status).toBe(200);
      expect(snapshot.startedWorkload).toBe(true);
      expect(snapshot.leftovers).toEqual([]);
      expect(snapshot.elapsedMs).toBeGreaterThan(500);
    });

    it.each([-1, 'not-a-number', '1000'])(
      'does not keep a ruby run alive when timeout_ms is %p',
      async (timeout) => {
        const snapshot = await postRun({ timeout_ms: timeout }, DEADLINE_MS);
        const rejected = snapshot.settled && snapshot.status >= 400 && snapshot.status < 500 && snapshot.leftovers.length === 0;
        const enforced = snapshot.settled && snapshot.startedWorkload && snapshot.leftovers.length === 0 && snapshot.status > 0 && snapshot.status < 500;
        if (!rejected && !enforced) {
          throw new Error(
            `POST /v1/runs did not enforce the ${MAX_LIMITS.timeout_ms}ms wall-clock limit ` +
              `for timeout_ms=${JSON.stringify(timeout)}: ${JSON.stringify(snapshot)}`
          );
        }
      }
    );
  });
});
