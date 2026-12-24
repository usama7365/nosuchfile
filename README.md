# nosuchfile

[![CI](https://github.com/usama7365/nosuchfile/actions/workflows/ci.yml/badge.svg)](https://github.com/usama7365/nosuchfile/actions/workflows/ci.yml)
![Python 3.9+](https://img.shields.io/badge/python-3.9%2B-blue)
![No dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
[![MIT](https://img.shields.io/badge/license-MIT-lightgrey)](https://github.com/usama7365/nosuchfile/blob/main/LICENSE)

**The file is right there. Docker says it is not:**

```
exec /entrypoint.sh: no such file or directory
```

nosuchfile tells you why, before you build.

```console
$ nosuchfile
entrypoint.sh: error [crlf]
  the file has Windows (CRLF) line endings
  -> Run with --fix, and add `*.sh text eol=lf` to .gitattributes.
entrypoint.sh: error [missing-interpreter]
  it needs /bin/bash, but Alpine does not include bash (FROM alpine:3.20)
  -> Install it in the image, or use `#!/bin/sh` if the script allows.

2 errors, 0 warnings
```

## The problem

Linux gives the same error when the *interpreter* of a script is missing as when the script itself
is missing. So the message names a file that exists, and hides the real cause:

- The script was checked out on Windows with CRLF endings. The kernel looks for `/bin/sh\r`.
- The script starts with `#!/bin/bash`, and the image is Alpine, which has no bash.
- The binary is linked against glibc, and the image is Alpine or `scratch`.

A clean clone on Windows is enough to trigger the first one, so it often hits the users of a project
and not its authors: [anthropics/claude-quickstarts#196](https://github.com/anthropics/claude-quickstarts/issues/196), [mem0ai/mem0#2690](https://github.com/mem0ai/mem0/issues/2690),
[aws/graph-explorer#198](https://github.com/aws/graph-explorer/issues/198), [docker/compose#4039](https://github.com/docker/compose/issues/4039).

## Install

```sh
pipx install git+https://github.com/usama7365/nosuchfile
```

or run it once without installing:

```sh
uvx --from git+https://github.com/usama7365/nosuchfile nosuchfile
```

It needs Python 3.9 or newer and has no dependencies.

## Use

```sh
nosuchfile                 # scan the current directory and its Dockerfiles
nosuchfile --fix           # convert CRLF to LF and remove byte order marks
nosuchfile entrypoint.sh   # check one script
```

`--json` prints machine-readable output. Exit codes: `0` no errors, `1` errors, `2` could not run.

## What it finds

| Code | Error you would see | Cause |
| --- | --- | --- |
| `crlf` | no such file or directory | Windows line endings |
| `missing-interpreter` | no such file or directory | the image has no such shell |
| `missing-loader` | no such file or directory | a glibc binary on Alpine or `scratch` |
| `bom` | exec format error | a byte order mark before `#!` |
| `no-shebang` | exec format error | no `#!` line in an entrypoint |
| `not-executable` | permission denied | git has the file as mode 644 |
| `no-eol-rule` (warning) | | git on Windows may check it out as CRLF |

### Prevent it for good

Add this to `.gitattributes`, so Windows clones keep LF endings:

```
*.sh text eol=lf
```

## How it is tested

CI builds real images with these faults, confirms that `docker run` fails, and confirms that the
repaired one starts.

## Limits

- It never runs or pulls an image. Missing interpreters are only reported where the base image is
  certain: plain Alpine, `scratch` and distroless.
- Build arguments in `FROM` or `COPY` are not expanded.
- `--fix` changes line endings and byte order marks only. It does not edit Dockerfiles.

## Development

```sh
python -m unittest discover -s tests
```

Bug reports with a small reproducing file are very welcome.

## License

[MIT](https://github.com/usama7365/nosuchfile/blob/main/LICENSE)
