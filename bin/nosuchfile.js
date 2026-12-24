#!/usr/bin/env node
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { checkScript, fixBytes } from '../lib/files.js';
import { scan } from '../lib/scan.js';

const HELP = `Usage: nosuchfile [path] [options]

Find what makes containers fail with "exec ...: no such file or directory",
"exec format error" or "permission denied".

  path         build context to scan, or a single script (default: .)
  --fix        convert CRLF to LF and remove byte order marks
  --json       print machine-readable output
  --version    print the version
  --help       print this help

Exit codes: 0 no errors, 1 errors found, 2 could not run.`;

function main() {
  const { values: options, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      fix: { type: 'boolean' },
      json: { type: 'boolean' },
      version: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (options.help) {
    console.log(HELP);
    return 0;
  }
  if (options.version) {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
    console.log(`nosuchfile ${version}`);
    return 0;
  }
  const path = positionals[0] ?? '.';
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info) {
    console.error(`nosuchfile: no such file or directory (really): ${path}`);
    return 2;
  }
  const single = info.isFile();
  const look = () => (single ? checkScript(path, readFileSync(path), true) : scan(path));
  let found = look();
  if (options.fix) {
    const broken = found.filter((f) => f.code === 'crlf' || f.code === 'bom').map((f) => f.path);
    for (const name of new Set(broken)) {
      const file = single ? name : join(path, name);
      writeFileSync(file, fixBytes(readFileSync(file)));
      console.error(`fixed ${name}`);
    }
    found = look();
  }
  const errors = found.filter((f) => f.level === 'error').length;
  if (options.json) console.log(JSON.stringify(found, null, 2));
  else if (!found.length) console.log('ok: nothing here should stop a container from starting');
  else {
    for (const f of found) {
      console.log(`${f.path}: ${f.level} [${f.code}]\n  ${f.message}\n  -> ${f.fix}`);
    }
    const say = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
    console.log(`\n${say(errors, 'error')}, ${say(found.length - errors, 'warning')}`);
  }
  return errors ? 1 : 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(error.code?.startsWith?.('ERR_PARSE_ARGS') ? `nosuchfile: ${error.message}` : error);
  process.exitCode = 2;
}
