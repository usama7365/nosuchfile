import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseDockerfile } from '../lib/dockerfile.js';
import { checkScript, interpreter, readElf } from '../lib/files.js';
import { scan } from '../lib/scan.js';

const BIN = fileURLToPath(new URL('../bin/nosuchfile.js', import.meta.url));
const BOM = '\uFEFF';

function elf(loader = '/lib64/ld-linux-x86-64.so.2\0') {
  const data = Buffer.alloc(120);
  data.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  data.writeUInt16LE(62, 18);
  data.writeBigUInt64LE(64n, 32);
  data.writeUInt16LE(56, 54);
  data.writeUInt16LE(loader ? 1 : 0, 56);
  data.writeUInt32LE(3, 64);
  data.writeBigUInt64LE(120n, 72);
  data.writeBigUInt64LE(BigInt(loader.length), 96);
  return Buffer.concat([data, Buffer.from(loader)]);
}

function project(t, files, { git = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'nosuchfile-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, data] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), data);
  }
  const run = (...args) => assert.equal(spawnSync('git', ['-C', root, ...args]).status, 0);
  if (git) {
    run('init', '-q');
    run('-c', 'core.autocrlf=false', 'add', '.');
  }
  return { root, git: run };
}

const image = (base, script = '#!/bin/bash\n', run = '') => ({
  Dockerfile: `FROM ${base}\n${run}\nCOPY start.sh /start.sh\nENTRYPOINT ["/start.sh"]\n`,
  'start.sh': script,
});
const codes = (root) => scan(root).map((f) => `${f.path} ${f.code}`);

test('script problems', () => {
  const check = (text) => checkScript('x.sh', Buffer.from(text), true).map((f) => f.code);
  assert.deepEqual(check('#!/bin/sh\necho hi\n'), []);
  assert.deepEqual(check('#!/bin/sh\r\necho hi\r\n'), ['crlf']);
  assert.deepEqual(check(BOM + '#!/bin/sh\n'), ['bom']);
  assert.deepEqual(check('echo hi\n'), ['no-shebang']);
});

test('interpreter', () => {
  for (const [line, want] of [['#!/bin/bash -e\n', '/bin/bash'], ['#! /bin/sh\r\n', '/bin/sh'],
    ['#!/usr/bin/env bash\n', 'bash'], ['#!/usr/bin/env -S A=1 node --x\n', 'node'],
    ['hi', null], ['#!', null]]) {
    assert.equal(interpreter(Buffer.from(line)), want);
  }
});

test('binaries', () => {
  assert.deepEqual(readElf(elf()), { arch: 'amd64', loader: '/lib64/ld-linux-x86-64.so.2' });
  assert.equal(readElf(elf('')).loader, null);
  assert.equal(readElf(Buffer.from('\x7fELF\x02\x01')), null);
  assert.equal(readElf(elf().subarray(0, 70)), null);
});

test('Dockerfile parsing', () => {
  const [, stage] = parseDockerfile(
    'FROM --platform=linux/amd64 alpine:3 AS base\nRUN apk add \\\n  # note\n  bash\n' +
    'FROM base\nCOPY --chmod=755 a.sh b.sh /x/\nCOPY --from=base /y /z\n' +
    'ENTRYPOINT ["/x/a.sh", "go"]\nCMD run it\n');
  assert.equal(stage.image, 'alpine:3');
  assert.ok(stage.installed.has('bash'));
  assert.deepEqual(stage.copied, [['a.sh', 'b.sh', '/x/']]);
  assert.deepEqual(stage.executed, ['/x/a.sh', 'run']);
});

test('interpreters the base image lacks', (t) => {
  const check = (...args) => codes(project(t, image(...args)).root);
  for (const base of ['alpine:3.20', 'node:22-alpine', 'scratch', 'gcr.io/distroless/base']) {
    assert.deepEqual(check(base), ['start.sh missing-interpreter'], base);
  }
  assert.deepEqual(check('debian:12'), []);
  assert.deepEqual(check('alpine', '#!/bin/bash\n', 'RUN apk add --no-cache bash'), []);
  assert.deepEqual(check('alpine', '#!/bin/sh\n'), []);
});

test('loaders the base image lacks', (t) => {
  assert.deepEqual(codes(project(t, image('alpine', elf())).root), ['start.sh missing-loader']);
  assert.deepEqual(codes(project(t, image('scratch', elf(''))).root), []);
  const run = (line, base = 'alpine:3.21') => codes(project(t, image(base, elf(), line)).root);
  assert.deepEqual(run('RUN apk add --no-cache gcompat'), []);
  assert.deepEqual(run('RUN apk add --no-cache libc6-compat=1.2.3-r4'), []);
  assert.deepEqual(run('RUN apk add --no-cache curl'), ['start.sh missing-loader']);
  assert.deepEqual(run('RUN apk add gcompat', 'scratch'), ['start.sh missing-loader']);
});

test('a Dockerfile in a subdirectory', (t) => {
  const files = Object.entries(image('alpine')).map(([name, data]) => [`api/${name}`, data]);
  const { root } = project(t, Object.fromEntries(files), { git: true });
  assert.deepEqual(codes(root), ['api/start.sh missing-interpreter',
    'api/start.sh not-executable', 'api/start.sh no-eol-rule']);
});

test('git mode and line ending rules', (t) => {
  const { root, git } = project(t, image('debian'), { git: true });
  assert.deepEqual(codes(root), ['start.sh not-executable', 'start.sh no-eol-rule']);
  writeFileSync(join(root, '.gitattributes'), '*.sh text eol=lf\n');
  git('update-index', '--chmod=+x', 'start.sh');
  assert.deepEqual(codes(root), []);
});

test('--fix changes line endings and nothing else', (t) => {
  const { root } = project(t, image('debian', BOM + '#!/bin/bash\r\necho "é"\r\n'));
  const run = (...args) => spawnSync(process.execPath, [BIN, root, ...args], { encoding: 'utf8' });
  const before = run();
  assert.equal(before.status, 1);
  assert.match(before.stdout, /\n2 errors, 0 warnings\n/);
  writeFileSync(join(root, 'start.sh'), '#!/bin/bash\r\necho "é"\r\n');
  assert.match(run().stdout, /\n1 error, 0 warnings\n/);
  assert.equal(run('--fix').status, 0);
  assert.equal(readFileSync(join(root, 'start.sh'), 'utf8'), '#!/bin/bash\necho "é"\n');
  assert.equal(spawnSync(process.execPath, [BIN, join(root, 'absent')]).status, 2);
});
