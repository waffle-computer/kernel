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

The [`programs-v0.0.45` catalog](https://packages.waffleos.dev/v1/program-releases/programs-v0.0.45/catalog.json)
lists 81 programs and 88 aliases in 29 families. Choose families by name or use the
[groups in the catalog](program-release.md#release-format-waffle-program-release7).

- `baseFamilies` contains 48 commands under permissive licenses. `coreutils` supplies 46,
  including `dd` and `clear`. `ripgrep` supplies `rg` and `rg-threads`.
- `shellFamilies` contains `coreutils` and the 13 other families below. Install `coreutils`
  only once if you use both groups. Ten of its families have
  [GPL terms](#distribution-and-licenses).

| Shell families | Programs |
| --- | --- |
| `dash`, `bash` | Dash provides `/bin/sh`. GNU Bash provides `/bin/bash`. |
| `awk`, `tar`, `libarchive` | One True Awk, libarchive's bsdtar and `unzip`. |
| `sed`, `grep`, `findutils` | GNU `sed`, `grep`, `find` and `xargs`. |
| `gzip`, `patch` | GNU `gzip` with aliases `gunzip` and `zcat`, and GNU `patch`. |
| `diffutils` | GNU `diff`, `cmp`, `diff3` and `sdiff`. |
| `less`, `util-linux` | `less`, `lessecho`, `column` and `rev`. |

| Families outside both groups | Programs |
| --- | --- |
| `git-wasi`, `python` | Git 2.56.0 with threads, and CPython 3.15.2 with a separate standard library archive. |
| `make`, `binutils` | GNU `make` and `strings`. Install `dash` for Makefile recipes that need `/bin/sh`. |
| `jq`, `yq`, `xan`, `sqlite3` | Tools for JSON, YAML, CSV and SQLite. |
| `file`, `tree` | File identification with the magic database and directory listings as a tree. |
| `btop`, `fastfetch` | Resource monitoring and system information. |
| `hostctl`, `init` | Host commands and process management for Waffle OS. |

Upstream recipes live in [`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes)
and publish `waffle-program-release/7` catalogs to `packages.waffleos.dev/v1/program-releases/`.
`@waffle-os/relay` provides [network transport](network.md), outside the command set.

## Distribution and licenses

[Program releases](program-release.md) can publish versioned assets under
`packages.waffleos.dev/v1/program-releases/`. Match the runtime and
program host interfaces and verify the release manifest before installing files.
Upstream build recipes choose compiler inputs. The kernel defines the
[admission and staging contract](contributor/program-builds.md).

In `programs-v0.0.45`, the catalog lists GPL terms for 15 families:

- In `shellFamilies`: `bash`, `dash`, `diffutils`, `findutils`, `grep`, `gzip`, `less`, `patch`, `sed`
  and `util-linux`.
- Outside both groups: `binutils`, `git-wasi`, `make`, `tree` and `xan`.

`baseFamilies` has none. Check each family's notices and effective SPDX expression in the release
catalog. These include the licenses of linked libraries, and other terms such as the MPL in `yq`.
The [source ledger](bun-patches.md) records adaptations.
