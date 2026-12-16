#!/usr/bin/env node
// Test stand-in for the docker binary. The real DockerSandbox builds a
// `docker run` command and then reads files the container wrote under the
// bind-mounted workdir. This script performs only that write so the API
// process can be exercised without a daemon. It is not product code.
import fs from 'node:fs';
import path from 'node:path';

const marker = process.env.ARTIFACT_MARKER;
if (!marker) {
  process.stderr.write('missing artifact marker\n');
  process.exit(1);
}

let sourceDir;
for (const arg of process.argv.slice(2)) {
  if (!arg.startsWith('type=bind,')) {
    continue;
  }
  for (const part of arg.split(',')) {
    if (part.startsWith('src=')) {
      sourceDir = part.slice('src='.length);
    }
  }
}

if (!sourceDir) {
  process.stderr.write('bind mount source not found\n');
  process.exit(1);
}

const outputDir = path.join(sourceDir, 'outputs');
fs.mkdirSync(outputDir, { recursive: true });
fs.writeFileSync(path.join(outputDir, 'output.txt'), marker);
process.exit(0);
