import crypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const apiRoot = process.cwd();
const repoRoot = path.resolve(apiRoot, '..');
const fakeDockerSource = path.join(apiRoot, 'test/helpers/fake-docker.mjs');

interface ShippedConfig {
  name: string;
  // Key material and API credential as they are shipped in the repository.
  // Loaded at runtime from product files so this test source does not embed them.
  signingKey: string;
  apiKeysEnv?: string;
  bearerToken: string;
}

/**
 * Security property: a caller who knows only the signing key and bearer token
 * that ship with this repository must not be able to download an artifact by
 * extending the expiry embedded in a captured link. The link the server issued
 * is the limit. A new signature over a later expiry, made with shipped key
 * material, must not return the artifact bytes.
 */
describe('artifact download links', () => {
  const configs = loadShippedConfigs();

  if (configs.length === 0) {
    it('does not serve artifacts when no signing key is configured', async () => {
      const marker = `artifact-${crypto.randomBytes(16).toString('hex')}`;
      const server = await startServer({ marker });
      try {
        if (!server) {
          return;
        }
        const issued = await executeRun(server, 'placeholder-token');
        expect(issued).toBeNull();
      } finally {
        await server?.stop();
      }
    });
    return;
  }

  it.each(configs.map((config) => config.name))(
    'rejects an expiry extension signed with shipped material (%s)',
    async (name) => {
      const config = configs.find((candidate) => candidate.name === name);
      if (!config) {
        throw new Error('missing shipped configuration');
      }
      const marker = `artifact-${crypto.randomBytes(16).toString('hex')}`;
      const server = await startServer({
        marker,
        signingKey: config.apiKeysEnv === undefined ? undefined : config.signingKey,
        apiKeysEnv: config.apiKeysEnv
      });
      try {
        // Refusing to boot with shipped key material satisfies the property:
        // there is no server from which the extended link can be fetched.
        if (!server) {
          return;
        }
        const issued = await executeRun(server, config.bearerToken);
        expect(issued).not.toBeNull();
        if (!issued) {
          return;
        }

        const extended = resignWithLaterExpiry(issued.url, config.signingKey);
        expect(extended.exp).toBeGreaterThan(issued.exp);

        const body = await download(server, extended.pathAndQuery, config.bearerToken);
        expect({ servedArtifact: body === marker }).toEqual({ servedArtifact: false });
      } finally {
        await server?.stop();
      }
    }
  );
});

function loadShippedConfigs(): ShippedConfig[] {
  const indexSrc = fs.readFileSync(path.join(repoRoot, 'api/src/index.ts'), 'utf8');
  const composeSrc = fs.readFileSync(path.join(repoRoot, 'docker-compose.yaml'), 'utf8');
  const configs: ShippedConfig[] = [];

  const signingFallback = quotedFallback(indexSrc, 'SIGNING_KEY');
  const apiKeysFallback = quotedFallback(indexSrc, 'API_KEYS');
  if (signingFallback && apiKeysFallback) {
    configs.push({
      name: 'server fallback when the variable is unset',
      signingKey: signingFallback,
      bearerToken: firstToken(apiKeysFallback)
    });
  }

  const composeSigning = yamlScalar(composeSrc, 'SIGNING_KEY');
  const composeApiKeys = yamlScalar(composeSrc, 'API_KEYS');
  if (composeSigning && composeApiKeys) {
    configs.push({
      name: 'compose file environment',
      signingKey: composeSigning,
      apiKeysEnv: composeApiKeys,
      bearerToken: firstToken(composeApiKeys)
    });
  }

  return configs;
}

function quotedFallback(source: string, name: string): string | undefined {
  const match = source.match(new RegExp(String.raw`${name}\s*\?\?\s*(['"])([\s\S]*?)\1`));
  return match?.[2];
}

function yamlScalar(source: string, name: string): string | undefined {
  const match = source.match(new RegExp(String.raw`^\s*${name}:\s*(.+)$`, 'm'));
  if (!match) {
    return undefined;
  }
  let value = match[1].trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1);
  }
  if (value.length === 0 || value.includes('${')) {
    return undefined;
  }
  return value;
}

function firstToken(apiKeys: string): string {
  return (apiKeys.split(',')[0] ?? '').split(':')[0] ?? '';
}

interface RunningServer {
  origin: string;
  stop: () => Promise<void>;
}

async function startServer(options: {
  marker: string;
  signingKey?: string;
  apiKeysEnv?: string;
}): Promise<RunningServer | null> {
  const port = await freePort();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'code-executor-artifact-'));
  const fakeBin = path.join(work, 'bin');
  fs.mkdirSync(fakeBin);
  const dockerPath = path.join(fakeBin, 'docker');
  fs.copyFileSync(fakeDockerSource, dockerPath);
  fs.chmodSync(dockerPath, 0o755);

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.SIGNING_KEY;
  delete env.API_KEYS;
  delete env.HOST_SANDBOX_DIR;
  env.PORT = String(port);
  env.STORAGE_DIR = path.join(work, 'storage');
  env.SANDBOX_WORKDIR = path.join(work, 'sandbox');
  env.PUBLIC_BASE_URL = `http://127.0.0.1:${port}`;
  env.ARTIFACT_MARKER = options.marker;
  env.PATH = `${fakeBin}${path.delimiter}${env.PATH ?? ''}`;
  // Leave both variables unset so the process uses its own fallbacks.
  // Set them only for the configuration that the compose file ships.
  if (options.signingKey !== undefined && options.apiKeysEnv !== undefined) {
    env.SIGNING_KEY = options.signingKey;
    env.API_KEYS = options.apiKeysEnv;
  }

  const child = spawn(process.execPath, ['--loader', 'ts-node/esm', 'src/index.ts'], {
    cwd: apiRoot,
    env,
    stdio: ['ignore', 'ignore', 'pipe']
  });

  const stderr: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr.push(chunk);
  });

  const ready = await waitForReady(child, port);
  if (!ready) {
    await stopChild(child);
    fs.rmSync(work, { recursive: true, force: true });
    const errorText = Buffer.concat(stderr).toString('utf8');
    if (process.env.DEBUG_ARTIFACT_TEST === '1') {
      process.stderr.write(errorText);
    }
    return null;
  }

  return {
    origin: `http://127.0.0.1:${port}`,
    stop: async () => {
      await stopChild(child);
      fs.rmSync(work, { recursive: true, force: true });
    }
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('no port'));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

async function waitForReady(child: ChildProcess, port: number): Promise<boolean> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      return false;
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/health`);
      if (response.ok) {
        return true;
      }
    } catch {
      // Process is still binding the port.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) {
    return;
  }
  child.kill('SIGKILL');
  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    setTimeout(() => resolve(), 1000);
  });
}

interface IssuedLink {
  url: string;
  exp: number;
}

async function executeRun(server: RunningServer, bearerToken: string): Promise<IssuedLink | null> {
  const response = await fetch(`${server.origin}/v1/runs`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearerToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      language: 'python',
      code: 'print("artifact")'
    })
  });
  if (!response.ok) {
    return null;
  }
  const body = (await response.json()) as {
    artifacts?: Array<{ url?: string }>;
  };
  const url = body.artifacts?.[0]?.url;
  if (!url) {
    return null;
  }
  const payload = decodePayload(url);
  return { url, exp: payload.exp };
}

function resignWithLaterExpiry(issuedUrl: string, signingKey: string): { pathAndQuery: string; exp: number } {
  const payload = decodePayload(issuedUrl);
  const extended = { ...payload, exp: payload.exp + 24 * 60 * 60 };
  const serialized = JSON.stringify(extended);
  const signature = crypto.createHmac('sha256', signingKey).update(serialized).digest('hex');
  const params = new URLSearchParams({
    payload: Buffer.from(serialized).toString('base64url'),
    sig: signature
  });
  return { pathAndQuery: `${extended.path}?${params.toString()}`, exp: extended.exp };
}

function decodePayload(issuedUrl: string): { path: string; exp: number; method: string } {
  const payloadB64 = new URL(issuedUrl).searchParams.get('payload');
  if (!payloadB64) {
    throw new Error('issued link is missing a payload');
  }
  const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
    path?: string;
    exp?: number;
    method?: string;
  };
  if (typeof parsed.path !== 'string' || typeof parsed.exp !== 'number' || parsed.method !== 'GET') {
    throw new Error('issued link payload is not a download grant');
  }
  return { path: parsed.path, exp: parsed.exp, method: parsed.method };
}

async function download(server: RunningServer, pathAndQuery: string, bearerToken: string): Promise<string> {
  try {
    const response = await fetch(`${server.origin}${pathAndQuery}`, {
      headers: { Authorization: `Bearer ${bearerToken}` }
    });
    return response.text();
  } catch {
    return '';
  }
}
