#!/usr/bin/env node
/**
 * Syntax check for every source file. Uses `node --check`, so it needs no
 * third-party dependency and respects the project's ESM configuration.
 */
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';

const ROOTS = ['src', 'test'];
const EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

async function collect(dir, files) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      await collect(full, files);
    } else if (EXTENSIONS.has(path.extname(entry.name))) {
      files.push(full);
    }
  }
  return files;
}

const files = [];
for (const root of ROOTS) {
  if ((await stat(root).catch(() => null))?.isDirectory()) await collect(root, files);
}
files.sort();

let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    failed += 1;
    const detail = (result.stderr || result.stdout || '').trim();
    console.error(`FAIL ${file}\n${detail}\n`);
  }
}

console.log(`checked ${files.length} file(s), ${failed} failed`);
process.exitCode = failed ? 1 : 0;
