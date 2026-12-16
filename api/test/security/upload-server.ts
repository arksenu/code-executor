import http from 'node:http';
import express from 'express';
import bodyParser from 'body-parser';
import Boom from '@hapi/boom';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { registerHealthRoutes } from '../../src/routes/health.js';
import { registerFileRoutes } from '../../src/routes/files.js';
import { ArtifactStorage } from '../../src/core/storage.js';
import { Authenticator } from '../../src/core/auth.js';

const token = process.env.TEST_TOKEN ?? 'placeholder-token';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-security-'));
const storage = new ArtifactStorage({
  baseDir: path.join(tmp, 'storage'),
  baseUrl: 'http://127.0.0.1',
  signingKey: 'placeholder-signing-key',
  urlTtlSeconds: 600
});
const authenticator = new Authenticator({
  tokens: { [token]: { label: 'test', rateLimitRps: 5, burst: 5 } }
});

const app = express();
app.use(bodyParser.json({ limit: '1mb' }));
registerHealthRoutes(app);
app.use('/v1', authenticator.middleware());
registerFileRoutes(app, { storage });
app.use((err: Boom.Boom | Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (!Boom.isBoom(err)) {
    res.status(500).json({ error: 'internal_error' });
    return;
  }
  res.status(err.output.statusCode).json({ error: err.message });
});

const server = http.createServer(app);
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  process.stdout.write(`PORT ${port}\n`);
});
