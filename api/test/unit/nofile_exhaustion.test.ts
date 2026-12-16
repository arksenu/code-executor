import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DockerSandbox } from '../../src/core/sandbox.js';
import { Logger } from '../../src/util/logger.js';
import { DEFAULT_LIMITS, MAX_LIMITS } from '../../src/core/limits.js';
import type { Language, RunLimits } from '../../src/core/types.js';

const shimSource = path.resolve(process.cwd(), 'test/helpers/docker_nofile_shim.mjs');
const indexSource = path.resolve(process.cwd(), 'src/index.ts');

function defaultFileMax(): number {
  const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
  const total = meminfo.match(/^MemTotal:\s+(\d+)\s+kB$/m);
  if (!total) {
    throw new Error('MemTotal missing from /proc/meminfo');
  }
  // files_maxfiles_init (linux v6.12 fs/file_table.c) sizes the default file
  // table as usable_pages * 4KiB / 10, i.e. about ten percent of RAM. Dividing
  // MemTotal by ten ignores the boot-time reserve, so this is the upper bound.
  return Math.floor(Number(total[1]) / 10);
}

function shippedStartLimits(): { rps: number; burst: number } {
  const source = fs.readFileSync(indexSource, 'utf8');
  const fallback = source.match(/API_KEYS \?\? '([^']+)'/);
  if (!fallback) {
    throw new Error('API_KEYS fallback missing');
  }
  const parts = fallback[1].split(':');
  return { rps: Number(parts[2]), burst: Number(parts[3]) };
}

// createRun holds the container open until it exits, and the token bucket only
// spaces new starts. Over one max-length run the shipped defaults can have
// this many sandboxes alive together.
function peakOverlappingRuns(): number {
  const { rps, burst } = shippedStartLimits();
  const holdSeconds = MAX_LIMITS.timeout_ms / 1000;
  return burst + rps * (holdSeconds - 1);
}

const rubyProbe = String.raw`
target = Integer(ARGV.last)
soft, hard = Process.getrlimit(Process::RLIMIT_NOFILE)
begin
  Process.setrlimit(Process::RLIMIT_NOFILE, hard)
rescue StandardError
end
nr_io = File.open('/proc/sys/fs/file-nr')
fds = []
err = ''
target.times do
  begin
    fds << IO.sysopen('/dev/null', File::RDONLY)
  rescue StandardError => e
    err = e.class.name
    break
  end
end
nr_io.rewind
nr = nr_io.read.split[0]
puts "#{fds.length} #{nr} #{err}"
`;

const nodeProbe = String.raw`
const { spawnSync } = require('child_process');
const fs = require('fs');
const target = process.argv[process.argv.length - 1];
if (process.env.RAISED !== '1') {
  const raised = spawnSync(
    'bash',
    ['-c', 'ulimit -n "$(ulimit -Hn)" && exec env RAISED=1 node main.js -- "$1"', 'bash', target],
    { stdio: 'inherit' }
  );
  process.exit(raised.status === null ? 1 : raised.status);
}
const nrFd = fs.openSync('/proc/sys/fs/file-nr', 'r');
const fds = [];
let err = '';
for (let i = 0; i < Number(target); i++) {
  try {
    fds.push(fs.openSync('/dev/null', 'r'));
  } catch (e) {
    err = e && e.code ? e.code : 'open_failed';
    break;
  }
}
const buf = Buffer.alloc(64);
fs.readSync(nrFd, buf, 0, buf.length, 0);
const nr = buf.toString('utf8').trim().split(/\s+/)[0];
process.stdout.write(fds.length + ' ' + nr + ' ' + err + '\n');
`;

const phpProbe = String.raw`
<?php
$target = (int)end($argv);
if (getenv('RAISED') !== '1') {
    $cmd = 'ulimit -n "$(ulimit -Hn)" && exec env RAISED=1 php main.php -- ' . $target;
    passthru('bash -c ' . escapeshellarg($cmd), $code);
    exit($code);
}
$nrFh = fopen('/proc/sys/fs/file-nr', 'r');
$fds = [];
$err = '';
for ($i = 0; $i < $target; $i++) {
    $fh = @fopen('/dev/null', 'r');
    if ($fh === false) {
        $err = 'open_failed';
        break;
    }
    $fds[] = $fh;
}
rewind($nrFh);
$nr = preg_split('/\s+/', trim((string)stream_get_contents($nrFh)))[0];
echo count($fds), ' ', $nr, ' ', $err, "\n";
`;

const pythonProbe = String.raw`
import os, resource, sys
target = int(sys.argv[-1])
_soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
try:
    resource.setrlimit(resource.RLIMIT_NOFILE, (hard, hard))
except (ValueError, OSError):
    pass
nr_fd = os.open('/proc/sys/fs/file-nr', os.O_RDONLY)
fds = []
err = ''
for _ in range(target):
    try:
        fds.append(os.open('/dev/null', os.O_RDONLY))
    except OSError as exc:
        err = exc.errno
        break
os.lseek(nr_fd, 0, os.SEEK_SET)
nr = os.read(nr_fd, 64).split()[0].decode()
print(f'{len(fds)} {nr} {err}')
`;

const goProbe = String.raw`
package main

import (
  "fmt"
  "os"
  "syscall"
)

func main() {
  target := 0
  fmt.Sscan(os.Args[len(os.Args)-1], &target)
  var lim syscall.Rlimit
  if err := syscall.Getrlimit(syscall.RLIMIT_NOFILE, &lim); err == nil {
    lim.Cur = lim.Max
    _ = syscall.Setrlimit(syscall.RLIMIT_NOFILE, &lim)
  }
  nrFd, err := syscall.Open("/proc/sys/fs/file-nr", syscall.O_RDONLY, 0)
  if err != nil {
    fmt.Printf("0 0 %s\n", err.Error())
    return
  }
  n := 0
  errText := ""
  for i := 0; i < target; i++ {
    fd, openErr := syscall.Open("/dev/null", syscall.O_RDONLY, 0)
    if openErr != nil {
      errText = openErr.Error()
      break
    }
    n++
    _ = fd
  }
  buf := make([]byte, 64)
  _, _ = syscall.Pread(nrFd, buf, 0)
  nr := "0"
  fmt.Sscan(string(buf), &nr)
  fmt.Printf("%d %s %s\n", n, nr, errText)
}
`;

const probes: Record<Language, string> = {
  ruby: rubyProbe,
  node: nodeProbe,
  php: phpProbe,
  python: pythonProbe,
  go: goProbe
};

describe('sandbox open-file cap', () => {
  const budget = Math.floor(defaultFileMax() / peakOverlappingRuns());
  const target = budget + 1;
  let shimDir = '';
  let sandbox: DockerSandbox;

  beforeAll(() => {
    shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-shim-'));
    const dockerBin = path.join(shimDir, 'docker');
    fs.writeFileSync(dockerBin, `#!/bin/sh\nexec node ${JSON.stringify(shimSource)} "$@"\n`);
    fs.chmodSync(dockerBin, 0o755);
    // Jest's process.env proxy makes a PATH prepend invisible to spawn(). The
    // launcher looks docker up on PATH, so install the shim on the default PATH.
    execFileSync('sudo', ['-n', 'cp', dockerBin, '/usr/local/bin/docker']);
    execFileSync('sudo', ['-n', 'chmod', '755', '/usr/local/bin/docker']);
    // Runner entrypoints replace PATH with the standard directories. The Node
    // guest has to be visible there, the same way the node image provides it.
    execFileSync('sudo', ['-n', 'ln', '-sfn', '/exec-daemon/node', '/usr/local/bin/node']);
    sandbox = new DockerSandbox(
      { workRoot: shimDir, seccompProfile: path.join(shimDir, 'no-such-seccomp.json') },
      new Logger({ test: 'nofile' })
    );
  });

  afterAll(() => {
    try {
      execFileSync('sudo', ['-n', 'rm', '-f', '/usr/local/bin/docker']);
    } catch {
      // The shim is only a test stand-in.
    }
  });

  async function run(language: Language) {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), `nofile-${language}-`));
    const limits: RunLimits = {
      ...DEFAULT_LIMITS,
      timeout_ms: MAX_LIMITS.timeout_ms,
      memory_mb: DEFAULT_LIMITS.memory_mb
    };
    const result = await sandbox.run({
      id: language,
      language,
      code: probes[language],
      args: [String(target)],
      env: {},
      workdir,
      limits,
      stagedFiles: []
    });
    fs.rmSync(workdir, { recursive: true, force: true });
    const stdout = result.stdout.toString('utf8').trim();
    const stderr = result.stderr.toString('utf8');
    const line = stdout.split('\n').find((row) => /^\d+ \d+/.test(row));
    if (!line) {
      throw new Error(
        `${language} produced no open-file count (status ${result.status} exit ${result.exitCode})\nstdout: ${stdout}\nstderr: ${stderr}`
      );
    }
    const [openedText, fileNrText] = line.split(/\s+/);
    return { opened: Number(openedText), fileNr: Number(fileNrText), stdout, stderr, status: result.status };
  }

  // Ruby, Node, and PHP runners never install an open-file hard limit, and the
  // launcher does not pass one to docker. Python and Go set one before exec.
  const cases: Language[] = ['ruby', 'node', 'php', 'python', 'go'];
  it.each(cases)('%s cannot hold enough descriptors to fill the host file table', async (language) => {
    const { opened, fileNr } = await run(language);
    expect(fileNr).toBeGreaterThanOrEqual(opened);
    expect(opened).toBeLessThanOrEqual(budget);
  }, 180_000);
});
