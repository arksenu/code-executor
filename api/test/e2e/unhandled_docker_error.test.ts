import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const apiRoot = path.resolve(__dirname, '..', '..');
const dockerStub = path.join(apiRoot, 'test', 'fixtures', 'docker-cli-stub.mjs');
const apiToken = 'placeholder-token';
const hostCpus = 8;

let server: ChildProcess | undefined;
let baseUrl = '';
let scratch = '';

/**
 * Larger than the kernel pipe buffer and under the 1 MB JSON body limit.
 * Docker does not read this spec until container create succeeds, so a rejected
 * create closes the pipe while the write is still pending.
 */
function oversizedEnvironment(): Record<string, string> {
  return { PAYLOAD: 'A'.repeat(700 * 1024) };
}

describe('unhandled docker launcher errors', () => {
  beforeAll(() => {
    fs.chmodSync(dockerStub, 0o755);
    const capacity = measurePipeCapacity();
    if (700 * 1024 <= capacity) {
      throw new Error(`run spec payload is not larger than the pipe buffer (${capacity})`);
    }
  });

  beforeEach(async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'code-executor-'));
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const stubDir = path.join(scratch, 'bin');
    fs.mkdirSync(stubDir);
    fs.symlinkSync(dockerStub, path.join(stubDir, 'docker'));
    server = spawn(process.execPath, ['--loader', 'ts-node/esm', 'src/index.ts'], {
      cwd: apiRoot,
      env: {
        ...process.env,
        PORT: String(port),
        API_KEYS: `${apiToken}:test:50:50`,
        SIGNING_KEY: 'test-signing-key',
        SANDBOX_WORKDIR: path.join(scratch, 'sandbox'),
        STORAGE_DIR: path.join(scratch, 'storage'),
        PUBLIC_BASE_URL: baseUrl,
        PATH: `${stubDir}${path.delimiter}${process.env.PATH ?? ''}`,
        DOCKER_STUB_NCPU: String(hostCpus),
        DISABLE_SANDBOX_SECURITY: '1'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    server.stdout?.on('data', () => undefined);
    server.stderr?.on('data', () => undefined);
    await waitForHealthy(baseUrl, server);
  }, 20000);

  afterEach(async () => {
    const child = server;
    server = undefined;
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
    if (scratch) {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('completes a normal run without stopping the API', async () => {
    const response = await postRun({ language: 'python', code: 'print(1)' });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status?: string };
    expect(body.status).toBe('succeeded');
    await expectHealthy();
  });

  it.each([
    ['memory budget Docker rejects as below 6MiB', { memory_mb: 1 }],
    ['negative memory budget', { memory_mb: -1 }],
    ['negative CPU budget', { cpu_ms: -100 }],
    ['non-numeric CPU budget', { cpu_ms: 'not-a-number' }],
    [`CPU budget above a ${hostCpus}-CPU host but within the API maximum`, { cpu_ms: 20000 }]
  ])(
    'keeps serving after a run whose %s is paired with a large environment',
    async (_label, limits) => {
      const outcome = await postRunSettled({
        language: 'python',
        code: 'print(1)',
        limits,
        env: oversizedEnvironment()
      });
      await new Promise((resolve) => setTimeout(resolve, 250));

      expect(server?.exitCode).toBeNull();
      expect(outcome.completed).toBe(true);
      await expectHealthy();

      const followUp = await postRun({ language: 'python', code: 'print(1)' });
      expect(followUp.status).toBe(200);
      expect(server?.exitCode).toBeNull();
    },
    20000
  );
});

function postRun(body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/v1/runs`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiToken}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify(body)
  });
}

async function postRunSettled(body: unknown): Promise<{ completed: boolean; status?: number }> {
  try {
    const response = await postRun(body);
    return { completed: true, status: response.status };
  } catch {
    return { completed: false };
  }
}

async function expectHealthy(): Promise<void> {
  const response = await fetch(`${baseUrl}/v1/health`);
  expect(response.status).toBe(200);
  expect(server?.exitCode).toBeNull();
}

function measurePipeCapacity(): number {
  const result = spawnSync('python3', ['-c', 'import fcntl,os; r,_w=os.pipe(); print(fcntl.fcntl(r, 1032))'], {
    encoding: 'utf8'
  });
  const size = Number(result.stdout.trim());
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error(`could not measure the default pipe capacity: ${result.stderr}`);
  }
  return size;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const address = listener.address();
      if (!address || typeof address === 'string') {
        listener.close();
        reject(new Error('no port'));
        return;
      }
      const { port } = address;
      listener.close(() => resolve(port));
    });
  });
}

async function waitForHealthy(url: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 15000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`API exited before becoming healthy (code ${child.exitCode})`);
    }
    try {
      const response = await fetch(`${url}/v1/health`);
      if (response.status === 200) {
        return;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`API did not become healthy: ${String(lastError)}`);
}
