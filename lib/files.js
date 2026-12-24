const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const ARCH = {
  62: 'amd64', 183: 'arm64', 40: 'arm', 3: '386', 243: 'riscv64', 21: 'ppc64le', 22: 's390x',
};
const ADVICE = {
  crlf: ['the file has Windows (CRLF) line endings',
    'Run with --fix, and add `*.sh text eol=lf` to .gitattributes.'],
  bom: ['a UTF-8 byte order mark hides the #! line from the kernel', 'Run with --fix.'],
  'no-shebang': ['no #! line, so running it directly gives `exec format error`',
    'Add `#!/bin/sh` as the first line.'],
  'not-executable': ['git does not mark it executable, so running it gives `permission denied`',
    'Run `git update-index --chmod=+x FILE`.'],
  'no-eol-rule': ['nothing stops git on Windows from checking this out with CRLF',
    'Add `*.sh text eol=lf` to .gitattributes.'],
};

export function finding(path, code, level = 'error') {
  const [message, fix] = ADVICE[code];
  return { path, level, code, message, fix: fix.replace('FILE', path) };
}

const hasBom = (data) => data.subarray(0, 3).equals(BOM);
const withoutBom = (data) => (hasBom(data) ? data.subarray(3) : data);

/** The program a script asks for: /bin/bash, or bash for `/usr/bin/env bash`. */
export function interpreter(data) {
  const first = withoutBom(data);
  const end = first.indexOf(10);
  const line = first.toString('utf8', 0, end < 0 ? first.length : end);
  if (!line.startsWith('#!')) return null;
  const words = line.slice(2).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  if (!words[0].endsWith('/env')) return words[0];
  return words.slice(1).find((word) => !word.startsWith('-') && !word.includes('=')) ?? null;
}

export function checkScript(path, data, executed = false) {
  const found = [];
  if (hasBom(data)) found.push(finding(path, 'bom'));
  if (data.includes('\r\n')) found.push(finding(path, 'crlf'));
  if (executed && interpreter(data) === null) found.push(finding(path, 'no-shebang'));
  return found;
}

/** Remove a byte order mark and turn CRLF into LF, leaving every other byte alone. */
export function fixBytes(data) {
  return Buffer.from(withoutBom(data).toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
}

/** Architecture and dynamic loader of a Linux binary, or null for any other file. */
export function readElf(data) {
  if (data.length < 20 || data.readUInt32BE(0) !== 0x7f454c46) return null;
  const wide = data[4] === 2;
  const little = data[5] === 1;
  const u16 = (at) => (little ? data.readUInt16LE(at) : data.readUInt16BE(at));
  const u32 = (at) => (little ? data.readUInt32LE(at) : data.readUInt32BE(at));
  const word = (at) => {
    if (!wide) return u32(at);
    return Number(little ? data.readBigUInt64LE(at) : data.readBigUInt64BE(at));
  };
  try {
    const machine = u16(18);
    const start = word(wide ? 32 : 28);
    const size = u16(wide ? 54 : 42);
    const count = u16(wide ? 56 : 44);
    let loader = null;
    for (let i = 0; i < count; i++) {
      const at = start + i * size;
      if (u32(at) !== 3) continue; // PT_INTERP
      const offset = word(at + (wide ? 8 : 4));
      loader = data.toString('utf8', offset, offset + word(at + (wide ? 32 : 16)))
        .replace(/\0+$/, '');
    }
    return { arch: ARCH[machine] ?? `machine-${machine}`, loader };
  } catch {
    return null;
  }
}
