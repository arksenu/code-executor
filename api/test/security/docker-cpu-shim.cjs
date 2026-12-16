#!/usr/bin/env node
/**
 * Test stand-in for the docker CLI the sandbox spawns.
 *
 * CPU flag handling follows the Docker 27.4.1 CLI and daemon, and the cgroup
 * v2 write follows runc 1.2.3:
 * - docker/cli/cli/command/container/opts.go registers `--cpus` as a CPU count
 *   (NanoCPUs) and copies it to HostConfig.NanoCPUs.
 * - moby/moby daemon/daemon_unix.go getCPUResources turns NanoCPUs into a CFS
 *   quota: period 100ms, quota = NanoCPUs * period / 1e9.
 * - opencontainers/runc libcontainer/cgroups/fs2/cpu.go writes that quota as
 *   cgroup v2 `cpu.max` ("<quota> <period>").
 *
 * `--cpu-shares` is a relative weight, not a hard cap, so it is ignored here.
 */
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const controlPath = '/tmp/code-executor-cpu-test.json';
let control = {};
try {
  control = JSON.parse(fs.readFileSync(controlPath, 'utf8'));
} catch {
  control = {};
}
const repoRoot = control.repo || process.env.CPU_TEST_REPO;
const resultDir = control.resultDir || process.env.CPU_TEST_RESULT_DIR;
const mode = control.mode || process.env.CPU_TEST_MODE || 'record';
const releaseFile = control.release || process.env.CPU_TEST_RELEASE;
const argv = process.argv.slice(2);

function flag(name) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === `--${name}`) {
      return argv[i + 1];
    }
    const prefix = `--${name}=`;
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length);
    }
  }
  return undefined;
}

function countCpuset(value) {
  let count = 0;
  for (const part of value.split(',')) {
    const piece = part.trim();
    if (!piece) {
      continue;
    }
    const range = piece.split('-');
    if (range.length === 2) {
      const start = Number(range[0]);
      const end = Number(range[1]);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        count += end - start + 1;
      }
    } else if (Number.isFinite(Number(piece))) {
      count += 1;
    }
  }
  return count;
}

// Hard CPU allowance in cores. Infinity means the launch requested no hard cap.
function grantedCores() {
  const cpus = flag('cpus');
  const quota = flag('cpu-quota');
  const period = flag('cpu-period');
  const cpuset = flag('cpuset-cpus');
  let cores = Number.POSITIVE_INFINITY;
  if (cpus !== undefined) {
    const parsed = Number(cpus);
    if (Number.isFinite(parsed)) {
      cores = parsed;
    }
  } else if (quota !== undefined) {
    const quotaUs = Number(quota);
    const periodUs = period !== undefined ? Number(period) : 100000;
    if (quotaUs > 0 && periodUs > 0) {
      cores = quotaUs / periodUs;
    }
  }
  if (cpuset) {
    const pinned = countCpuset(cpuset);
    if (pinned > 0) {
      cores = Math.min(cores, pinned);
    }
  }
  return cores;
}

function languageFromImage(image) {
  const known = ['python', 'node', 'ruby', 'php', 'go'];
  for (const language of known) {
    if (image.includes(`runner-${language}`)) {
      return language;
    }
  }
  return undefined;
}

function entrypointFor(language) {
  if (language === 'go') {
    return path.join(repoRoot, 'runners', 'go', 'entrypoint.py');
  }
  return path.join(repoRoot, 'runners', language, 'entrypoint.sh');
}

function mountSource() {
  const mounts = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--mount') {
      mounts.push(argv[i + 1]);
    } else if (argv[i].startsWith('--mount=')) {
      mounts.push(argv[i].slice('--mount='.length));
    }
  }
  for (const spec of mounts) {
    const fields = Object.fromEntries(
      spec.split(',').map((part) => {
        const eq = part.indexOf('=');
        return eq === -1 ? [part, ''] : [part.slice(0, eq), part.slice(eq + 1)];
      })
    );
    if (fields.dst === '/work' && fields.src) {
      return fields.src;
    }
  }
  return undefined;
}

function imageName() {
  const separator = argv.lastIndexOf('--');
  if (separator > 0) {
    return argv[separator - 1];
  }
  return argv[argv.length - 1];
}

function writeResult(payload) {
  fs.mkdirSync(resultDir, { recursive: true });
  const name = flag('name') || `docker-${process.pid}`;
  fs.writeFileSync(path.join(resultDir, `${name}.json`), JSON.stringify(payload));
}

function usageUsec(cgroup) {
  const stat = fs.readFileSync(path.join(cgroup, 'cpu.stat'), 'utf8');
  const line = stat.split('\n').find((entry) => entry.startsWith('usage_usec'));
  if (!line) {
    throw new Error(`cpu.stat in ${cgroup} has no usage_usec`);
  }
  return Number(line.split(/\s+/)[1]);
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function killCgroup(cgroup) {
  const procs = path.join(cgroup, 'cgroup.procs');
  if (!fs.existsSync(procs)) {
    return;
  }
  const pids = fs.readFileSync(procs, 'utf8').split('\n').map((pid) => pid.trim()).filter(Boolean);
  if (pids.length === 0) {
    return;
  }
  spawnSync('sudo', ['-n', 'kill', '-9', ...pids], { stdio: 'ignore' });
}

const cores = grantedCores();

function drainStdin() {
  try {
    fs.readFileSync(0);
  } catch {
    // record/hold only need the launch flags; the payload is not executed.
  }
}

if (mode === 'hold') {
  drainStdin();
  fs.mkdirSync(resultDir, { recursive: true });
  const name = flag('name') || `docker-${process.pid}`;
  fs.writeFileSync(path.join(resultDir, `${name}.hold`), String(process.pid));
  const release = releaseFile;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (release && fs.existsSync(release)) {
      break;
    }
    sleepMs(50);
  }
  writeResult({ cores, held: true });
  process.exit(0);
}

if (mode === 'record') {
  drainStdin();
  writeResult({ cores, image: imageName() });
  process.exit(0);
}

const cgroup = `/sys/fs/cgroup/ce-${process.pid}-${Date.now()}`;
const specFile = path.join(require('node:os').tmpdir(), `cpu-spec-${process.pid}.json`);
fs.mkdirSync(resultDir, { recursive: true });
fs.writeFileSync(specFile, fs.readFileSync(0));

let spec;
try {
  spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
} catch (err) {
  writeResult({ cores, error: `bad spec: ${err.message}`, cpuMs: 0, leakCpuMs: 0, hung: false });
  process.exit(1);
}

const language = languageFromImage(imageName());
const work = mountSource();
if (!language || !work) {
  writeResult({
    cores,
    error: `could not resolve language or work mount from docker args`,
    cpuMs: 0,
    leakCpuMs: 0,
    hung: false
  });
  process.exit(1);
}

const periodUs = 100000;
const quotaUs = Number.isFinite(cores) && cores > 0 ? Math.max(1000, Math.round(cores * periodUs)) : null;
const cpuMax = quotaUs === null ? 'max 100000' : `${quotaUs} ${periodUs}`;

const mkdirResult = spawnSync('sudo', ['-n', 'mkdir', '-p', cgroup], { stdio: 'ignore' });
const quotaResult = spawnSync('sudo', ['-n', 'tee', path.join(cgroup, 'cpu.max')], {
  input: cpuMax,
  stdio: ['pipe', 'ignore', 'pipe']
});
if (mkdirResult.status !== 0 || quotaResult.status !== 0) {
  writeResult({
    cores,
    error: `cgroup setup failed (mkdir ${mkdirResult.status}, quota ${quotaResult.status})`,
    cpuMs: 0,
    leakCpuMs: 0,
    hung: false
  });
  process.exit(1);
}

const entry = entrypointFor(language);
const before = usageUsec(cgroup);
const timeoutMs = Number(spec.limits && spec.limits.timeout_ms) || 5000;
let hung = false;
let exitCode = 1;
let stderr = '';

const child = spawn(
  'sudo',
  [
    '-n',
    '--preserve-env=PATH',
    'unshare',
    '--mount',
    'bash',
    '-c',
    'echo $$ > "$1/cgroup.procs"; mkdir -p /work; mount --bind "$2" /work; exec "$3" < "$4"',
    '_',
    cgroup,
    work,
    entry,
    specFile
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] }
);

child.stdout.on('data', (chunk) => process.stdout.write(chunk));
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString('utf8');
  process.stderr.write(chunk);
});

const watchdog = setTimeout(() => {
  hung = true;
  killCgroup(cgroup);
}, timeoutMs + 3000);

child.on('error', (err) => {
  clearTimeout(watchdog);
  writeResult({ cores, error: err.message, cpuMs: 0, leakCpuMs: 0, hung: false, exitCode: 1 });
  process.exit(1);
});

child.on('exit', (code) => {
  clearTimeout(watchdog);
  exitCode = code === null ? 1 : code;
  const atExit = usageUsec(cgroup) - before;
  sleepMs(800);
  const after = usageUsec(cgroup) - before;
  killCgroup(cgroup);
  sleepMs(200);
  spawnSync('sudo', ['-n', 'rmdir', cgroup], { stdio: 'ignore' });
  writeResult({
    cores,
    cpuMs: atExit / 1000,
    leakCpuMs: Math.max(0, after - atExit) / 1000,
    hung,
    exitCode,
    stderr: stderr.slice(0, 500)
  });
  process.exit(exitCode);
});
