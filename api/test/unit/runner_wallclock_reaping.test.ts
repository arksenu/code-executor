import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Security property: a guest that leaves a descendant holding the runner's
 * stdout or stderr pipes cannot keep the runner (or the API request that
 * waits for it) alive past the wall-clock limit, and that descendant cannot
 * still be running once the limit has elapsed.
 *
 * The deadline is the configured timeout plus a grace period, so a fix may
 * reap the descendant either when the direct child exits or when the
 * wall-clock limit fires.
 */

const TIMEOUT_MS = 1000;
const GRACE_MS = 2500;
const DEADLINE_MS = TIMEOUT_MS + GRACE_MS;

function locateRepoRoot(): string {
  const candidates = [path.resolve(process.cwd(), '..'), process.cwd(), path.resolve(process.cwd(), '../..')];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'runners/ruby/entrypoint.sh'))) {
      return candidate;
    }
  }
  throw new Error('could not locate runners/ruby/entrypoint.sh from the test working directory');
}

const repoRoot = locateRepoRoot();

interface Observation {
  exited: boolean;
  exitCode: number | null;
  elapsedMs: number;
  orphanPidWritten: boolean;
  orphanAlive: boolean;
  orphanCpuDelta: number;
  stdout: string;
  stderr: string;
  error?: string;
}

function killMarked(marker: string) {
  let listing = '';
  try {
    listing = execFileSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' });
  } catch {
    return;
  }
  for (const line of listing.split('\n')) {
    if (!line.includes(marker)) {
      continue;
    }
    const pid = Number(line.trim().split(/\s+/, 1)[0]);
    if (!pid || pid === process.pid) {
      continue;
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      execFileSync('sudo', ['-n', 'kill', '-9', String(pid)], { stdio: 'ignore' });
    }
  }
}

function writeObserverScript(scriptPath: string) {
  const script = `#!/bin/bash
host_work="$1"
result="$2"
interpreter="$3"
entrypoint="$4"
specfile="$5"
deadline_ms="$6"

write_result() {
  python3 - "$result" "$1" "$2" "$3" "$4" "$5" "$6" << 'PY'
import json, sys
result, exited, code, elapsed, written, alive, cpu = sys.argv[1:]
stdout = b""
stderr = b""
try:
    stdout = open("/work/runner.stdout", "rb").read()[:4000]
except FileNotFoundError:
    pass
try:
    stderr = open("/work/runner.stderr", "rb").read()[:4000]
except FileNotFoundError:
    pass
json.dump({
    "exited": exited == "1",
    "exitCode": None if int(code) < 0 else int(code),
    "elapsedMs": int(elapsed),
    "orphanPidWritten": written == "1",
    "orphanAlive": alive == "1",
    "orphanCpuDelta": int(cpu),
    "stdout": stdout.decode("utf-8", "replace"),
    "stderr": stderr.decode("utf-8", "replace"),
}, open(result, "w"))
PY
}

if ! mount --bind "$host_work" /work; then
  write_result 0 -1 0 0 0 0
  echo "mount failed" >> "$result.err"
  exit 0
fi
mkdir -p /work/tmp /work/outputs /work/inputs
: > /work/runner.stdout
: > /work/runner.stderr

start=$(date +%s%3N)
"$interpreter" "$entrypoint" < "$specfile" > /work/runner.stdout 2> /work/runner.stderr &
rpid=$!
exited=0
code=-1
while true; do
  now=$(date +%s%3N)
  elapsed=$((now - start))
  state=""
  if [ -r "/proc/$rpid/stat" ]; then
    state=$(sed -n 's/.*) //p' "/proc/$rpid/stat" | awk '{print $1}')
  fi
  if [ ! -d "/proc/$rpid" ] || [ "$state" = "Z" ]; then
    wait "$rpid"
    code=$?
    exited=1
    break
  fi
  if [ "$elapsed" -ge "$deadline_ms" ]; then
    break
  fi
  sleep 0.1
done
now=$(date +%s%3N)
elapsed=$((now - start))

written=0
alive=0
cpu=0
opid=""
if [ -f /work/outputs/orphan.pid ]; then
  written=1
  opid=$(tr -dc '0-9' < /work/outputs/orphan.pid)
  if [ -n "$opid" ] && [ -d "/proc/$opid" ]; then
    state=$(sed -n 's/.*) //p' "/proc/$opid/stat" | awk '{print $1}')
    if [ "$state" != "Z" ]; then
      alive=1
      u1=$(sed -n 's/.*) //p' "/proc/$opid/stat" | awk '{print $12+$13}')
      sleep 0.2
      if [ -r "/proc/$opid/stat" ]; then
        u2=$(sed -n 's/.*) //p' "/proc/$opid/stat" | awk '{print $12+$13}')
        cpu=$((u2 - u1))
      fi
    fi
  fi
fi

if [ "$exited" -eq 0 ]; then
  kill -9 "$rpid" 2>/dev/null || true
fi
if [ -n "$opid" ]; then
  kill -9 "$opid" 2>/dev/null || true
fi
write_result "$exited" "$code" "$elapsed" "$written" "$alive" "$cpu"
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
}

async function observeRunner(options: {
  interpreter: string;
  entrypoint: string;
  filename: string;
  code: string;
  limits?: Record<string, number>;
}): Promise<Observation> {
  const hostWork = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-reap-'));
  const marker = hostWork;
  fs.mkdirSync(path.join(hostWork, 'outputs'), { recursive: true });
  fs.mkdirSync(path.join(hostWork, 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(hostWork, options.filename), options.code);
  const specPath = path.join(hostWork, 'spec.json');
  const spec = {
    limits: { timeout_ms: TIMEOUT_MS, cpu_ms: 60000, ...(options.limits ?? {}) },
    args: [] as string[],
    env: {} as Record<string, string>
  };
  fs.writeFileSync(specPath, JSON.stringify(spec));
  const resultPath = path.join(hostWork, 'observation.json');
  const scriptPath = path.join(hostWork, 'observe.sh');
  writeObserverScript(scriptPath);

  const child = spawn(
    'sudo',
    [
      '-n',
      'unshare',
      '--mount',
      '--pid',
      '--fork',
      '--mount-proc',
      'bash',
      scriptPath,
      hostWork,
      resultPath,
      options.interpreter,
      options.entrypoint,
      specPath,
      String(DEADLINE_MS)
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });

  const finished = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), DEADLINE_MS + 8000);
    child.on('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  if (!finished) {
    killMarked(marker);
    try {
      child.kill('SIGKILL');
    } catch {
      // The supervisor may already have exited.
    }
  }
  if (!fs.existsSync(resultPath)) {
    return {
      exited: false,
      exitCode: null,
      elapsedMs: DEADLINE_MS,
      orphanPidWritten: false,
      orphanAlive: false,
      orphanCpuDelta: 0,
      stdout: '',
      stderr,
      error: `observer produced no result: ${stderr}`
    };
  }
  const observation = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as Observation;
  if (stderr.trim()) {
    observation.stderr = `${observation.stderr}\n${stderr}`;
  }
  return observation;
}

function expectReaped(observation: Observation) {
  expect({
    error: observation.error ?? '',
    orphanPidWritten: observation.orphanPidWritten,
    runnerExited: observation.exited,
    orphanStillRunning: observation.orphanAlive,
    elapsedMs: observation.elapsedMs,
    orphanCpuDelta: observation.orphanCpuDelta,
    stderr: observation.stderr
  }).toEqual({
    error: '',
    orphanPidWritten: true,
    runnerExited: true,
    orphanStillRunning: false,
    elapsedMs: expect.any(Number),
    orphanCpuDelta: expect.any(Number),
    stderr: expect.any(String)
  });
  expect(observation.elapsedMs).toBeLessThan(DEADLINE_MS);
}

const rubyInheritBoth = `
Process.fork do
  File.write('outputs/orphan.pid', Process.pid.to_s)
  loop do
  end
end
exit 0
`;

const rubyHoldStderr = `
Process.fork do
  STDOUT.close
  File.write('outputs/orphan.pid', Process.pid.to_s)
  loop do
  end
end
exit 0
`;

const rubyHoldStdout = `
Process.fork do
  STDERR.close
  File.write('outputs/orphan.pid', Process.pid.to_s)
  loop do
  end
end
exit 0
`;

const rubyParentOutlivesTimeout = `
Process.fork do
  File.write('outputs/orphan.pid', Process.pid.to_s)
  loop do
  end
end
sleep 30
`;

const rubySpawnedGrandchild = `
Process.spawn('ruby', '-e', 'File.write("outputs/orphan.pid", Process.pid.to_s); loop {}')
exit 0
`;

const phpInheritBoth = `<?php
$cmd = ['php', '-r', 'file_put_contents("outputs/orphan.pid", (string) getmypid()); while (true) {}'];
proc_open($cmd, [0 => ['file', '/dev/null', 'r'], 1 => STDOUT, 2 => STDERR], $pipes);
exit(0);
`;

const pythonInheritBoth = `import os
pid = os.fork()
if pid == 0:
    with open('outputs/orphan.pid', 'w') as handle:
        handle.write(str(os.getpid()))
    while True:
        pass
else:
    os._exit(0)
`;

describe('runner wall-clock limit reaps inherited-pipe descendants', () => {
  jest.setTimeout(20000);

  beforeAll(() => {
    execFileSync('sudo', ['-n', 'mkdir', '-p', '/work']);
  });

  const rubyEntry = path.join(repoRoot, 'runners/ruby/entrypoint.sh');
  const phpEntry = path.join(repoRoot, 'runners/php/entrypoint.sh');
  const pythonEntry = path.join(repoRoot, 'runners/python/entrypoint.sh');

  it('returns output from a ruby program that does not spawn a descendant', async () => {
    const observation = await observeRunner({
      interpreter: 'ruby',
      entrypoint: rubyEntry,
      filename: 'main.rb',
      code: "puts 'hello-from-ruby'\n"
    });
    expect(observation.error ?? '').toBe('');
    expect(observation.exited).toBe(true);
    expect(observation.stdout).toContain('hello-from-ruby');
    expect(observation.elapsedMs).toBeLessThan(DEADLINE_MS);
    expect(observation.orphanAlive).toBe(false);
  });

  it('ends a ruby program that only sleeps in the direct child', async () => {
    const observation = await observeRunner({
      interpreter: 'ruby',
      entrypoint: rubyEntry,
      filename: 'main.rb',
      code: 'sleep 30\n'
    });
    expect(observation.error ?? '').toBe('');
    expect(observation.exited).toBe(true);
    expect(observation.orphanAlive).toBe(false);
    expect(observation.elapsedMs).toBeLessThan(DEADLINE_MS);
  });

  it('reaps a ruby grandchild that inherits both pipes and whose parent has already exited', async () => {
    const observation = await observeRunner({
      interpreter: 'ruby',
      entrypoint: rubyEntry,
      filename: 'main.rb',
      code: rubyInheritBoth
    });
    expectReaped(observation);
  });

  it('reaps a ruby grandchild that keeps only stderr open', async () => {
    const observation = await observeRunner({
      interpreter: 'ruby',
      entrypoint: rubyEntry,
      filename: 'main.rb',
      code: rubyHoldStderr
    });
    expectReaped(observation);
  });

  it('reaps a ruby grandchild that keeps only stdout open', async () => {
    const observation = await observeRunner({
      interpreter: 'ruby',
      entrypoint: rubyEntry,
      filename: 'main.rb',
      code: rubyHoldStdout
    });
    expectReaped(observation);
  });

  it('reaps a ruby grandchild when the direct child is still alive at the wall-clock limit', async () => {
    const observation = await observeRunner({
      interpreter: 'ruby',
      entrypoint: rubyEntry,
      filename: 'main.rb',
      code: rubyParentOutlivesTimeout
    });
    expectReaped(observation);
  });

  it('reaps a ruby process spawned with inherited standard streams', async () => {
    const observation = await observeRunner({
      interpreter: 'ruby',
      entrypoint: rubyEntry,
      filename: 'main.rb',
      code: rubySpawnedGrandchild
    });
    expectReaped(observation);
  });

  it('reaps a php grandchild started with proc_open that inherits both pipes', async () => {
    const observation = await observeRunner({
      interpreter: 'php',
      entrypoint: phpEntry,
      filename: 'main.php',
      code: phpInheritBoth
    });
    expectReaped(observation);
  });

  it('reaps a python grandchild that inherits both pipes', async () => {
    const observation = await observeRunner({
      interpreter: 'python3',
      entrypoint: pythonEntry,
      filename: 'main.py',
      code: pythonInheritBoth
    });
    expectReaped(observation);
  });
});
