import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, normalize, relative, resolve } from 'node:path';
import { isAlpine, lacks, parseDockerfile } from './dockerfile.js';
import { checkScript, finding, interpreter, readElf } from './files.js';

const SKIPPED = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'vendor', '.tox']);
// Alpine packages that put a glibc loader where binaries look for it.
const GLIBC_COMPAT = ['gcompat', 'libc6-compat'];
const SHELL = /\.(sh|bash)$/;
const slashes = (path) => path.replaceAll('\\', '/');
const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const last = (path) => path.split('/').pop();

function git(root, ...args) {
  const done = spawnSync('git', ['-C', root, ...args],
    { encoding: 'utf8', maxBuffer: 1 << 28, windowsHide: true });
  return done.status === 0 ? done.stdout : null;
}

function* walk(root, folder = '') {
  const items = readdirSync(join(root, folder), { withFileTypes: true });
  for (const item of items.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const name = folder ? `${folder}/${item.name}` : item.name;
    if (item.isDirectory()) {
      if (!SKIPPED.has(item.name)) yield* walk(root, name);
    } else if (isFile(join(root, name))) yield name;
  }
}

function listFiles(root) {
  const listing = git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard');
  if (listing === null) return [...walk(root)];
  const names = new Set(listing.split('\0').filter(Boolean));
  return [...names].sort().filter((name) => isFile(join(root, name)));
}

function isDockerfile(name) {
  const base = basename(name).toLowerCase();
  return /^(dockerfile|containerfile)$/.test(base) || base.startsWith('dockerfile.')
    || base.endsWith('.dockerfile');
}

/** Files of the build context that a stage copies in and then runs. */
function* entrypoints(stage) {
  const runs = new Set(stage.executed.map(last));
  for (const parts of stage.copied) {
    const target = last(parts.at(-1));
    for (const source of parts.slice(0, -1)) {
      if (runs.has(target) || runs.has(last(source))) yield source.replace(/^\/+/, '');
    }
  }
}

function checkImage(stage, context) {
  const found = [];
  for (const source of entrypoints(stage)) {
    const path = normalize(join(context, source));
    if (!isFile(path)) continue;
    const data = readFileSync(path);
    const elf = readElf(data);
    if (elf) {
      const { loader } = elf;
      if (loader && (stage.image.toLowerCase() === 'scratch'
        || (isAlpine(stage.image) && !loader.includes('musl')
          && !GLIBC_COMPAT.some((name) => stage.installed.has(name))))) {
        found.push({
          path, level: 'error', code: 'missing-loader',
          message: `it is linked against ${loader}, which ${stage.image} does not have`,
          fix: 'Build it statically (Go: CGO_ENABLED=0) or use a glibc base image.',
        });
      }
      continue;
    }
    found.push(...checkScript(path, data, true));
    const program = interpreter(data);
    const why = program && lacks(stage, program);
    if (why) {
      found.push({
        path, level: 'error', code: 'missing-interpreter',
        message: `it needs ${program}, but ${why} (FROM ${stage.image})`,
        fix: stage.image === 'scratch' ? 'Use a base image that has a shell.'
          : 'Install it in the image, or use `#!/bin/sh` if the script allows.',
      });
    }
  }
  return found;
}

/** Read a file only when it looks like a script. */
function readScript(path) {
  const head = Buffer.alloc(5);
  const handle = openSync(path, 'r');
  try {
    readSync(handle, head, 0, 5, 0);
  } finally {
    closeSync(handle);
  }
  const script = SHELL.test(path) || /^(\xef\xbb\xbf)?#!/.test(head.toString('latin1'));
  return script ? readFileSync(path) : null;
}

/** Scan a build context. Paths in the result are relative to it. */
export function scan(root) {
  const found = [];
  const scripts = [];
  const executed = new Set();
  let chmod = false;
  for (const name of listFiles(root)) {
    const path = join(root, name);
    if (isDockerfile(name)) {
      const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
      chmod ||= /--chmod=|chmod\s/.test(text);
      // The context is usually the project root or the Dockerfile's own directory.
      const contexts = new Set([resolve(root), resolve(dirname(path))]);
      for (const stage of parseDockerfile(text)) {
        for (const context of contexts) {
          found.push(...checkImage(stage, context)
            .map((item) => ({ ...item, path: slashes(relative(root, item.path)) })));
          for (const source of entrypoints(stage)) {
            executed.add(slashes(relative(root, join(context, source))));
          }
        }
      }
      continue;
    }
    const data = readScript(path);
    if (!data) continue;
    scripts.push(name);
    found.push(...checkScript(name, data));
  }
  found.push(...checkGit(root, scripts, executed, chmod));
  const unique = new Map(found.map((item) => [`${item.path}\n${item.code}`, item]));
  const order = (item) => `${item.level}\n${item.path}\n${item.code}`;
  return [...unique.values()].sort((a, b) => (order(a) < order(b) ? -1 : 1));
}

function checkGit(root, scripts, executed, chmod) {
  const modes = new Map((git(root, 'ls-files', '-s', '-z') ?? '').split('\0')
    .filter((line) => line.includes('\t'))
    .map((line) => [line.slice(line.indexOf('\t') + 1), line.slice(0, 6)]));
  if (!modes.size || !scripts.length) return [];
  const found = scripts
    .filter((name) => !chmod && executed.has(name) && modes.get(name) === '100644')
    .map((name) => finding(name, 'not-executable'));
  const safe = new Set();
  for (let i = 0; i < scripts.length; i += 200) { // Keep the command line short enough.
    const reply = git(root, 'check-attr', '-z', 'eol', 'text', '--', ...scripts.slice(i, i + 200));
    const fields = (reply ?? '').split('\0');
    for (let at = 0; at + 2 < fields.length; at += 3) {
      const rule = `${fields[at + 1]}=${fields[at + 2]}`;
      if (rule === 'eol=lf' || rule === 'text=unset') safe.add(fields[at]);
    }
  }
  for (const name of scripts) {
    if ((SHELL.test(name) || executed.has(name)) && !safe.has(name)) {
      found.push(finding(name, 'no-eol-rule', 'warning'));
    }
  }
  return found;
}
