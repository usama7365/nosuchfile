import contextlib
import io
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
import nosuchfile as nsf


def elf(loader=b"/lib64/ld-linux-x86-64.so.2\0"):
    head = b"\x7fELF\x02\x01\x01" + bytes(9) + struct.pack(
        "<HHIQQQIHHHHHH", 2, 62, 1, 0, 64, 0, 0, 64, 56, 1 if loader else 0, 0, 0, 0)
    if not loader:
        return head
    return head + struct.pack("<IIQQQQQQ", 3, 4, 120, 0, 0, len(loader), len(loader), 1) + loader


class Units(unittest.TestCase):
    def codes(self, data):
        return [f.code for f in nsf.check_script("x.sh", data, executed=True)]

    def test_script_problems(self):
        self.assertEqual(self.codes(b"#!/bin/sh\necho hi\n"), [])
        self.assertEqual(self.codes(b"#!/bin/sh\r\necho hi\r\n"), ["crlf"])
        self.assertEqual(self.codes(nsf.BOM + b"#!/bin/sh\n"), ["bom"])
        self.assertEqual(self.codes(b"echo hi\n"), ["no-shebang"])

    def test_interpreter(self):
        for line, want in ((b"#!/bin/bash -e\n", "/bin/bash"), (b"#! /bin/sh\r\n", "/bin/sh"),
                           (b"#!/usr/bin/env bash\n", "bash"),
                           (b"#!/usr/bin/env -S A=1 node --x\n", "node"), (b"hi", None)):
            self.assertEqual(nsf.interpreter(line), want)

    def test_elf(self):
        self.assertEqual(nsf.read_elf(elf()),
                         {"arch": "amd64", "loader": "/lib64/ld-linux-x86-64.so.2"})
        self.assertIsNone(nsf.read_elf(elf(None))["loader"])
        self.assertIsNone(nsf.read_elf(b"\x7fELF\x02\x01"))

    def test_dockerfile_parsing(self):
        stages = nsf.parse_dockerfile(
            "FROM --platform=linux/amd64 alpine:3 AS base\nRUN apk add \\\n  # note\n  bash\n"
            "FROM base\nCOPY --chmod=755 a.sh b.sh /x/\nCOPY --from=base /y /z\n"
            'ENTRYPOINT ["/x/a.sh", "go"]\nCMD run it\n')
        self.assertEqual(stages[1].image, "alpine:3")
        self.assertIn("bash", stages[1].installed)
        self.assertEqual(stages[1].copied, [["a.sh", "b.sh", "/x/"]])
        self.assertEqual(stages[1].executed, ["/x/a.sh", "run"])


class Projects(unittest.TestCase):
    def project(self, files, git=False):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        for name, data in files.items():
            path = os.path.join(folder.name, name)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "wb") as handle:
                handle.write(data)
        if git:
            for args in (["init", "-q"], ["-c", "core.autocrlf=false", "add", "."]):
                subprocess.run(["git", "-C", folder.name, *args], check=True, capture_output=True)
        return folder.name

    def codes(self, root):
        return {(f.path, f.code) for f in nsf.scan(root)}

    def image(self, base, script=b"#!/bin/bash\n", run=b""):
        return {"Dockerfile": b"FROM " + base + b"\n" + run +
                b'\nCOPY start.sh /start.sh\nENTRYPOINT ["/start.sh"]\n', "start.sh": script}

    def test_missing_interpreter(self):
        bad = {("start.sh", "missing-interpreter")}
        self.assertEqual(self.codes(self.project(self.image(b"alpine:3.20"))), bad)
        self.assertEqual(self.codes(self.project(self.image(b"scratch"))), bad)
        self.assertEqual(self.codes(self.project(self.image(b"gcr.io/distroless/base"))), bad)
        self.assertEqual(self.codes(self.project(self.image(b"debian:12"))), set())
        self.assertEqual(self.codes(self.project(
            self.image(b"alpine", run=b"RUN apk add --no-cache bash"))), set())
        self.assertEqual(self.codes(self.project(self.image(b"alpine", b"#!/bin/sh\n"))), set())

    def test_missing_loader(self):
        self.assertEqual(self.codes(self.project(self.image(b"alpine", elf()))),
                         {("start.sh", "missing-loader")})
        self.assertEqual(self.codes(self.project(self.image(b"scratch", elf(None)))), set())

    def test_nested_context(self):
        files = {"api/" + k: v for k, v in self.image(b"alpine").items()}
        self.assertEqual(self.codes(self.project(files)), {("api/start.sh", "missing-interpreter")})

    def test_context_on_another_drive(self):
        """On Windows, relpath() raises when the context and the current directory differ."""
        real = os.path.relpath

        def strict(path, start=None):
            if start is None:
                raise ValueError("path is on mount 'C:', start on mount 'D:'")
            return real(path, start)
        root = self.project(self.image(b"alpine"))
        with mock.patch("os.path.relpath", strict):
            self.assertEqual(self.codes(root), {("start.sh", "missing-interpreter")})

    def test_git_checks(self):
        root = self.project(self.image(b"debian"), git=True)
        self.assertEqual(self.codes(root), {("start.sh", "not-executable"),
                                            ("start.sh", "no-eol-rule")})
        with open(os.path.join(root, ".gitattributes"), "w") as handle:
            handle.write("*.sh text eol=lf\n")
        subprocess.run(["git", "-C", root, "update-index", "--chmod=+x", "start.sh"], check=True)
        self.assertEqual(self.codes(root), set())

    def test_fix(self):
        root = self.project(self.image(b"debian", nsf.BOM + b"#!/bin/bash\r\necho\r\n"))
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            self.assertEqual(nsf.main([root]), 1)
            self.assertEqual(nsf.main([root, "--fix"]), 0)
        with open(os.path.join(root, "start.sh"), "rb") as handle:
            self.assertEqual(handle.read(), b"#!/bin/bash\necho\n")


if __name__ == "__main__":
    unittest.main()
