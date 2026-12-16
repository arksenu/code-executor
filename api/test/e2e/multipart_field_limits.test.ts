import express from 'express';
import bodyParser from 'body-parser';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { Authenticator } from '../../src/core/auth.js';
import { ArtifactStorage } from '../../src/core/storage.js';
import { registerFileRoutes } from '../../src/routes/files.js';

/**
 * Security property for POST /v1/files:
 * one multipart request must be refused before the API process retains the
 * request's text fields. Each field is smaller than the parser's built-in
 * per-field cap, so a single-field cap does not make this pass. The client
 * reuses one payload buffer; extra heap during the request is retained field
 * data. A fix may use any limit that rejects this request early.
 */

const ACCEPTED_TOKEN = 'placeholder-token';
const FIELD_BYTES = 48 * 1024;
const FIELD_COUNT = 80;
const ATTACK_BYTES = FIELD_BYTES * FIELD_COUNT;

function buildApp() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-upload-limit-'));
  const storage = new ArtifactStorage({
    baseDir: path.join(tmp, 'storage'),
    baseUrl: 'http://127.0.0.1',
    signingKey: 'placeholder-signing-key',
    urlTtlSeconds: 600
  });
  const app = express();
  app.use(bodyParser.json({ limit: '1mb' }));
  app.use(
    '/v1',
    new Authenticator({
      tokens: { [ACCEPTED_TOKEN]: { label: 'test', rateLimitRps: 5, burst: 10 } }
    }).middleware()
  );
  registerFileRoutes(app, { storage });
  app.use((err: { isBoom?: boolean; output?: { statusCode: number }; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err?.isBoom && err.output) {
      res.status(err.output.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'internal_error' });
  });
  return { app, tmp };
}

async function listen(app: express.Express) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return { server, port: address.port };
}

function postMultipart(
  port: number,
  parts: Buffer
): Promise<{ status: number; raw: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/v1/files',
        method: 'POST',
        headers: {
          authorization: `Bearer ${ACCEPTED_TOKEN}`,
          'content-type': 'multipart/form-data; boundary=fieldBoundary',
          'content-length': parts.length
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, raw: Buffer.concat(chunks) }));
      }
    );
    req.on('error', reject);
    req.end(parts);
  });
}

describe('multipart upload field limits', () => {
  let server: http.Server;
  let port: number;
  let tmp: string;

  beforeAll(async () => {
    const built = buildApp();
    tmp = built.tmp;
    const listening = await listen(built.app);
    server = listening.server;
    port = listening.port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('accepts one small file upload', async () => {
    const boundary = 'fieldBoundary';
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="note.txt"\r\nContent-Type: text/plain\r\n\r\n`
      ),
      Buffer.from('hello'),
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ]);
    const res = await postMultipart(port, body);
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.raw.toString('utf8')) as { id?: string; size?: number };
    expect(typeof parsed.id).toBe('string');
    expect(parsed.size).toBe(5);
  });

  it('refuses a text-field flood before the API retains it', async () => {
    const boundary = 'fieldBoundary';
    const payload = Buffer.alloc(FIELD_BYTES, 0x61);
    const baseline = process.memoryUsage().heapUsed;
    let peak = baseline;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().heapUsed);
    }, 5);

    const result = await new Promise<{ status: number; fieldsSent: number }>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/v1/files',
          method: 'POST',
          headers: {
            authorization: `Bearer ${ACCEPTED_TOKEN}`,
            'content-type': `multipart/form-data; boundary=${boundary}`
          }
        },
        (res) => {
          const fieldsSent = sent;
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode ?? 0, fieldsSent }));
        }
      );
      req.on('error', reject);

      let sent = 0;
      let stop = false;
      const writeNext = () => {
        if (stop || req.destroyed || sent >= FIELD_COUNT) {
          if (!stop && !req.destroyed) {
            req.end(`--${boundary}--\r\n`);
          }
          return;
        }
        const header = `--${boundary}\r\nContent-Disposition: form-data; name="f${sent}"\r\n\r\n`;
        req.write(Buffer.concat([Buffer.from(header), payload, Buffer.from('\r\n')]));
        sent += 1;
        setTimeout(writeNext, 5);
      };
      req.on('response', () => {
        stop = true;
      });
      writeNext();
    }).finally(() => {
      clearInterval(sampler);
      peak = Math.max(peak, process.memoryUsage().heapUsed);
    });

    const retained = peak - baseline;
    expect(result.status).toBeGreaterThanOrEqual(400);
    // The parser must stop the request before every field has been read.
    expect(result.fieldsSent).toBeLessThan(FIELD_COUNT);
    // Retained field text must stay well below the attack payload.
    expect(retained).toBeLessThan(ATTACK_BYTES / 2);
  }, 20000);
});
