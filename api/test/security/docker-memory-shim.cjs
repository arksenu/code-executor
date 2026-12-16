#!/usr/bin/env node
/**
 * Stand-in for `docker run` memory handling, built from the versions below.
 * It performs the same memory transformations and then runs the real
 * runner entrypoint.
 *
 * - docker CLI v27.5.1 opts/opts.go MemBytes.Set and cli/command/container/opts.go
 *   resources.Memory / MemorySwap (flags --memory and --memory-swap)
 * - docker/go-units v0.5.0 size.go RAMInBytes / parseSize (binary units)
 * - moby v27.5.1 daemon/daemon_unix.go verifyPlatformContainerResources and
 *   getMemoryResources (linuxMinMemory = 6291456; Limit is set only when
 *   Memory > 0)
 * - runc v1.2.3 libcontainer/specconv/spec_linux.go copies Limit only when
 *   non-nil, and libcontainer/cgroups/fs2/memory.go skips memory.max when
 *   the memory value is 0
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;
const TiB = 1024 * GiB;
const PiB = 1024 * TiB;
const binaryMap = { k: KiB, m: MiB, g: GiB, t: TiB, p: PiB };
const linuxMinMemory = 6291456;

function ramInBytes(sizeStr) {
  let sep = -1;
  for (let i = sizeStr.length - 1; i >= 0; i--) {
    if ('01234567890. '.includes(sizeStr[i])) {
      sep = i;
      break;
    }
  }
  if (sep === -1) {
    return { error: `invalid size: '${sizeStr}'` };
  }
  let num;
  let sfx;
  if (sizeStr[sep] !== ' ') {
    num = sizeStr.slice(0, sep + 1);
    sfx = sizeStr.slice(sep + 1);
  } else {
    num = sizeStr.slice(0, sep);
    sfx = sizeStr.slice(sep + 1);
  }
  const size = Number.parseFloat(num);
  if (!Number.isFinite(size)) {
    return { error: `invalid size: '${sizeStr}'` };
  }
  if (size < 0) {
    return { error: `invalid size: '${sizeStr}'` };
  }
  if (sfx.length === 0) {
    return { value: Math.trunc(size) };
  }
  if (sfx.length > 3) {
    return { error: `invalid suffix: '${sfx}'` };
  }
  sfx = sfx.toLowerCase();
  if (sfx[0] === 'b') {
    if (sfx.length > 1) {
      return { error: `invalid suffix: '${sfx}'` };
    }
    return { value: Math.trunc(size) };
  }
  const mul = binaryMap[sfx[0]];
  if (mul === undefined) {
    return { error: `invalid suffix: '${sfx}'` };
  }
  if ((sfx.length === 2 && sfx[1] !== 'b') || (sfx.length === 3 && sfx.slice(1) !== 'ib')) {
    return { error: `invalid suffix: '${sfx}'` };
  }
  return { value: Math.trunc(size * mul) };
}

function memSwapBytes(value) {
  if (value === '-1') {
    return { value: -1 };
  }
  return ramInBytes(value);
}

function parseArgs(argv) {
  const takesValue = new Set(['--name', '--cpus', '--security-opt', '--pids-limit']);
  let memory;
  let memorySwap;
  let mount;
  let image;
  for (let i = 2; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      continue;
    }
    if (token === '--memory' || token === '-m') {
      memory = argv[++i];
      continue;
    }
    if (token.startsWith('--memory=')) {
      memory = token.slice('--memory='.length);
      continue;
    }
    if (token === '--memory-swap') {
      memorySwap = argv[++i];
      continue;
    }
    if (token.startsWith('--memory-swap=')) {
      memorySwap = token.slice('--memory-swap='.length);
      continue;
    }
    if (token === '--mount') {
      mount = argv[++i];
      continue;
    }
    if (token.startsWith('--mount=')) {
      mount = token.slice('--mount='.length);
      continue;
    }
    if (token.startsWith('-')) {
      if (!token.includes('=') && takesValue.has(token)) {
        i += 1;
      }
      continue;
    }
    image = token;
  }
  return { memory, memorySwap, mount, image };
}

function languageFromImage(image) {
  const match = /runner-(node|php|ruby|python|go)/.exec(image || '');
  return match ? match[1] : undefined;
}

function record(entry) {
  const logPath = process.env.DOCKER_SHIM_LOG;
  if (!logPath) {
    return;
  }
  fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
}

const stdin = fs.readFileSync(0);
const parsed = parseArgs(process.argv);
const memoryParsed = parsed.memory === undefined ? { value: 0 } : ramInBytes(parsed.memory);
const swapParsed = parsed.memorySwap === undefined ? { value: 0 } : memSwapBytes(parsed.memorySwap);

if (memoryParsed.error || swapParsed.error) {
  record({
    image: parsed.image,
    error: memoryParsed.error || swapParsed.error,
    effectiveLimitBytes: null
  });
  process.stderr.write(`${memoryParsed.error || swapParsed.error}\n`);
  process.exit(125);
}

const memory = memoryParsed.value;
const memorySwap = swapParsed.value;

if (memory !== 0 && memory < linuxMinMemory) {
  record({ image: parsed.image, memory, memorySwap, error: 'below-minimum', effectiveLimitBytes: null });
  process.stderr.write('Minimum memory limit allowed is 6MB\n');
  process.exit(125);
}
if (memory === 0 && memorySwap > 0) {
  record({ image: parsed.image, memory, memorySwap, error: 'swap-without-memory', effectiveLimitBytes: null });
  process.stderr.write('memory limit must be set when memory-swap is set\n');
  process.exit(125);
}

// getMemoryResources sets LinuxMemory.Limit only when Memory > 0.
// runc then leaves memory.max unset, which does not cap the container.
const effectiveLimitBytes = memory > 0 ? memory : null;
const mountSrc = parsed.mount ? (/(?:^|,)src=([^,]+)/.exec(parsed.mount) || [])[1] : undefined;
const language = languageFromImage(parsed.image);

record({
  image: parsed.image,
  language,
  memory,
  memorySwap,
  effectiveLimitBytes,
  mountSrc
});

if (!language || !mountSrc) {
  process.stderr.write(`cannot map docker run to a runner (image=${parsed.image})\n`);
  process.exit(125);
}

const harness = path.join(__dirname, 'run-entrypoint.cjs');
const args = [harness, '--language', language, '--workdir', mountSrc];
if (effectiveLimitBytes !== null) {
  args.push('--rss-bytes', String(effectiveLimitBytes));
}
const result = spawnSync(process.execPath, args, {
  input: stdin,
  stdio: ['pipe', 'inherit', 'inherit'],
  env: process.env
});
process.exit(result.status === null ? 1 : result.status);
