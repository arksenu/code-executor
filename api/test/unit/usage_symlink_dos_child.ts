/**
 * Child process for the usage.json symlink tests. It is the API process:
 * a stalled read here is the denial of service.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DockerSandbox } from '../../src/core/sandbox.js';
import { Logger } from '../../src/util/logger.js';
import type { SandboxRunSpec } from '../../src/core/types.js';

const heartbeatPath = process.env.DOS_HEARTBEAT ?? '';
const resultPath = process.env.DOS_RESULT ?? '';
const canaryPath = process.env.DOS_CANARY ?? '';
const workRoot = process.env.DOS_WORK_ROOT ?? '';
const mode = process.env.DOS_MODE ?? 'control';

if (heartbeatPath) {
  const beat = () => {
    try {
      fs.writeFileSync(heartbeatPath, String(Date.now()));
    } catch {
      // The parent may already have torn the file down.
    }
  };
  beat();
  setInterval(beat, 40);
}

function attackCode(): string {
  return `package main

import (
  "os"
  "time"
)

func main() {
  _ = os.Remove("/work/usage.json")
  if err := os.Symlink("/dev/zero", "/work/usage.json"); err != nil {
    os.Stderr.WriteString(err.Error())
    os.Exit(3)
  }
  if len(os.Args) > 1 && os.Args[1] == "exit" {
    return
  }
  time.Sleep(30 * time.Second)
}
`;
}

function controlCode(): string {
  return `package main

import "fmt"

func main() {
  fmt.Println("ok")
}
`;
}

async function main(): Promise<void> {
  let canaryLied = true;
  if (canaryPath) {
    const canaryDir = path.dirname(canaryPath);
    fs.mkdirSync(canaryDir, { recursive: true });
    try {
      fs.unlinkSync(canaryPath);
    } catch {
      // absent
    }
    fs.symlinkSync('/dev/zero', canaryPath);
    canaryLied = fs.lstatSync(canaryPath).isFile();
    fs.writeFileSync(
      `${canaryPath}.lied`,
      canaryLied ? 'yes' : 'no'
    );
  }

  const sandbox = new DockerSandbox(
    {
      workRoot,
      seccompProfile: process.env.SECCOMP_PROFILE ?? '/seccomp/default.json'
    },
    new Logger({ test: 'usage-symlink' })
  );

  const attack = mode !== 'control';
  const spec: SandboxRunSpec = {
    id: `dos${mode}`,
    language: 'go',
    code: attack ? attackCode() : controlCode(),
    args: mode === 'success' ? ['exit'] : [],
    env: {},
    workdir: path.join(workRoot, 'run'),
    limits: {
      timeout_ms: mode === 'timeout' || mode === 'race' ? 1000 : 5000,
      memory_mb: 512,
      cpu_ms: 15000,
      max_output_bytes: 1024 * 1024,
      max_artifact_bytes: 1024,
      max_artifact_files: 1
    },
    stagedFiles: []
  };

  try {
    const result = await sandbox.run(spec);
    const usage = result.usage;
    fs.writeFileSync(
      resultPath,
      JSON.stringify({
        settled: true,
        status: result.status,
        usage,
        canaryLied
      })
    );
  } catch (err) {
    fs.writeFileSync(
      resultPath,
      JSON.stringify({
        settled: true,
        error: err instanceof Error ? err.message : String(err),
        canaryLied
      })
    );
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    try {
      fs.writeFileSync(
        resultPath,
        JSON.stringify({ settled: false, error: err instanceof Error ? err.message : String(err) })
      );
    } catch {
      // ignore
    }
    process.exit(1);
  });
