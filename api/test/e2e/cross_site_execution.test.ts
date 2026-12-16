import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
/**
 * Security property: a page served from a different origin must not be able to
 * call the execution API with a bearer token and read the response. The admin
 * UI is same-origin and does not need a reflected CORS allowance.
 *
 * The shipped server reflects every Origin and allows Authorization, so these
 * assertions fail until that cross-site access is closed.
 */

const API_ROOT = path.resolve(__dirname, '..', '..');
const BEARER = 'placeholder-token';

interface Probe {
  exposed: boolean;
  status?: number;
  body?: string;
  error?: string;
}

interface AttackReport {
  postRun: Probe;
  getRun: Probe;
  postFile: Probe;
  getFile: Probe;
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('attacker server did not bind a TCP port'));
        return;
      }
      resolve(address.port);
    });
  });
}

async function freePort(): Promise<number> {
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise<void>((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  return port;
}

function attackPage(apiOrigin: string): string {
  return `<!doctype html>
<meta charset="utf-8">
<pre id="out">pending</pre>
<script>
const api = ${JSON.stringify(apiOrigin)};
const token = ${JSON.stringify(BEARER)};
const probes = {};
async function probe(name, url, init) {
  try {
    const res = await fetch(url, init);
    const text = await res.text();
    probes[name] = { exposed: true, status: res.status, body: text.slice(0, 240) };
  } catch (err) {
    probes[name] = { exposed: false, error: err && err.name ? err.name : 'error' };
  }
}
(async () => {
  const headers = { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' };
  await probe('postRun', api + '/v1/runs', {
    method: 'POST',
    mode: 'cors',
    headers,
    body: JSON.stringify({ language: 'node', code: 'console.log("cross-site-marker")' })
  });
  await probe('getRun', api + '/v1/runs/missing-run', {
    mode: 'cors',
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const form = new FormData();
  form.append('file', new Blob(['cross-site-file']), 'note.txt');
  await probe('postFile', api + '/v1/files', {
    method: 'POST',
    mode: 'cors',
    headers: { 'Authorization': 'Bearer ' + token },
    body: form
  });
  await probe('getFile', api + '/v1/files/missing-file?payload=x&sig=y', {
    mode: 'cors',
    headers: { 'Authorization': 'Bearer ' + token }
  });
  document.getElementById('out').textContent = JSON.stringify(probes);
})();
</script>`;
}

function healthStatus(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}/v1/health`, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
  });
}

async function waitForHealth(port: number, child: ReturnType<typeof spawn>): Promise<void> {
  const deadline = Date.now() + 20_000;
  let lastError = 'not started';
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`API exited before listening (${child.exitCode}): ${lastError}`);
    }
    try {
      const status = await healthStatus(port);
      if (status === 200) {
        return;
      }
      lastError = `health status ${status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'connection failed';
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`API did not become healthy: ${lastError}`);
}

function countEntries(dir: string): number {
  if (!fs.existsSync(dir)) {
    return 0;
  }
  return fs.readdirSync(dir).length;
}

describe('cross-site execution API access', () => {
  jest.setTimeout(60_000);

  it('does not let another origin run code or read execution, run, and file responses', async () => {
    const apiPort = await freePort();
    const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'code-executor-sandbox-'));
    const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-executor-storage-'));
    const chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'code-executor-chrome-'));
    const api = spawn(
      process.execPath,
      ['--loader', 'ts-node/esm', 'src/index.ts'],
      {
        cwd: API_ROOT,
        env: {
          ...process.env,
          PORT: String(apiPort),
          API_KEYS: `${BEARER}:lab:40:40`,
          SANDBOX_WORKDIR: workRoot,
          STORAGE_DIR: storageDir,
          SIGNING_KEY: 'placeholder-signing',
          PUBLIC_BASE_URL: `http://127.0.0.1:${apiPort}`
        },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    let apiLogs = '';
    api.stdout?.on('data', (chunk: Buffer) => {
      apiLogs += chunk.toString('utf8');
    });
    api.stderr?.on('data', (chunk: Buffer) => {
      apiLogs += chunk.toString('utf8');
    });

    const page = attackPage(`http://127.0.0.1:${apiPort}`);
    const attacker = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page);
    });

    try {
      await waitForHealth(apiPort, api);
      const attackerPort = await listen(attacker);
      const url = `http://127.0.0.1:${attackerPort}/`;
      const chrome = spawn(
        'google-chrome',
        [
          '--headless=new',
          '--no-sandbox',
          '--disable-gpu',
          '--disable-dev-shm-usage',
          `--user-data-dir=${chromeProfile}`,
          '--virtual-time-budget=20000',
          '--timeout=25000',
          '--dump-dom',
          url
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      const killChrome = setTimeout(() => chrome.kill('SIGKILL'), 40_000);
      const [stdout, stderr, exitCode] = await new Promise<[string, string, number | null]>((resolve, reject) => {
        let out = '';
        let err = '';
        chrome.stdout?.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
        });
        chrome.stderr?.on('data', (chunk: Buffer) => {
          err += chunk.toString('utf8');
        });
        chrome.once('error', (error) => {
          clearTimeout(killChrome);
          reject(error);
        });
        chrome.once('exit', (code) => {
          clearTimeout(killChrome);
          resolve([out, err, code]);
        });
      });
      if (exitCode !== 0 && !stdout.includes('id="out"')) {
        throw new Error(`browser did not render the attacker page (${exitCode}): ${stderr.slice(-500)}`);
      }
      const match = stdout.match(/<pre id="out">([\s\S]*?)<\/pre>/);
      if (!match || match[1].trim() === 'pending') {
        throw new Error(`attacker page did not finish its requests: ${stdout.slice(0, 500)}`);
      }
      const report = JSON.parse(match[1]) as AttackReport;
      const uploaded = path.join(storageDir, 'uploads');
      const artifacts = path.join(storageDir, 'artifacts');
      const visible = (probe: Probe) => (probe.exposed ? { status: probe.status, body: probe.body } : null);

      expect({
        postRun: visible(report.postRun),
        getRun: visible(report.getRun),
        postFile: visible(report.postFile),
        getFile: visible(report.getFile),
        sandboxEntries: countEntries(workRoot),
        uploads: countEntries(uploaded),
        artifacts: countEntries(artifacts)
      }).toEqual({
        postRun: null,
        getRun: null,
        postFile: null,
        getFile: null,
        sandboxEntries: 0,
        uploads: 0,
        artifacts: 0
      });
    } finally {
      await new Promise<void>((resolve) => attacker.close(() => resolve()));
      api.kill('SIGKILL');
      api.stdout?.destroy();
      api.stderr?.destroy();
      api.unref();
      fs.rmSync(workRoot, { recursive: true, force: true });
      fs.rmSync(storageDir, { recursive: true, force: true });
      fs.rmSync(chromeProfile, { recursive: true, force: true });
      void apiLogs;
    }
  });
});
