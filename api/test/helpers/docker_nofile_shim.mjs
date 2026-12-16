#!/usr/bin/env node
// Test stand-in for the docker CLI. It applies the nofile decision from
// moby v27.5.1 daemon/oci_linux.go withRlimits/mergeUlimits: a --ulimit nofile
// on the command line is installed, and with no daemon default ulimits the
// container inherits the engine process limit. That unit file does not set
// LimitNOFILE, so the engine keeps systemd's compile-time DefaultLimitNOFILE
// of 1024:524288 (systemd v255 system.conf). Empty OCI rlimits do not lower it.
// The shim then execs the real runner entrypoint with the workdir bind-mounted
// at /work, which is the mount the launcher requests.

import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const entrypoints = {
  'code-executor-runner-python:latest': [path.join(repoRoot, 'runners/python/entrypoint.sh')],
  'code-executor-runner-node:latest': [path.join(repoRoot, 'runners/node/entrypoint.sh')],
  'code-executor-runner-ruby:latest': [path.join(repoRoot, 'runners/ruby/entrypoint.sh')],
  'code-executor-runner-php:latest': [path.join(repoRoot, 'runners/php/entrypoint.sh')],
  'code-executor-runner-go:latest': ['python3', path.join(repoRoot, 'runners/go/entrypoint.py')]
};

// systemd compile-time DefaultLimitNOFILE, kept by dockerd when its unit
// does not set LimitNOFILE and the daemon config has no default ulimit.
const inheritedNofile = { soft: 1024, hard: 524288 };

function sudo(args, options = {}) {
  return execFileSync('sudo', ['-n', ...args], { stdio: ['ignore', 'pipe', 'pipe'], ...options });
}

function parseRun(argv) {
  const ulimits = [];
  let mount = '';
  let image = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      break;
    }
    if (arg === 'run') {
      continue;
    }
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    const takesValue = new Set([
      '--name',
      '--cpus',
      '--memory',
      '--memory-swap',
      '--mount',
      '--security-opt',
      '--ulimit',
      '--network',
      '--pids-limit'
    ]).has(flag);
    if (flag === '--ulimit') {
      ulimits.push(inline ?? argv[++i]);
      continue;
    }
    if (flag === '--mount') {
      mount = inline ?? argv[++i];
      continue;
    }
    if (takesValue) {
      if (inline === undefined) {
        i++;
      }
      continue;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    image = arg;
    break;
  }
  return { ulimits, mount, image };
}

function nofileFrom(ulimits) {
  let chosen = inheritedNofile;
  for (const raw of ulimits) {
    const match = /^nofile=(\d+)(?::(\d+))?$/.exec(raw);
    if (!match) {
      continue;
    }
    const soft = Number(match[1]);
    const hard = match[2] === undefined ? soft : Number(match[2]);
    chosen = { soft, hard };
  }
  return chosen;
}

function mountSource(mount) {
  const parts = Object.fromEntries(
    mount.split(',').map((piece) => {
      const idx = piece.indexOf('=');
      return idx === -1 ? [piece, ''] : [piece.slice(0, idx), piece.slice(idx + 1)];
    })
  );
  if (parts.type !== 'bind' || parts.dst !== '/work' || !parts.src) {
    throw new Error(`unsupported mount ${mount}`);
  }
  return parts.src;
}

const { ulimits, mount, image } = parseRun(process.argv.slice(2));
const command = entrypoints[image];
if (!command) {
  process.stderr.write(`shim: unknown image ${image}\n`);
  process.exit(127);
}
const nofile = nofileFrom(ulimits);
const source = mountSource(mount);
let mounted = false;

function unmount() {
  if (!mounted) {
    return;
  }
  try {
    sudo(['umount', '/work']);
  } catch (err) {
    process.stderr.write(`shim: umount failed ${err.message}\n`);
  }
  mounted = false;
}

try {
  sudo(['mkdir', '-p', '/work']);
  try {
    sudo(['umount', '/work']);
  } catch {
    // /work is not currently a mount.
  }
  sudo(['mount', '--bind', source, '/work']);
  mounted = true;
} catch (err) {
  process.stderr.write(`shim: bind mount of ${source} failed: ${err.stderr?.toString() || err.message}\n`);
  process.exit(1);
}

const entry = command[command.length - 1];
if (!existsSync(entry)) {
  process.stderr.write(`shim: missing entrypoint ${entry}\n`);
  unmount();
  process.exit(127);
}

process.stderr.write(`shim: nofile ${nofile.soft}:${nofile.hard} image ${image}\n`);

// A new user namespace keeps the entrypoint's RLIMIT_NPROC (per-uid on Linux)
// from counting the host user's processes. nofile is installed first and inherited.
const child = spawn(
  'prlimit',
  [`--nofile=${nofile.soft}:${nofile.hard}`, '--', 'unshare', '--user', '--map-root-user', '--fork', '--', ...command],
  { stdio: 'inherit' }
);

child.on('exit', (code, signal) => {
  unmount();
  if (signal) {
    process.exit(1);
  }
  process.exit(code ?? 1);
});

child.on('error', (err) => {
  process.stderr.write(`shim: failed to start entrypoint ${err.message}\n`);
  unmount();
  process.exit(1);
});
