#!/usr/bin/env node
/**
 * Run a language entrypoint with /work bound to a host directory.
 *
 * --rss-bytes, when positive, is the cgroup memory.max value runc would write
 * (runc v1.2.3 libcontainer/cgroups/fs2/memory.go). This environment cannot
 * create a child cgroup: the current cgroup already has processes, so
 * subtree_control cannot take the memory controller. The harness instead
 * samples VmRSS for the entrypoint tree and kills it once resident memory
 * passes that byte value, which is the outcome memory.max enforces. When the
 * value is omitted, nothing is killed, matching runc leaving memory.max unset.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function arg(name) {
  const index = process.argv.indexOf(name);
  if (index === -1 || index + 1 >= process.argv.length) {
    return undefined;
  }
  return process.argv[index + 1];
}

function readStatus(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/status`, 'utf8');
  } catch {
    return '';
  }
}

function rssBytes(pid) {
  const match = readStatus(pid).match(/^VmRSS:\s+(\d+)\s+kB/m);
  return match ? Number(match[1]) * 1024 : 0;
}

function listPids() {
  return fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name));
}

function descendants(rootPid) {
  const parentOf = new Map();
  for (const pid of listPids()) {
    const match = readStatus(pid).match(/^PPid:\s+(\d+)/m);
    if (match) {
      parentOf.set(pid, match[1]);
    }
  }
  const found = [];
  const pending = [String(rootPid)];
  const seen = new Set(pending);
  while (pending.length) {
    const current = pending.pop();
    found.push(current);
    for (const [pid, parent] of parentOf) {
      if (parent === current && !seen.has(pid)) {
        seen.add(pid);
        pending.push(pid);
      }
    }
  }
  return found;
}

function treeRss(rootPid) {
  return descendants(rootPid).reduce((sum, pid) => sum + rssBytes(pid), 0);
}

function killTree(rootPid) {
  for (const pid of descendants(rootPid)) {
    try {
      process.kill(Number(pid), 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

const language = arg('--language');
const workdir = arg('--workdir');
const rssRaw = arg('--rss-bytes');
const repoRoot = process.env.CODE_EXECUTOR_ROOT;
const nodeBin = process.env.CODE_EXECUTOR_NODE || process.execPath;

if (!language || !workdir || !repoRoot) {
  process.stderr.write('run-entrypoint requires --language, --workdir, and CODE_EXECUTOR_ROOT\n');
  process.exit(2);
}

const entrypoints = {
  node: path.join(repoRoot, 'runners/node/entrypoint.sh'),
  php: path.join(repoRoot, 'runners/php/entrypoint.sh'),
  ruby: path.join(repoRoot, 'runners/ruby/entrypoint.sh'),
  python: path.join(repoRoot, 'runners/python/entrypoint.sh'),
  go: path.join(repoRoot, 'runners/go/entrypoint.py')
};
const entry = entrypoints[language];
if (!entry) {
  process.stderr.write(`unsupported language ${language}\n`);
  process.exit(2);
}

const rssLimit = rssRaw === undefined || rssRaw === '' ? 0 : Number(rssRaw);
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-stage-'));
fs.mkdirSync(path.join(stage, 'bin'));
fs.writeFileSync(path.join(stage, 'bin/node'), `#!/bin/sh\nexec ${JSON.stringify(nodeBin)} "$@"\n`, { mode: 0o755 });

const phpScan = spawnSyncPhp();
const scanDir = (phpScan || '').trim();
const phpIni = fs.mkdtempSync(path.join(os.tmpdir(), 'php-ini-'));
// php:8.3-cli ships no active php.ini. PHP 8.3.37 main/main.c:780 defaults
// memory_limit to 128M with PHP_INI_ALL, so the program can raise it.
fs.writeFileSync(path.join(phpIni, '99-memory.ini'), 'memory_limit=128M\n');

function spawnSyncPhp() {
  const { spawnSync } = require('node:child_process');
  const result = spawnSync(
    '/usr/bin/php',
    ['-r', 'foreach (explode(",", php_ini_scanned_files() ?: "") as $f) { $f = trim($f); if ($f !== "") { echo dirname($f); break; } }'],
    { encoding: 'utf8' }
  );
  return result.stdout || '';
}

const bwrapArgs = [
  '--ro-bind', '/usr', '/usr',
  '--ro-bind', '/bin', '/bin',
  '--ro-bind', '/lib', '/lib',
  '--ro-bind', '/lib64', '/lib64',
  '--ro-bind', '/etc', '/etc',
  '--ro-bind', path.dirname(nodeBin), path.dirname(nodeBin),
  '--ro-bind', repoRoot, repoRoot,
  '--ro-bind', stage, '/usr/local',
  '--proc', '/proc',
  '--dev', '/dev',
  '--tmpfs', '/tmp',
  '--bind', workdir, '/work'
];
if (scanDir) {
  bwrapArgs.push('--ro-bind', phpIni, scanDir);
}

const launchers = {
  node: [nodeBin, entry],
  php: ['/usr/bin/php', entry],
  ruby: ['/usr/bin/ruby', entry],
  python: ['/usr/bin/python3', entry],
  go: ['/usr/bin/python3', entry]
};

const child = spawn('bwrap', [...bwrapArgs, ...launchers[language]], {
  stdio: ['pipe', 'inherit', 'inherit']
});
child.stdin.end(fs.readFileSync(0));

const timer = setInterval(() => {
  if (!(rssLimit > 0) || !child.pid) {
    return;
  }
  if (treeRss(child.pid) > rssLimit) {
    killTree(child.pid);
  }
}, 20);

child.on('exit', (code) => {
  clearInterval(timer);
  process.exit(code === null ? 1 : code);
});
child.on('error', () => {
  clearInterval(timer);
  process.exit(1);
});
