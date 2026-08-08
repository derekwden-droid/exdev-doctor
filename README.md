# exdev-doctor

[![CI](https://github.com/derekwden-droid/exdev-doctor/actions/workflows/ci.yml/badge.svg)](https://github.com/derekwden-droid/exdev-doctor/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/exdev-doctor.svg)](https://www.npmjs.com/package/exdev-doctor)
[![node](https://img.shields.io/node/v/exdev-doctor.svg)](https://nodejs.org)
[![zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](#zero-dependencies)

Find out which parts of your JavaScript toolchain will fail with
`EXDEV: cross-device link not permitted` — before they do.

```
npx exdev-doctor
```

`rename()` cannot move a file across a filesystem boundary. Every package manager
and bundler relies on rename: npm unpacks into its cache and moves the result into
`node_modules`, bundlers write to a temp file and move it into place, pnpm hard-links
out of its store. Put your project on one volume and your caches on another and those
moves stop working — or silently degrade into full file copies.

`exdev-doctor` finds the directory pairs where that happens, tells you what breaks,
and gives you the command that fixes it.

---

## Probe, don't infer

This is the interesting part, and it is the whole design.

The obvious way to answer "are these two directories on the same volume?" is to compare
drive letters, or to compare `fs.statSync(dir).dev`. Both are **proxies**. The question
you actually care about is not "are these the same device" — it is *"will `rename()`
from A to B succeed, right now, as this user, on this filesystem?"*

So `exdev-doctor` answers that question directly: it writes a tiny file in A, calls
`fs.renameSync()` to move it into B, records exactly what the kernel said, and deletes
it in a `finally`. No heuristics.

Here is why it matters. Below, `B` is a directory whose path begins with `C:\` but whose
contents live on `F:` — an ordinary NTFS junction, the kind `pnpm` and countless setup
scripts create. All three methods were run against the same pair on the same machine:

```
A = C:\Users\123\Projects\exdev-doctor
B = C:\Users\123\Projects\exdev-doctor\demo-junction

naive: path.parse(A).root === path.parse(B).root  -> true  ( C:\ vs C:\ )
stat:  statSync(A).dev === statSync(B).dev        -> false ( 977516302 vs 3634124450 )
probe: fs.renameSync(A -> B)                      -> EXDEV
```

The drive-letter check — the one most implementations reach for — confidently reports
"same volume, you're fine." The rename fails anyway.

`stat().dev` is the better proxy and it gets this case right, which is why `--no-probe`
uses it rather than comparing paths. But it is still answering a different question:

- **It cannot see permissions.** A read-only or ACL-locked cache directory breaks your
  install just as thoroughly as a volume boundary, and has an identical device number.
  The probe reports that separately as `UNWRITABLE`.
- **It sometimes has no answer.** `st_dev` is the volume serial number on Windows, and
  libuv cannot always obtain one — network paths and some filesystem filter drivers
  report `0`. `--no-probe` reports `UNKNOWN` there rather than guessing "same". A probe
  always has an answer, because it just performs the operation.
- **`st_dev` is not the kernel's rename criterion.** It correlates with it. Correlation
  is what you settle for when you can't run the experiment — and here, you can.

### What does probing cost?

Almost nothing, which is the point. Measured on the machine above, over 20 runs:

| | time |
|---|---|
| probe mode, excluding subprocesses | 34.6 ms |
| infer mode (`--no-probe`), excluding subprocesses | 6.7 ms |
| **cost of probing instead of inferring** | **~28 ms** |
| full run, including the `npm config get` subprocesses | 1.7 – 2.8 s |

Probing is on the order of 1–2% of the runtime. Shelling out to find where npm keeps its
cache costs more than **fifty times** what probing every pair costs. `--no-probe` exists
because a diagnostic tool should own its own fast path, but it buys you ~28 ms and a
worse answer. Use the default.

---

## Real output

### A healthy machine

Everything on one volume — the common case, and it exits `0`:

```
exdev-doctor  probe mode  |  win32  |  node v24.18.0  |  1725ms

COMPONENT          RESULT  DEVICE  PATH
project root       -       C:      C:\Users\123\Projects\exdev-doctor
temp dir           OK      C:      C:\Users\123\AppData\Local\Temp (os.tmpdir(), %TEMP%, %TMP%)
npm cache          OK      C:      C:\Users\123\AppData\Local\npm-cache (npm config get cache)
npm global prefix  OK      C:      C:\Users\123\AppData\Roaming\npm (npm config get prefix; does not exist yet; probed C:\Users\123\AppData\Roaming)
APPDATA            OK      C:      C:\Users\123\AppData\Roaming (%APPDATA%)
LOCALAPPDATA       OK      C:      C:\Users\123\AppData\Local (%LOCALAPPDATA%)

No hazards. Every location can be renamed to and from the project root.
```

### A `node_modules` junction onto another drive

This is the case that motivates the whole tool. Note the `PATH` column says `C:\...`
while the `DEVICE` column says `F:` — the junction is transparent to the path, and
completely opaque to a drive-letter check:

```
exdev-doctor  probe mode  |  win32  |  node v24.18.0  |  3058ms

COMPONENT          RESULT  DEVICE  PATH
project root       -       C:      C:\Users\123\Projects\exdev-demo-app (--cwd)
temp dir           OK      C:      C:\Users\123\AppData\Local\Temp (os.tmpdir(), %TEMP%, %TMP%)
npm cache          OK      C:      C:\Users\123\AppData\Local\npm-cache (npm config get cache)
npm global prefix  OK      C:      C:\Users\123\AppData\Roaming\npm (npm config get prefix; does not exist yet; probed C:\Users\123\AppData\Roaming)
APPDATA            OK      C:      C:\Users\123\AppData\Roaming (%APPDATA%)
LOCALAPPDATA       OK      C:      C:\Users\123\AppData\Local (%LOCALAPPDATA%)
node_modules       EXDEV   F:      C:\Users\123\Projects\exdev-demo-app\node_modules (symlink in project; symlink -> F:\exdev-doctor-demo\node_modules)

HAZARDS (1)

1. node_modules EXDEV device F:, project is on C:
   C:\Users\123\Projects\exdev-demo-app\node_modules

   node_modules is a symlink or junction pointing onto another volume. Every
   package manager moves staged files from the project into node_modules, and
   pnpm hard-links into it. Neither can cross the boundary. This is the most
   damaging layout in this list.

   Fix:
     Put node_modules back on the project volume (remove the link and
       reinstall), or move the whole project onto the volume node_modules lives
       on.

Any single rename can also be made safe by copying then deleting instead
(fs.cpSync + fs.rmSync, or `mv`, which already does this). Repointing the
directory is the better fix because it also restores hard-linking.
```

### A project on a second drive

`--quiet` prints hazards and nothing else:

```
HAZARDS (3)

1. temp dir EXDEV device C:, project is on F:
   C:\Users\123\AppData\Local\Temp

   The temp directory is on a different volume from the project.
   Write-temp-then-rename is the standard way to update a file atomically, so
   anything that stages output in temp and moves it into the project fails:
   bundler output, generated config, test snapshots, lockfile rewrites.

   Fix:
     this shell only: $env:TEMP = "F:\tmp"; $env:TMP = "F:\tmp"
     permanently: setx TEMP "F:\tmp"; setx TMP "F:\tmp" (applies to new
       shells; sign out and in for GUI apps)

2. npm cache EXDEV device C:, project is on F:
   C:\Users\123\AppData\Local\npm-cache

   npm unpacks packages into its cache and then moves them into node_modules.
   Across a volume boundary that move cannot be a rename, so installs fall back
   to copying every file, which is far slower, and any code path that assumes
   rename() works surfaces EXDEV.

   Fix:
     npm config set cache "F:\npm-cache"

3. npm global prefix EXDEV device C:, project is on F:
   C:\Users\123\AppData\Roaming\npm

   Global installs (npm i -g) stage into a temp directory and move the result
   into the global prefix. This bites when the staging area and the prefix are
   on different volumes.

   Fix:
     npm config set prefix "F:\npm-global"

Any single rename can also be made safe by copying then deleting instead
(fs.cpSync + fs.rmSync, or `mv`, which already does this). Repointing the
directory is the better fix because it also restores hard-linking.
```

Without `--quiet` that same run also prints an `ADVISORY (2)` section for `%APPDATA%`
and `%LOCALAPPDATA%`, which are cross-volume but expected — see
[exit codes](#exit-codes).

> Every terminal block on this page is real captured output from the machine described,
> not an illustration.

---

## Not a Windows problem

Two drives on a Windows desktop is the easiest way to *see* this, but the same
mechanism bites POSIX users constantly — usually inside a container:

- `/tmp` on **tmpfs** with your project on ext4/overlayfs is the standard Docker layout.
  Anything that writes to `/tmp` and renames into the workspace hits `EXDEV`.
- **CI runners** routinely mount the workspace, the cache and the temp dir from three
  different places.
- **btrfs subvolumes** report different `st_dev` values and genuinely refuse cross-subvolume
  renames, even though it is nominally one filesystem.
- Bind mounts, `docker run -v`, and network home directories all move the boundary somewhere
  you did not put it.

On POSIX, `exdev-doctor` resolves `$TMPDIR`, `$XDG_DATA_HOME` and `$XDG_CACHE_HOME`
(falling back to `~/.local/share` and `~/.cache`), labels devices by `st_dev`, and gives
you `export TMPDIR=...` instead of `setx`.

This is the tool running on a Linux CI runner, captured from this project's own
[CI logs](https://github.com/derekwden-droid/exdev-doctor/actions/workflows/ci.yml):

```
exdev-doctor  probe mode  |  linux  |  node v24.18.0  |  367ms

COMPONENT          RESULT  DEVICE    PATH
project root       -       dev:2049  /home/runner/work/exdev-doctor/exdev-doctor
temp dir           OK      dev:2049  /tmp (os.tmpdir())
npm cache          OK      dev:2049  /home/runner/.npm (npm config get cache)
npm global prefix  OK      dev:2049  /opt/hostedtoolcache/node/24.18.0/x64 (npm config get prefix)
yarn cache         OK      dev:2049  /home/runner/.cache/yarn/v6 (yarn cache dir)
XDG cache home     OK      dev:2049  /home/runner/.cache ($XDG_CACHE_HOME (default))

No hazards. Every location can be renamed to and from the project root.
```

Everything on that runner is on one device, so it exits `0` — and the run took 367 ms
rather than the ~2 s on Windows, because `npm config get` is much cheaper there.

---

## What it checks

| Component | Resolved from |
|---|---|
| project root | `cwd`, or `--cwd <path>` |
| temp dir | `os.tmpdir()`, `%TEMP%`, `%TMP%`, `$TMPDIR` |
| npm cache | `npm config get cache` |
| npm global prefix | `npm config get prefix` |
| pnpm store | `pnpm store path` |
| yarn cache | `yarn cache dir` |
| config/state dirs | `%APPDATA%`, `%LOCALAPPDATA%`, `$XDG_DATA_HOME`, `$XDG_CACHE_HOME` |
| `node_modules` | the project, including when it is a symlink or junction elsewhere |
| build output | `.next`, `dist`, `build`, when they exist |

Tools that are not installed are skipped silently — `exdev-doctor` looks them up on
`PATH` itself rather than spawning something that fails. Directories that do not exist
yet (a cache before its first install) are probed via their nearest existing parent,
which is on the same volume by definition, and the report says so.

Locations that resolve to the same real directory are merged into one row listing every
source, so `os.tmpdir()`, `%TEMP%` and `%TMP%` appear once when they agree — and as
separate rows when they do not.

---

## Usage

```
exdev-doctor [options]

  --cwd <path>   Diagnose this project directory instead of the current one
  --json         Emit the full report as JSON
  --quiet        Print hazards only; nothing at all when there are none
  --no-probe     Infer from device numbers instead of probing
  --no-color     Disable ANSI colour (also honours NO_COLOR)
  -h, --help     Show help
  -v, --version  Show the version
```

### Exit codes

| Code | Meaning |
|---|---|
| `0` | no hazards |
| `1` | at least one cross-volume hazard |
| `2` | could not run (bad flag, unreadable `--cwd`) |

Two kinds of finding deliberately **do not** set exit `1`:

- **ADVISORY** — a cross-volume config directory. If your projects live on a second
  drive then `%APPDATA%` is on the system drive by definition. That is the normal shape
  of such a machine, and the writes tools make there come from the temp dir, not from
  your project. Reporting it as a failure would make every correct setup look broken.
- **NOTES** — permission and read-only failures. Real problems, but not volume problems,
  and they need a different fix.

Suitable for CI:

```bash
npx exdev-doctor --quiet || echo "toolchain has cross-volume hazards"
```

### JSON

```bash
npx exdev-doctor --json
```

Emits `locations`, `hazards`, `advisories`, `notes` and `summary`. Every probed location
includes both directional results, the resolved real path, and the device it landed on.

---

## Programmatic use

```js
import { diagnose, probePair } from 'exdev-doctor';

const report = diagnose({ cwd: process.cwd() });
if (report.hazards.length) {
  console.error(report.hazards.map((h) => `${h.component}: ${h.consequence}`).join('\n'));
}

// Or just ask the one question directly:
probePair('/some/dir', '/another/dir').status; // 'OK' | 'EXDEV' | 'UNWRITABLE' | 'ERROR'
```

---

## Zero dependencies

`exdev-doctor` has no runtime dependencies and no dev dependencies. A tool that
diagnoses your toolchain has no business adding forty packages to it.

This is enforced in CI, not merely promised: `scripts/assert-no-deps.mjs` fails the
build if `package.json` gains a dependency field or if any source file imports anything
that is not `node:`-prefixed or relative.

CI runs the full suite on **Windows, Linux and macOS** across Node 18, 20, 22 and 24.
The cross-volume tests are skipped automatically on single-volume machines rather than
quietly passing.

---

## What it does not do

- **No auto-fix.** Diagnosing is the product. `exdev-doctor` prints the exact command
  and lets you decide; silently rewriting someone's npm config is not a thing a
  diagnostic should do.
- **No telemetry, no analytics, no network access at all.**
- It does not claim to fix any specific tool's bug. It reports what your filesystem does.

## Requirements

Node >= 18. Windows, macOS and Linux.

## License

MIT
