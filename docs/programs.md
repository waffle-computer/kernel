# Programs and userland

A Waffle process can start from an executable file in the virtual filesystem,
a registered program or a trusted host command. [Waffle OS](https://github.com/waffle-computer/os)
builds a shell and workspace on the kernel. An app can also run one tool
directly through [`runtime.run()`](guides/run-an-installed-command.md).

## Run a file

Write the final Wasm bytes with execute permission. The kernel checks the
mount and inode on each launch and leases the selected file revision.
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

The [quickstart](getting-started.md) installs `grep` from a program release on demand.
That writes an executable marker and registers metadata. The first execution
loads the command. [Choose individual programs or preload](guides/configure-program-loading.md)
when the page needs only part of a family.

The base command set in [`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes)
contains 38 commands: `coreutils` contributes 32 (including threaded `dd`), and the
other base families provide `find`, `xargs`, `grep`, `rg`, `rg-threads` and `sed`. The
packages on npm are [older and don't run on the current runtime](status.md).

| Optional family    | Execution and dependencies                                                   |
| ------------------ | ---------------------------------------------------------------------------- |
| `git-wasi`         | Upstream Git 2.56.0 built with `NO_PTHREADS` and fork-to-exec. GPL-2.0-only. |
| `python`           | CPython 3.15.2 with its standard library in one archive.                     |
| `awk`, `jq`, `tar` | WASI builds of One True Awk, jq and libarchive's bsdtar.                     |
| `diffutils`        | GNU `diff` and `cmp`. GPL-3.0-or-later.                                      |

Upstream recipes live in [`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes)
and publish `waffle-program-release/5` catalogs to `packages.waffleos.dev/v1/program-releases/`.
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
