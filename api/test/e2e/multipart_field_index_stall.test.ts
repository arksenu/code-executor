import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import express from 'express';
import bodyParser from 'body-parser';
import Boom from '@hapi/boom';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { registerHealthRoutes } from '../../src/routes/health.js';
import { registerFileRoutes } from '../../src/routes/files.js';
import { ArtifactStorage } from '../../src/core/storage.js';
import { Authenticator } from '../../src/core/auth.js';

const acceptedToken = 'placeholder-token';

const healthProbeSource = `
const { parentPort } = require('worker_threads');
const http = require('http');

function getHealth(port) {
  return new Promise((resolve) => {
    const started = Date.now();
    const req = http.get(
      { hostname: '127.0.0.1', port, path: '/v1/health', timeout: 20000 },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ latencyMs: Date.now() - started, status: res.statusCode || 0 }));
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ latencyMs: Date.now() - started, status: 0 });
    });
    req.on('error', () => resolve({ latencyMs: Date.now() - started, status: 0 }));
  });
}

parentPort.on('message', (msg) => {
  setTimeout(() => {
    getHealth(msg.port).then((result) => parentPort.postMessage(result));
  }, msg.delayMs);
});
`;

interface MultipartPart {
  name: string;
  value?: string;
  filename?: string;
  contentType?: string;
  content?: Buffer;
}

function encodeMultipart(parts: MultipartPart[]): { boundary: string; raw: Buffer } {
  const boundary = '----codeexecutorfieldindex';
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const disposition = part.filename
      ? `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\nContent-Type: ${part.contentType ?? 'application/octet-stream'}\r\n\r\n`
      : `Content-Disposition: form-data; name="${part.name}"\r\n\r\n`;
    chunks.push(Buffer.from(`--${boundary}\r\n${disposition}`));
    chunks.push(part.content ?? Buffer.from(part.value ?? ''));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { boundary, raw: Buffer.concat(chunks) };
}

function sparseWalkMs(index: number): number {
  const sparse: string[] = [];
  sparse[index] = 'x';
  const started = performance.now();
  sparse.forEach(() => undefined);
  return performance.now() - started;
}

function indexThatBlocksTheLoop(): { index: number; walkMs: number } {
  let index = 8_000_000;
  let walkMs = sparseWalkMs(index);
  while (walkMs < 300 && index < 256_000_000) {
    index *= 2;
    walkMs = sparseWalkMs(index);
  }
  if (walkMs < 300) {
    throw new Error('this host did not produce a measurable sparse-array walk');
  }
  return { index, walkMs };
}

function buildApp(storage: ArtifactStorage): express.Express {
  const app = express();
  app.use(bodyParser.json({ limit: '1mb' }));
  registerHealthRoutes(app);
  app.use(
    '/v1',
    new Authenticator({
      tokens: { [acceptedToken]: { label: 'test', rateLimitRps: 5, burst: 10 } }
    }).middleware()
  );
  registerFileRoutes(app, { storage });
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (Boom.isBoom(err)) {
      res.status(err.output.statusCode).end();
      return;
    }
    const status =
      typeof err === 'object' && err !== null && 'status' in err && typeof err.status === 'number' ? err.status : 500;
    res.status(status).end();
  });
  return app;
}

function listen(app: express.Express): Promise<http.Server> {
  const server = app.listen(0, '127.0.0.1');
  return new Promise((resolve) => {
    server.on('listening', () => resolve(server));
  });
}

function postFiles(
  port: number,
  token: string,
  body: { boundary: string; raw: Buffer }
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/files',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': `multipart/form-data; boundary=${body.boundary}`,
          'content-length': body.raw.length
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown = null;
          if (text) {
            try {
              json = JSON.parse(text) as unknown;
            } catch {
              json = null;
            }
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      }
    );
    req.on('error', reject);
    req.end(body.raw);
  });
}

function probeHealth(port: number, delayMs: number): Promise<{ latencyMs: number; status: number }> {
  const worker = new Worker(healthProbeSource, { eval: true });
  return new Promise((resolve, reject) => {
    worker.once('message', (result: { latencyMs: number; status: number }) => {
      void worker.terminate();
      resolve(result);
    });
    worker.once('error', (err) => {
      void worker.terminate();
      reject(err);
    });
    worker.postMessage({ port, delayMs });
  });
}

describe('multipart field indexes on POST /v1/files', () => {
  let storageDir: string;
  let server: http.Server;
  let port: number;

  beforeEach(async () => {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'field-index-'));
    const storage = new ArtifactStorage({
      baseDir: storageDir,
      baseUrl: 'http://127.0.0.1',
      signingKey: 'placeholder-signing-key',
      urlTtlSeconds: 600
    });
    server = await listen(buildApp(storage));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('test server did not bind a port');
    }
    port = address.port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it('accepts an ordinary file upload', async () => {
    const body = encodeMultipart([
      { name: 'file', filename: 'input.txt', contentType: 'text/plain', content: Buffer.from('hello') }
    ]);
    const uploaded = await postFiles(port, acceptedToken, body);

    expect(uploaded.status).toBe(200);
    expect(uploaded.json).toEqual(expect.objectContaining({ id: expect.any(String) }));
  });

  it('does not stall the event loop when a text field uses a large numeric index', async () => {
    const { index, walkMs } = indexThatBlocksTheLoop();
    const body = encodeMultipart([
      { name: `payload[${index}]`, value: 'x' },
      { name: 'payload[note]', value: 'y' },
      { name: 'file', filename: 'input.txt', contentType: 'text/plain', content: Buffer.from('hello') }
    ]);
    const limitMs = walkMs / 4;
    const histogram: IntervalHistogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();
    const healthProbe = probeHealth(port, 30);
    await postFiles(port, acceptedToken, body);
    const health = await healthProbe;
    histogram.disable();
    const maxDelayMs = histogram.max / 1e6;

    expect(health.status).toBe(200);
    expect(health.latencyMs).toBeLessThan(limitMs);
    expect(maxDelayMs).toBeLessThan(limitMs);
  }, 30_000);
});
