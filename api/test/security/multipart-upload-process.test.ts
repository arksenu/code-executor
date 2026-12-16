import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

const token = 'placeholder-token';
const apiRoot = path.resolve(__dirname, '../..');
const serverPath = path.join(__dirname, 'upload-server.ts');

function multipart(fields: Array<[string, string]>): { body: Buffer; contentType: string } {
  const boundary = '----code-executor-boundary';
  const parts = fields.map(
    ([name, value]) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
  );
  parts.push(`--${boundary}--\r\n`);
  return {
    body: Buffer.from(parts.join('')),
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}

function startServer(): ChildProcess {
  return spawn(process.execPath, ['--loader', 'ts-node/esm', serverPath], {
    cwd: apiRoot,
    env: { ...process.env, TEST_TOKEN: token },
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function waitForPort(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`upload server did not start\n${stderr}`));
    }, 20000);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      const match = stdout.match(/PORT (\d+)/);
      if (!match || settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Number(match[1]));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`upload server exited during startup (${code})\n${stderr}`));
    });
  });
}

function request(
  port: number,
  method: string,
  urlPath: string,
  fields?: Array<[string, string]>,
  withToken = false
): Promise<{ status: number }> {
  const payload = fields ? multipart(fields) : undefined;
  const headers: Record<string, string | number> = {};
  if (payload) {
    headers['Content-Type'] = payload.contentType;
    headers['Content-Length'] = payload.body.length;
  }
  if (withToken) headers.Authorization = `Bearer ${token}`;

  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: urlPath, method, headers, timeout: 5000 },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('request timed out'));
    });
    if (payload) req.end(payload.body);
    else req.end();
  });
}

describe('multipart upload process survival', () => {
  let child: ChildProcess;
  let port: number;

  beforeAll(async () => {
    child = startServer();
    port = await waitForPort(child);
  }, 20000);

  afterAll(() => {
    if (child && child.exitCode === null) child.kill('SIGTERM');
  });

  it('does not exit the API process when a nested multipart field overflows the parser', async () => {
    const healthBefore = await request(port, 'GET', '/v1/health');
    expect(healthBefore.status).toBe(200);

    const nestedFields: Array<[string, string]> = [
      ['items[4294967294]', 'x'],
      ['items[]', 'y']
    ];

    try {
      await request(port, 'POST', '/v1/files', nestedFields, true);
    } catch {
      // A refused connection is the failure mode the assertions below check.
    }

    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(child.exitCode).toBeNull();

    let healthAfter: { status: number };
    try {
      healthAfter = await request(port, 'GET', '/v1/health');
    } catch {
      throw new Error('API process stopped accepting requests after the multipart upload');
    }
    expect(healthAfter.status).toBe(200);

    const followUp = await request(port, 'POST', '/v1/files', [['note', 'ok']], true);
    expect(followUp.status).toBeGreaterThanOrEqual(200);
    expect(followUp.status).toBeLessThan(600);
  }, 20000);
});
