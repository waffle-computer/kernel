# Programs and userland

A Waffle process can start from an executable file in the virtual filesystem,
or a registered program. [Waffle OS](https://github.com/waffle-computer/os)
builds a shell and workspace on the kernel. An app can also run one tool
directly through [`runtime.run()`](guides/run-an-installed-command.md).

## Run a file

Write the final Wasm bytes with execute permission. The kernel checks the
mount and inode on each launch and reads the executable.
For prepared files, give the page trusted receipts at startup.

```ts
const runtime = createRuntime({ preparedReceipts: [receipt] })
try {
  await runtime.filesystem.writeFile("/hello", bytes, { mode: 0o755 })
  const { exit } = await runtime.run("/hello")
  console.log(exit)
} finally {
  await runtime.dispose()
}
```

The loader matches the output SHA-256, so renaming the file or copying it to
a new path does not require registration. See [prepared programs](host-abi.md#prepared-programs)
and [how to compile a guest](guides/run-a-wasi-program.md).

## Choose a set of commands

[Install a package](guides/install-program-packages.md) to make its programs
available by name. [Choose individual programs or preload](guides/configure-program-loading.md)
when the page needs only part of a family.

The base command set in [`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes)
contains 48 commands: `coreutils` contributes 46 (including threaded `dd`), and `ripgrep`
provides `rg` and `rg-threads`. The shell group adds
`/bin/sh` and the other programs that ordinary scripts call, some of them under the GPL. A release's
catalog [names the families of both](program-release.md#release-format-waffle-program-release7). The
packages on npm are [older and don't run on the current runtime](status.md).

| Optional family                             | Group | What it has                                                                                  |
| ------------------------------------------- | ----- | -------------------------------------------------------------------------------------------- |
| `dash`, `bash`                              | Shell | `/bin/sh` and GNU Bash. GPL.                                                                 |
| `awk`, `tar`                                | Shell | One True Awk and libarchive's bsdtar.                                                        |
| `sed`, `grep`, `findutils`, `gzip`, `patch` | Shell | The GNU programs. GPL-3.0-or-later.                                                          |
| `diffutils`                                 | Shell | GNU `diff`, `cmp`, `diff3` and `sdiff`. GPL-3.0-or-later.                                    |
| `less`                                      | Shell | The pager and its `lessecho`. GPL-3.0-or-later.                                              |
| `libarchive`                                | Shell | `unzip`.                                                                                     |
| `util-linux`                                | Shell | `column` and `rev`. GPL-2.0-or-later.                                                        |
| `git-wasi`                                  |       | Upstream Git 2.56.0 built with `NO_PTHREADS`. GPL-2.0-only.                                  |
| `python`                                    |       | CPython 3.15.2 with its standard library in one archive.                                     |
| `make`                                      |       | GNU make. GPL-3.0-or-later.                                                                  |
| `jq`, `yq`, `xan`, `sqlite3`                |       | For JSON, YAML, CSV and SQLite. xan is under the GPL.                                        |
| `file`, `tree`, `binutils`                  |       | `file` with its database, `tree`, and GNU `strings`. `tree` and `strings` are under the GPL. |

Upstream recipes live in [`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes)
and publish `waffle-program-release/7` catalogs to `packages.waffleos.dev/v1/program-releases/`.
`@waffle-os/relay` provides [network transport](network.md), outside the command set.

## Distribution and licenses

[Program releases](program-release.md) can publish versioned assets under
`packages.waffleos.dev/v1/program-releases/`. Match the runtime and
program host interfaces and verify the release manifest before installing files.
Upstream build recipes choose compiler inputs. The kernel defines the
[admission and staging contract](contributor/program-builds.md).

Base accepts permissive licenses, including MIT, BSD, Apache, Unicode, Zlib
and X11 terms. Check the notices and effective SPDX expression for the exact
archive you distribute. The [source ledger](bun-patches.md) records adaptations.
