"""nosuchfile: explain `exec /entrypoint.sh: no such file or directory` when the file is there."""
from __future__ import annotations

import argparse
import json
import os
import re
import struct
import subprocess
import sys
from typing import Dict, Iterator, List, NamedTuple, Optional, Set

__version__ = "0.1.0"
BOM = b"\xef\xbb\xbf"
SKIP_DIRS = {".git", "node_modules", ".venv", "venv", "__pycache__", "vendor", ".tox"}
SCRIPT_SUFFIXES = (".sh", ".bash")


class Finding(NamedTuple):
    path: str
    level: str  # "error" or "warning"
    code: str
    message: str
    fix: str


ADVICE = {
    "crlf": ("the file has Windows (CRLF) line endings",
             "Run with --fix, and add `*.sh text eol=lf` to .gitattributes."),
    "bom": ("a UTF-8 byte order mark hides the #! line from the kernel", "Run with --fix."),
    "no-shebang": ("no #! line, so running it directly gives `exec format error`",
                   "Add `#!/bin/sh` as the first line."),
    "not-executable": ("git does not mark it executable, so running it gives `permission denied`",
                       "Run `git update-index --chmod=+x %s`."),
    "no-eol-rule": ("nothing stops git on Windows from checking this out with CRLF",
                    "Add `*.sh text eol=lf` to .gitattributes."),
}


def _finding(path: str, code: str, level: str = "error") -> Finding:
    message, fix = ADVICE[code]
    return Finding(path, level, code, message, fix % path if "%s" in fix else fix)


# ------------------------------------------------------------------ one file
def interpreter(data: bytes) -> Optional[str]:
    """The program a script asks for: /bin/bash, or bash for `/usr/bin/env bash`."""
    first = data[len(BOM):] if data.startswith(BOM) else data
    if not first.startswith(b"#!"):
        return None
    words = first[2:].split(b"\n", 1)[0].decode("utf-8", "replace").split()
    if not words:
        return None
    if words[0].endswith("/env"):
        rest = [w for w in words[1:] if not w.startswith("-") and "=" not in w]
        return rest[0] if rest else None
    return words[0]


def check_script(path: str, data: bytes, executed: bool = False) -> List[Finding]:
    found = []
    if data.startswith(BOM):
        found.append(_finding(path, "bom"))
    if b"\r\n" in data:
        found.append(_finding(path, "crlf"))
    if executed and interpreter(data) is None:
        found.append(_finding(path, "no-shebang"))
    return found


_ARCH = {62: "amd64", 183: "arm64", 40: "arm", 3: "386", 243: "riscv64", 21: "ppc64le", 22: "s390x"}


def read_elf(data: bytes) -> Optional[Dict[str, Optional[str]]]:
    """Architecture and dynamic loader of a Linux binary."""
    if data[:4] != b"\x7fELF":
        return None
    order = "<" if data[5:6] == b"\x01" else ">"
    try:
        machine = struct.unpack_from(order + "H", data, 18)[0]
        wide = data[4] == 2
        start = struct.unpack_from(order + ("Q" if wide else "I"), data, 32 if wide else 28)[0]
        size, count = struct.unpack_from(order + "HH", data, 54 if wide else 42)
        loader = None
        for i in range(count):
            at = start + i * size
            if struct.unpack_from(order + "I", data, at)[0] == 3:  # PT_INTERP
                if wide:
                    offset = struct.unpack_from(order + "Q", data, at + 8)[0]
                    length = struct.unpack_from(order + "Q", data, at + 32)[0]
                else:
                    offset = struct.unpack_from(order + "I", data, at + 4)[0]
                    length = struct.unpack_from(order + "I", data, at + 16)[0]
                loader = data[offset:offset + length].rstrip(b"\0").decode("utf-8", "replace")
    except struct.error:
        return None
    return {"arch": _ARCH.get(machine, "machine-%d" % machine), "loader": loader}


def fix_bytes(data: bytes) -> bytes:
    return (data[len(BOM):] if data.startswith(BOM) else data).replace(b"\r\n", b"\n")


# ---------------------------------------------------------------- Dockerfile
class Stage(NamedTuple):
    image: str
    installed: Set[str]  # every word used in RUN lines, so `apk add bash` counts
    copied: List[List[str]]  # COPY/ADD from the build context: sources + [destination]
    executed: List[str]  # programs named by ENTRYPOINT and CMD


def parse_dockerfile(text: str) -> List[Stage]:
    lines, buffer = [], ""
    for raw in text.splitlines():
        if raw.lstrip().startswith("#"):
            continue
        if raw.rstrip().endswith("\\"):
            buffer += raw.rstrip()[:-1] + " "
            continue
        lines.append((buffer + raw).strip())
        buffer = ""
    if buffer:
        lines.append(buffer.strip())
    stages: List[Stage] = []
    named: Dict[str, Stage] = {}
    for line in lines:
        word, _, rest = line.partition(" ")
        word, rest = word.upper(), rest.strip()
        if word == "FROM":
            parts = [p for p in rest.split() if not p.startswith("--")]
            if not parts:
                continue
            base = named.get(parts[0].lower())
            stage = Stage(base.image if base else parts[0], set(base.installed) if base else set(),
                          list(base.copied) if base else [], [])
            stages.append(stage)
            if len(parts) >= 3 and parts[1].upper() == "AS":
                named[parts[2].lower()] = stage
        elif not stages:
            continue
        elif word == "RUN":
            stages[-1].installed.update(re.findall(r"[\w./+-]+", rest))
        elif word in ("COPY", "ADD"):
            flags = re.findall(r"--\S+", rest)
            if any(f.startswith("--from") for f in flags):
                continue
            rest = re.sub(r"^(--\S+\s+)+", "", rest)
            try:
                parts = json.loads(rest) if rest.startswith("[") else rest.split()
            except ValueError:
                continue
            if len(parts) >= 2:
                stages[-1].copied.append(parts)
        elif word in ("ENTRYPOINT", "CMD"):
            if rest.startswith("["):
                try:
                    program = (json.loads(rest) or [""])[0]
                except ValueError:
                    continue
                stages[-1].executed.append(program)
            elif rest:
                stages[-1].executed.append(rest.split()[0])
    return stages


def _lacks(stage: Stage, program: str) -> Optional[str]:
    """Why `program` is absent from the stage's base image, when that is certain."""
    name = program.rsplit("/", 1)[-1]
    image = stage.image.lower()
    base = image.rsplit("/", 1)[-1].split("@")[0]
    if name in stage.installed or program in stage.installed:
        return None
    if image == "scratch":
        return "`scratch` contains no programs at all"
    if "distroless" in image and "debug" not in image and name in ("sh", "bash", "ash"):
        return "distroless images have no shell"
    alpine = base.split(":")[0] == "alpine" or "alpine" in base.partition(":")[2]
    # Official images on Alpine may bring their own bash, so only plain Alpine is certain.
    if alpine and name == "bash":
        return "Alpine does not include bash"
    return None


def check_dockerfile(path: str, context: str) -> List[Finding]:
    with open(path, encoding="utf-8-sig", errors="replace") as handle:
        stages = parse_dockerfile(handle.read())
    found: List[Finding] = []
    for stage in stages:
        runs = {p.rsplit("/", 1)[-1] for p in stage.executed}
        for parts in stage.copied:
            for source in parts[:-1]:
                local = os.path.normpath(os.path.join(context, source.lstrip("/")))
                if not os.path.isfile(local):
                    continue
                target = parts[-1].rsplit("/", 1)[-1] or os.path.basename(local)
                if target not in runs and os.path.basename(local) not in runs:
                    continue
                with open(local, "rb") as handle:
                    data = handle.read()
                name = local  # scan() makes it relative to the context
                elf = read_elf(data)
                if elf:
                    loader = elf["loader"] or ""
                    base = stage.image.lower()
                    if loader and (base == "scratch" or
                                   (base.split(":")[0] == "alpine" and "musl" not in loader)):
                        found.append(Finding(
                            name, "error", "missing-loader",
                            "it is linked against %s, which %s does not have" % (loader, stage.image),
                            "Build it statically (Go: CGO_ENABLED=0) or use a glibc base image."))
                    continue
                found += check_script(name, data, executed=True)
                program = interpreter(data)
                why = _lacks(stage, program) if program else None
                if why:
                    found.append(Finding(
                        name, "error", "missing-interpreter",
                        "it needs %s, but %s (FROM %s)" % (program, why, stage.image),
                        "Install it in the image, or use `#!/bin/sh` if the script allows."
                        if stage.image != "scratch" else "Use a base image that has a shell."))
    return found


# ----------------------------------------------------------------- directory
def _git(root: str, *args: str) -> Optional[str]:
    try:
        done = subprocess.run(["git", "-C", root, *args], capture_output=True)
    except OSError:
        return None
    return done.stdout.decode("utf-8", "replace") if done.returncode == 0 else None


def _files(root: str) -> Iterator[str]:
    listing = _git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
    if listing is not None:
        for name in sorted(set(filter(None, listing.split("\0")))):
            if os.path.isfile(os.path.join(root, name)):
                yield name
        return
    for folder, dirs, names in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
        for name in sorted(names):
            yield os.path.relpath(os.path.join(folder, name), root).replace("\\", "/")


def _is_dockerfile(name: str) -> bool:
    base = os.path.basename(name).lower()
    return base in ("dockerfile", "containerfile") or base.startswith("dockerfile.") \
        or base.endswith(".dockerfile")


def scan(root: str) -> List[Finding]:
    found: List[Finding] = []
    scripts: List[str] = []
    for name in _files(root):
        full = os.path.join(root, name)
        if _is_dockerfile(name):
            shown = check_dockerfile(full, root)
            nested = os.path.dirname(full)
            if os.path.abspath(nested) != os.path.abspath(root):
                shown += check_dockerfile(full, nested)
            found += [f._replace(path=os.path.relpath(f.path, root).replace("\\", "/"))
                      for f in shown]
            continue
        with open(full, "rb") as handle:
            head = handle.read(5)
            if not (head.startswith((b"#!", BOM + b"#!")) or name.endswith(SCRIPT_SUFFIXES)):
                continue
            data = head + handle.read()
        scripts.append(name)
        found += check_script(name, data)
    modes = {}
    for line in (_git(root, "ls-files", "-s", "-z") or "").split("\0"):
        if "\t" in line:
            meta, name = line.split("\t", 1)
            modes[name] = meta.split()[0]
    executed = {f.path for f in found if f.code == "missing-interpreter"} | _entrypoints(root)
    for name in scripts:
        if name in executed and modes.get(name) == "100644" and not _chmodded(root, name):
            found.append(_finding(name, "not-executable"))
    if modes and scripts:
        reply = _git(root, "check-attr", "-z", "eol", "text", "--", *scripts) or ""
        fields = reply.split("\0")
        safe = {fields[i] for i in range(0, len(fields) - 2, 3)
                if (fields[i + 1], fields[i + 2]) in (("eol", "lf"), ("text", "unset"))}
        for name in scripts:
            if name.endswith(SCRIPT_SUFFIXES) or name in executed:
                if name not in safe:
                    found.append(_finding(name, "no-eol-rule", "warning"))
    unique = {(f.path, f.code): f for f in reversed(found)}
    return sorted(unique.values(), key=lambda f: (f.level, f.path, f.code))


def _dockerfiles(root: str) -> Iterator[str]:
    for name in _files(root):
        if _is_dockerfile(name):
            with open(os.path.join(root, name), encoding="utf-8-sig", errors="replace") as handle:
                yield handle.read()


def _entrypoints(root: str) -> Set[str]:
    """Context files that some image runs directly."""
    result = set()
    for text in _dockerfiles(root):
        for stage in parse_dockerfile(text):
            runs = {p.rsplit("/", 1)[-1] for p in stage.executed}
            for parts in stage.copied:
                for source in parts[:-1]:
                    name = os.path.normpath(source.lstrip("/")).replace("\\", "/")
                    target = parts[-1].rsplit("/", 1)[-1]
                    if os.path.basename(name) in runs or target in runs:
                        result.add(name)
    return result


def _chmodded(root: str, name: str) -> bool:
    return any(re.search(r"--chmod=|chmod\s", text) for text in _dockerfiles(root))


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="nosuchfile",
        description="Find what makes containers fail with `exec ...: no such file or directory`, "
                    "`exec format error` or `permission denied`.",
        epilog="Exit codes: 0 no errors, 1 errors found, 2 could not run.",
    )
    parser.add_argument("path", nargs="?", default=".",
                        help="build context to scan, or a single script (default: .)")
    parser.add_argument("--fix", action="store_true", help="convert CRLF to LF and remove BOMs")
    parser.add_argument("--json", action="store_true", help="print machine-readable output")
    parser.add_argument("--version", action="version", version="%(prog)s " + __version__)
    args = parser.parse_args(argv)
    if not os.path.exists(args.path):
        print("nosuchfile: no such file or directory (really): %s" % args.path, file=sys.stderr)
        return 2
    single = os.path.isfile(args.path)

    def look() -> List[Finding]:
        if single:
            with open(args.path, "rb") as handle:
                return check_script(args.path, handle.read(), executed=True)
        return scan(args.path)

    found = look()
    if args.fix:
        for path in sorted({f.path for f in found if f.code in ("crlf", "bom")}):
            full = path if single else os.path.join(args.path, path)
            with open(full, "rb") as handle:
                data = handle.read()
            with open(full, "wb") as handle:
                handle.write(fix_bytes(data))
            print("fixed %s" % path, file=sys.stderr)
        found = look()
    errors = sum(f.level == "error" for f in found)
    if args.json:
        print(json.dumps([f._asdict() for f in found], indent=2))
    elif not found:
        print("ok: nothing here should stop a container from starting")
    else:
        for f in found:
            print("%s: %s [%s]\n  %s\n  -> %s" % (f.path, f.level, f.code, f.message, f.fix))
        print("\n%d errors, %d warnings" % (errors, len(found) - errors))
    return int(errors > 0)


if __name__ == "__main__":
    sys.exit(main())
