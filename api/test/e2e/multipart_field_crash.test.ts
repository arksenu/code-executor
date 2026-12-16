import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
const callerToken = 'placeholder-token';
const otherToken = 'placeholder-token-other';

const apiRoot = path.resolve(__dirname, '..', '..');

/**
 * Two text field names. The first stores a value at the largest index an
 * array can hold. The second asks the same array to grow by one more entry.
 */
function crashingMultipartBody(): Buffer {
  const boundary = '----code-executor-boundary';
  const parts = ['fields[4294967294]', 'fields[]'].map((name) =>
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${name}"\r\n` +
        `\r\n` +
        `x\r\n`
    )
  );
  return Buffer.concat([...parts, Buffer.from(`--${boundary}--\r\n`)]);
}

function fileMultipartBody(): Buffer {
  const boundary = '----code-executor-boundary';
  return Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="note.txt"\r\n` +
      `Content-Type: text/plain\r\n` +
      `\r\n` +
      `hello\r\n` +
      `--${boundary}--\r\n`
  );
}

function contentType(): string {
  return 'multipart/form-data; boundary=----code-executor-boundary';
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface HttpResult {
  status: number | null;
  body: string;
  error?: string;
}

function request(
  port: number,
  method: string,
  requestPath: string,
  headers: Record<string, string>,
  body?: Buffer
): Promise<HttpResult> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: requestPath,
        method,
        headers: body ? { ...headers, 'Content-Length': body.length } : headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? null,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );
    req.setTimeout(5000, () => {
      req.destroy();
      resolve({ status: null, body: '', error: 'timeout' });
    });
    req.on('error', (err) => resolve({ status: null, body: '', error: err.message }));
    if (body) req.end(body);
    else req.end();
  });
}

function listFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listFiles(full));
    else found.push(full);
  }
  return found.sort();
}

describe('multipart field names on file upload', () => {
  let child: ChildProcessWithoutNullStreams;
  let port: number;
  let storageDir: string;
  let logs: string;

  beforeAll(async () => {
    port = await freePort();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-executor-upload-'));
    const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-executor-sandbox-'));
    logs = '';
    child = spawn(process.execPath, ['--loader', 'ts-node/esm', path.join(apiRoot, 'src', 'index.ts')], {
      cwd: apiRoot,
      env: {
        ...process.env,
        PORT: String(port),
        API_KEYS: `${callerToken}:caller:5:10,${otherToken}:other:5:10`,
        STORAGE_DIR: storageDir,
        SANDBOX_WORKDIR: sandboxDir,
        SIGNING_KEY: 'placeholder-signing-key',
        PUBLIC_BASE_URL: `http://127.0.0.1:${port}`
      }
    });
    const append = (chunk: Buffer) => {
      logs += chunk.toString();
      if (logs.length > 20000) logs = logs.slice(-20000);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);

    const readyAt = Date.now();
    let ready = false;
    while (Date.now() - readyAt < 15000) {
      if (child.exitCode !== null) {
        throw new Error(`API exited during startup\n${logs}`);
      }
      const health = await request(port, 'GET', '/v1/health', {});
      if (health.status === 200) {
        ready = true;
        break;
      }
      await delay(100);
    }
    if (!ready) {
      throw new Error(`API did not become ready\n${logs}`);
    }
  }, 20000);

  afterAll(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const started = Date.now();
      while (child.exitCode === null && child.signalCode === null && Date.now() - started < 2000) {
        await delay(50);
      }
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    child?.stdout.destroy();
    child?.stderr.destroy();
  });

  it('keeps the process up and still accepts another caller after crafted field names', async () => {
    const uploadsDir = path.join(storageDir, 'uploads');
    const before = listFiles(uploadsDir);
    const attack = await request(
      port,
      'POST',
      '/v1/files',
      {
        Authorization: `Bearer ${callerToken}`,
        'Content-Type': contentType()
      },
      crashingMultipartBody()
    );

    const settledAt = Date.now();
    let up = false;
    while (Date.now() - settledAt < 5000) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      const health = await request(port, 'GET', '/v1/health', {});
      if (health.status === 200) {
        up = true;
        break;
      }
      await delay(50);
    }

    expect({
      up,
      exitCode: child.exitCode,
      signal: child.signalCode,
      attackStatus: attack.status,
      attackError: attack.error ?? null
    }).toEqual({
      up: true,
      exitCode: null,
      signal: null,
      attackStatus: expect.any(Number),
      attackError: null
    });

    expect(listFiles(uploadsDir)).toEqual(before);

    const followUp = await request(
      port,
      'POST',
      '/v1/files',
      {
        Authorization: `Bearer ${otherToken}`,
        'Content-Type': contentType()
      },
      fileMultipartBody()
    );
    expect(followUp.status).toBe(200);
    const uploaded = JSON.parse(followUp.body) as { id?: string };
    expect(typeof uploaded.id).toBe('string');
    expect(uploaded.id?.length).toBeGreaterThan(0);

    const health = await request(port, 'GET', '/v1/health', {});
    expect(health.status).toBe(200);
  }, 20000);
});
