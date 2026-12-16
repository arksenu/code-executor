import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import bodyParser from 'body-parser';
import { ArtifactStorage } from '../../src/core/storage.js';
import { Authenticator } from '../../src/core/auth.js';
import { registerFileRoutes } from '../../src/routes/files.js';

/**
 * Files larger than this are already refused when a run stages an upload
 * (orchestrator stageInputFiles). Keeping a bigger body is not a supported
 * operation; it only exists to exhaust memory or the temp filesystem.
 */
const STAGED_FILE_CAP = 10 * 1024 * 1024;
const OVERSIZED_BYTES = STAGED_FILE_CAP + 1024 * 1024;
const SMALL_BYTES = 1024;

const TOKEN = 'test-token';

interface FsAccounting {
  peakRead: number;
  peakWrite: number;
  peakBuffer: number;
  reset: () => void;
  restore: () => void;
}

function byteLength(data: unknown): number {
  if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
    return data.byteLength;
  }
  if (typeof data === 'string') {
    return Buffer.byteLength(data);
  }
  return 0;
}

/**
 * Counts bytes that pass through the filesystem helpers the upload path uses.
 * A fix may stream, copy, or read asynchronously; any of those that still
 * materialise the whole body are counted. Call-time lookup is patched so the
 * route and multer observe the wrappers.
 */
function installFsAccounting(): FsAccounting {
  const state = { peakRead: 0, peakWrite: 0, peakBuffer: 0 };
  const noteRead = (data: unknown) => {
    state.peakRead = Math.max(state.peakRead, byteLength(data));
  };
  const noteWrite = (data: unknown) => {
    state.peakWrite = Math.max(state.peakWrite, byteLength(data));
  };
  const noteBuffer = (size: number) => {
    if (size > state.peakBuffer) {
      state.peakBuffer = size;
    }
  };

  const origReadFileSync = fs.readFileSync;
  const origReadFile = fs.readFile;
  const origWriteFileSync = fs.writeFileSync;
  const origWriteFile = fs.writeFile;
  const origCreateWriteStream = fs.createWriteStream;
  const origCopyFileSync = fs.copyFileSync;
  const origCopyFile = fs.copyFile;
  const origReadPromise = fs.promises.readFile;
  const origWritePromise = fs.promises.writeFile;
  const origCopyPromise = fs.promises.copyFile;
  const origConcat = Buffer.concat;
  const origAlloc = Buffer.alloc;
  const origAllocUnsafe = Buffer.allocUnsafe;
  const origAllocUnsafeSlow = Buffer.allocUnsafeSlow;

  fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    const data = origReadFileSync(...args);
    noteRead(data);
    return data;
  }) as typeof fs.readFileSync;

  fs.readFile = ((pathArg: fs.PathOrFileDescriptor, options: unknown, cb?: unknown) => {
    const callback = (typeof options === 'function' ? options : cb) as (
      err: NodeJS.ErrnoException | null,
      data: unknown
    ) => void;
    const wrapped = (err: NodeJS.ErrnoException | null, data: unknown) => {
      if (!err) {
        noteRead(data);
      }
      callback(err, data);
    };
    if (typeof options === 'function') {
      return origReadFile(pathArg, wrapped);
    }
    return origReadFile(pathArg, options as never, wrapped);
  }) as typeof fs.readFile;

  fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
    noteWrite(args[1]);
    return origWriteFileSync(...args);
  }) as typeof fs.writeFileSync;

  fs.writeFile = ((pathArg: fs.PathOrFileDescriptor, data: unknown, options: unknown, cb?: unknown) => {
    noteWrite(data);
    const callback = (typeof options === 'function' ? options : cb) as (err: NodeJS.ErrnoException | null) => void;
    if (typeof options === 'function') {
      return origWriteFile(pathArg, data as never, callback);
    }
    return origWriteFile(pathArg, data as never, options as never, callback);
  }) as typeof fs.writeFile;

  fs.createWriteStream = ((pathArg: fs.PathLike, options?: BufferEncoding) => {
    const stream = origCreateWriteStream(pathArg, options);
    let written = 0;
    const origWrite = stream.write.bind(stream);
    stream.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
      written += byteLength(chunk);
      state.peakWrite = Math.max(state.peakWrite, written);
      return origWrite(chunk as never, encoding as never, cb as never);
    }) as typeof stream.write;
    stream.on('finish', () => {
      state.peakWrite = Math.max(state.peakWrite, stream.bytesWritten);
    });
    return stream;
  }) as typeof fs.createWriteStream;

  fs.copyFileSync = ((src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
    const size = fs.statSync(src).size;
    state.peakRead = Math.max(state.peakRead, size);
    state.peakWrite = Math.max(state.peakWrite, size);
    return origCopyFileSync(src, dest, mode);
  }) as typeof fs.copyFileSync;

  fs.copyFile = ((src: fs.PathLike, dest: fs.PathLike, mode: unknown, cb?: unknown) => {
    const size = fs.statSync(src).size;
    state.peakRead = Math.max(state.peakRead, size);
    state.peakWrite = Math.max(state.peakWrite, size);
    const callback = (typeof mode === 'function' ? mode : cb) as (err: NodeJS.ErrnoException | null) => void;
    if (typeof mode === 'function') {
      return origCopyFile(src, dest, callback);
    }
    return origCopyFile(src, dest, mode as number, callback);
  }) as typeof fs.copyFile;

  fs.promises.readFile = (async (...args: Parameters<typeof fs.promises.readFile>) => {
    const data = await origReadPromise(...args);
    noteRead(data);
    return data;
  }) as typeof fs.promises.readFile;

  fs.promises.writeFile = (async (...args: Parameters<typeof fs.promises.writeFile>) => {
    noteWrite(args[1]);
    return origWritePromise(...args);
  }) as typeof fs.promises.writeFile;

  fs.promises.copyFile = (async (...args: Parameters<typeof fs.promises.copyFile>) => {
    const size = fs.statSync(args[0]).size;
    state.peakRead = Math.max(state.peakRead, size);
    state.peakWrite = Math.max(state.peakWrite, size);
    return origCopyPromise(...args);
  }) as typeof fs.promises.copyFile;

  // Catches an in-memory copy of the whole body (Buffer.concat / a single allocation)
  // that never goes through the filesystem helpers above.
  Buffer.concat = ((list: readonly Uint8Array[], totalLength?: number) => {
    const result = totalLength === undefined ? origConcat(list) : origConcat(list, totalLength);
    noteBuffer(result.length);
    return result;
  }) as typeof Buffer.concat;
  Buffer.alloc = ((size: number, fill?: unknown, encoding?: unknown) => {
    noteBuffer(size);
    return origAlloc(size, fill as never, encoding as never);
  }) as typeof Buffer.alloc;
  Buffer.allocUnsafe = ((size: number) => {
    noteBuffer(size);
    return origAllocUnsafe(size);
  }) as typeof Buffer.allocUnsafe;
  Buffer.allocUnsafeSlow = ((size: number) => {
    noteBuffer(size);
    return origAllocUnsafeSlow(size);
  }) as typeof Buffer.allocUnsafeSlow;

  return {
    get peakRead() {
      return state.peakRead;
    },
    get peakWrite() {
      return state.peakWrite;
    },
    get peakBuffer() {
      return state.peakBuffer;
    },
    reset() {
      state.peakRead = 0;
      state.peakWrite = 0;
      state.peakBuffer = 0;
    },
    restore() {
      fs.readFileSync = origReadFileSync;
      fs.readFile = origReadFile;
      fs.writeFileSync = origWriteFileSync;
      fs.writeFile = origWriteFile;
      fs.createWriteStream = origCreateWriteStream;
      fs.copyFileSync = origCopyFileSync;
      fs.copyFile = origCopyFile;
      fs.promises.readFile = origReadPromise;
      fs.promises.writeFile = origWritePromise;
      fs.promises.copyFile = origCopyPromise;
      Buffer.concat = origConcat;
      Buffer.alloc = origAlloc;
      Buffer.allocUnsafe = origAllocUnsafe;
      Buffer.allocUnsafeSlow = origAllocUnsafeSlow;
    }
  };
}

function largestFile(dir: string): number {
  if (!fs.existsSync(dir)) {
    return 0;
  }
  let largest = 0;
  const visit = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        largest = Math.max(largest, fs.statSync(full).size);
      }
    }
  };
  visit(dir);
  return largest;
}

function postFile(port: number, bytes: number): Promise<{ status: number }> {
  const boundary = '----uploadbound';
  const preamble = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="payload.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`);
  const chunk = Buffer.alloc(64 * 1024, 0x61);

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/v1/files',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`
        }
      },
      (res) => {
        const status = res.statusCode ?? 0;
        res.resume();
        res.on('end', () => resolve({ status }));
      }
    );
    req.on('error', reject);
    req.write(preamble);
    let remaining = bytes;
    const pump = () => {
      while (remaining > 0) {
        const n = Math.min(chunk.length, remaining);
        const piece = n === chunk.length ? chunk : chunk.subarray(0, n);
        remaining -= n;
        if (!req.write(piece)) {
          req.once('drain', pump);
          return;
        }
      }
      req.end(epilogue);
    };
    pump();
  });
}

describe('upload body bounds', () => {
  let server: http.Server;
  let port: number;
  let storageDir: string;
  let accounting: FsAccounting;

  beforeAll(async () => {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-bounds-'));
    const storage = new ArtifactStorage({
      baseDir: storageDir,
      baseUrl: 'http://127.0.0.1',
      signingKey: 'test-signing-key',
      urlTtlSeconds: 600
    });
    const app = express();
    // Same order as the process entrypoint: the JSON parser limit does not
    // apply to multipart, then any accepted token reaches the upload route.
    app.use(bodyParser.json({ limit: '1mb' }));
    app.use(new Authenticator({ tokens: { [TOKEN]: { label: 'test', rateLimitRps: 5, burst: 5 } } }).middleware());
    registerFileRoutes(app, { storage });
    app.use((err: { isBoom?: boolean; output?: { statusCode: number }; status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (err?.isBoom && err.output) {
        res.status(err.output.statusCode).end();
        return;
      }
      res.status(err?.status && err.status >= 400 ? err.status : 500).end();
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('test server did not bind a port');
    }
    port = address.port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    accounting = installFsAccounting();
  });

  afterEach(() => {
    accounting.restore();
  });

  it('accepts a small chunked upload through the real file route', async () => {
    const res = await postFile(port, SMALL_BYTES);
    expect(res.status).toBe(200);
    expect(accounting.peakRead).toBeGreaterThanOrEqual(SMALL_BYTES);
    expect(accounting.peakWrite).toBeGreaterThanOrEqual(SMALL_BYTES);
    expect(largestFile(storageDir)).toBeGreaterThanOrEqual(SMALL_BYTES);
  });

  it('rejects an oversized chunked upload before the body is fully buffered or stored', async () => {
    const res = await postFile(port, OVERSIZED_BYTES);
    const largestStored = largestFile(storageDir);
    // Refused before any single buffer or file holds the whole body. A limit at
    // or below the existing stage cap stays under this payload; deleting a
    // full temp file after the fact still counts as a write.
    const failures: string[] = [];
    if (res.status < 400) {
      failures.push(`status ${res.status} accepted the upload`);
    }
    if (accounting.peakRead >= OVERSIZED_BYTES) {
      failures.push(`read ${accounting.peakRead} bytes into one value`);
    }
    if (accounting.peakWrite >= OVERSIZED_BYTES) {
      failures.push(`wrote ${accounting.peakWrite} bytes`);
    }
    if (accounting.peakBuffer >= OVERSIZED_BYTES) {
      failures.push(`allocated a ${accounting.peakBuffer} byte buffer`);
    }
    if (largestStored >= OVERSIZED_BYTES) {
      failures.push(`retained a ${largestStored} byte file`);
    }
    expect(failures).toEqual([]);
  });
});
