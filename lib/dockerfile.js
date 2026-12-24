/** Join continued lines and drop comments. */
function instructions(text) {
  const lines = [];
  let buffer = '';
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trimStart().startsWith('#')) continue;
    if (raw.trimEnd().endsWith('\\')) {
      buffer += raw.trimEnd().slice(0, -1) + ' ';
      continue;
    }
    lines.push((buffer + raw).trim());
    buffer = '';
  }
  if (buffer) lines.push(buffer.trim());
  return lines;
}

const parseArray = (text) => {
  try {
    const value = JSON.parse(text);
    return Array.isArray(value) ? value.map(String) : null;
  } catch {
    return null;
  }
};

/**
 * The stages of a Dockerfile:
 * image      base image, followed through `FROM earlier-stage`
 * installed  every word used in RUN lines, so `apk add bash` counts
 * copied     COPY/ADD from the build context: [...sources, destination]
 * executed   programs named by ENTRYPOINT and CMD
 */
export function parseDockerfile(text) {
  const stages = [];
  const named = new Map();
  for (const line of instructions(text)) {
    const [, word = '', tail = ''] = /^(\S*)\s*([^]*)$/.exec(line);
    const stage = stages.at(-1);
    let rest = tail;
    switch (word.toUpperCase()) {
      case 'FROM': {
        const parts = rest.split(/\s+/).filter((part) => part && !part.startsWith('--'));
        if (!parts.length) break;
        const base = named.get(parts[0].toLowerCase());
        const next = {
          image: base?.image ?? parts[0],
          installed: new Set(base?.installed),
          copied: [...(base?.copied ?? [])],
          executed: [],
        };
        stages.push(next);
        if (parts[1]?.toUpperCase() === 'AS' && parts[2]) named.set(parts[2].toLowerCase(), next);
        break;
      }
      case 'RUN':
        for (const used of rest.match(/[\w./+-]+/g) ?? []) stage?.installed.add(used);
        break;
      case 'COPY':
      case 'ADD': {
        const flags = /^(?:--\S+\s+)*/.exec(rest)[0];
        if (flags.includes('--from')) break;
        rest = rest.slice(flags.length);
        const parts = rest.startsWith('[') ? parseArray(rest) : rest.split(/\s+/);
        if (parts?.length >= 2) stage?.copied.push(parts);
        break;
      }
      case 'ENTRYPOINT':
      case 'CMD': {
        const program = rest.startsWith('[') ? parseArray(rest)?.[0] : rest.split(/\s+/)[0];
        if (program) stage?.executed.push(program);
        break;
      }
    }
  }
  return stages;
}

export const isAlpine = (image) => image.toLowerCase().split(/[:@]/)[0] === 'alpine';

/** Why `program` is absent from the stage's base image, when that is certain. */
export function lacks(stage, program) {
  const name = program.split('/').pop();
  const image = stage.image.toLowerCase();
  const tag = image.split('/').pop().split('@')[0].split(':')[1] ?? '';
  if (stage.installed.has(name) || stage.installed.has(program)) return null;
  if (image === 'scratch') return '`scratch` contains no programs at all';
  if (image.includes('distroless') && !image.includes('debug') && /^(ba|a)?sh$/.test(name)) {
    return 'distroless images have no shell';
  }
  if ((isAlpine(image.split('/').pop()) || tag.includes('alpine')) && name === 'bash') {
    return 'Alpine does not include bash';
  }
  return null;
}
