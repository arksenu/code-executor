import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import bodyParser from 'body-parser';
import request from 'supertest';
import type { AddressInfo } from 'node:net';
import { registerFileRoutes } from '../../src/routes/files.js';
import { Authenticator } from '../../src/core/auth.js';
import { ArtifactStorage } from '../../src/core/storage.js';

const token = 'test-api-token';
const O_ACCMODE = 3;
const O_WRONLY = 1;
const O_RDWR = 2;

interface OpenFile {
  fd: number;
  target: string;
}

function openRegularFiles(): OpenFile[] {
  const found: OpenFile[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc/self/fd');
  } catch {
    return found;
  }
  for (const entry of entries) {
    const fd = Number(entry);
    if (!Number.isInteger(fd) || fd < 3) continue;
    let target: string;
    try {
      target = fs.readlinkSync(path.join('/proc/self/fd', entry));
    } catch {
      continue;
    }
    if (!target.startsWith('/')) continue;
    let flags: number;
    try {
      const info = fs.readFileSync(path.join('/proc/self/fdinfo', entry), 'utf8');
      const line = info.split('\n').find((row) => row.startsWith('flags:'));
      if (!line) continue;
      flags = Number.parseInt(line.slice('flags:'.length).trim(), 8);
      if (!fs.statSync(target).isFile()) continue;
    } catch {
      continue;
    }
    const access = flags & O_ACCMODE;
    if (access !== O_WRONLY && access !== O_RDWR) continue;
    found.push({ fd, target });
  }
  return found;
}

function closeHeldFiles(targets: Set<string>) {
  for (const open of openRegularFiles()) {
    if (!targets.has(open.target)) continue;
    try {
      fs.closeSync(open.fd);
    } catch {
      // The descriptor may already have been released.
    }
    try {
      fs.rmSync(open.target, { force: true });
    } catch {
      // The partial file may already have been removed.
    }
  }
}

/**
 * Sends a multipart upload to the real file route and aborts the socket
 * only after disk storage has a writable descriptor open for the part.
 * Returns that file path.
 */
function abortUploadAfterStreamOpens(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const boundary = '----CodeExecAbort';
    const preamble =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="payload.bin"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`;
    const before = new Set(openRegularFiles().map((open) => open.target));
    let settled = false;

    const finish = (err: Error | null, held?: string) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(held as string);
    };

    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/files',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(preamble.length + 8 * 1024 * 1024)
        }
      },
      (res) => {
        res.resume();
      }
    );

    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNRESET' || err.code === 'EPIPE') return;
      finish(err);
    });

    const started = Date.now();
    const timer = setInterval(() => {
      const created = openRegularFiles().filter((open) => !before.has(open.target));
      if (created.length > 0) {
        clearInterval(timer);
        const held = created[0].target;
        req.destroy();
        finish(null, held);
        return;
      }
      if (Date.now() - started > 3000) {
        clearInterval(timer);
        req.destroy();
        finish(new Error('aborted upload never opened a writable file'));
      }
    }, 10);

    req.write(preamble);
    req.write(Buffer.alloc(128 * 1024, 0x61));
  });
}

async function resourcesReleased(targets: string[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = new Set(openRegularFiles().map((entry) => entry.target));
    const held = targets.some((target) => open.has(target) || fs.existsSync(target));
    if (!held) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

describe('aborted file uploads', () => {
  let server: http.Server;
  let app: express.Express;
  let port: number;
  const heldPaths = new Set<string>();
  const uncaught: Error[] = [];
  const onUncaught = (err: Error) => {
    uncaught.push(err);
  };

  beforeAll((done) => {
    process.on('uncaughtException', onUncaught);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'abort-upload-'));
    const storage = new ArtifactStorage({
      baseDir: path.join(tmp, 'storage'),
      baseUrl: 'http://127.0.0.1',
      signingKey: 'test-signing-key',
      urlTtlSeconds: 60
    });
    app = express();
    app.use(bodyParser.json({ limit: '1mb' }));
    app.use(
      new Authenticator({
        tokens: { [token]: { label: 'test', rateLimitRps: 5, burst: 5 } }
      }).middleware()
    );
    registerFileRoutes(app, { storage });
    app.use(
      (
        err: { output?: { statusCode?: number }; message?: string },
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction
      ) => {
        res.status(err.output?.statusCode ?? 500).json({ error: err.message ?? 'error' });
      }
    );
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port;
      done();
    });
  });

  afterAll((done) => {
    process.off('uncaughtException', onUncaught);
    closeHeldFiles(heldPaths);
    server.closeAllConnections();
    server.close(() => done());
  });

  it('accepts a completed upload', async () => {
    const res = await request(app)
      .post('/v1/files')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', Buffer.from('hello'), 'input.txt');
    expect(res.status).toBe(200);
    expect(typeof res.body.id).toBe('string');
  });

  it('drops the write descriptor and partial file when the client aborts', async () => {
    const held: string[] = [];
    for (let i = 0; i < 4; i++) {
      const created = await abortUploadAfterStreamOpens(port);
      held.push(created);
      heldPaths.add(created);
    }

    const released = await resourcesReleased(held, 1000);
    const stillOpen = openRegularFiles()
      .map((entry) => entry.target)
      .filter((target) => held.includes(target));
    const stillPresent = held.filter((target) => fs.existsSync(target));

    expect(stillOpen).toEqual([]);
    expect(stillPresent).toEqual([]);
    expect(released).toBe(true);
    expect(uncaught).toEqual([]);
  });
});
