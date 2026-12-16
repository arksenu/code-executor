#!/usr/bin/env node
/**
 * Stand-in for the docker CLI the API spawns.
 *
 * It follows the control flow and checks read from:
 * - docker/cli v27.5.1 opts/opts.go ParseCPUs (flag parse, before the command runs)
 * - docker/cli v27.5.1 cli/command/container/run.go runContainer
 *   (createContainer runs before attachContainer, and only attach reads stdin)
 * - docker/go-units v0.5.0 RAMInBytes (binary suffixes; negative sizes rejected)
 * - moby/moby v28.0.0 daemon/daemon_unix.go verifyPlatformContainerResources
 *   (memory below 6 MiB rejected; NanoCPUs < 0 or above the host CPU count rejected;
 *   NanoCPUs == 0 is not a limit and is allowed)
 *
 * Rejected invocations exit without reading stdin. Accepted ones consume stdin,
 * which is what `docker run -i` does after a successful create.
 */
import fs from 'node:fs';

const linuxMinMemory = 6291456;
const hostCpus = Number(process.env.DOCKER_STUB_NCPU ?? 8);
const MiB = 1024 * 1024;

function fail(message) {
  process.stderr.write(`docker: ${message}\n`);
  process.exit(125);
}

function parseSize(value) {
  const match = /^(-?\d+(?:\.\d+)?)([kmgtp]i?b?)?$/i.exec(value);
  if (!match) {
    return { error: `invalid size: '${value}'` };
  }
  const size = Number(match[1]);
  if (size < 0) {
    return { error: `invalid size: '${value}'` };
  }
  const suffix = (match[2] ?? '').toLowerCase();
  const multipliers = { k: 1024, m: MiB, g: MiB * 1024, t: MiB * 1024 * 1024, p: MiB * 1024 * 1024 * 1024 };
  const unit = suffix ? multipliers[suffix[0]] : 1;
  if (!unit) {
    return { error: `invalid suffix: '${suffix}'` };
  }
  return { bytes: Math.trunc(size * unit) };
}

function parseCpus(value) {
  if (!/^-?\d+(\.\d+)?$/.test(value)) {
    return { error: `failed to parse ${value} as a rational number` };
  }
  const numeric = Number(value);
  const nano = Math.round(numeric * 1e9);
  if (!Number.isSafeInteger(nano)) {
    return { error: 'value is too precise' };
  }
  return { nano };
}

function flagValue(args, name) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === name) {
      return args[i + 1];
    }
    if (arg.startsWith(`${name}=`)) {
      return arg.slice(name.length + 1);
    }
  }
  return undefined;
}

const args = process.argv.slice(2);
const cpus = flagValue(args, '--cpus');
const memory = flagValue(args, '--memory');
const memorySwap = flagValue(args, '--memory-swap');

if (cpus !== undefined) {
  const parsed = parseCpus(cpus);
  if (parsed.error) {
    fail(parsed.error);
  }
  if (parsed.nano !== 0 && (parsed.nano < 0 || parsed.nano > hostCpus * 1e9)) {
    fail(`range of CPUs is from 0.01 to ${hostCpus}.00, as there are only ${hostCpus} CPUs available`);
  }
}

let memoryBytes = 0;
if (memory !== undefined) {
  const parsed = parseSize(memory);
  if (parsed.error) {
    fail(parsed.error);
  }
  memoryBytes = parsed.bytes;
  if (memoryBytes !== 0 && memoryBytes < linuxMinMemory) {
    fail('Minimum memory limit allowed is 6MB');
  }
}

if (memorySwap !== undefined) {
  const parsed = parseSize(memorySwap);
  if (parsed.error) {
    fail(parsed.error);
  }
  if (memoryBytes > 0 && parsed.bytes > 0 && parsed.bytes < memoryBytes) {
    fail('Minimum memoryswap limit should be larger than memory limit, see usage');
  }
}

const chunks = [];
process.stdin.on('data', (chunk) => chunks.push(chunk));
process.stdin.on('end', () => {
  fs.writeSync(1, Buffer.concat(chunks).length ? Buffer.from('ok\n') : Buffer.alloc(0));
  process.exit(0);
});
