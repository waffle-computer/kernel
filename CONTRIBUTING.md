# Contributing to Waffle

Bug reports and pull requests are welcome. For a larger change, open an issue first, so that nobody
works on something that doesn't fit. [How Waffle works](docs/concepts.md) and
[Architecture](docs/architecture.md) explain the parts. Report security problems
[in private](SECURITY.md).

## Set up

You need Linux (x64 or arm64) or a Mac with Apple silicon, and about 8 GB of free disk space. On Windows,
use WSL. Some tests only run on Linux x64, and `bin/check` says which it leaves to CI.

A few packages have to come from your system. On Debian and Ubuntu:

```sh
sudo apt-get install -y build-essential curl git jq python3 unzip xz-utils zip bubblewrap uidmap
```

On a Mac, `xcode-select --install` and `brew install jq python3 coreutils`. Then:

```sh
git clone https://github.com/waffle-computer/kernel.git
cd kernel
bin/setup
```

`bin/setup` takes about three minutes. It downloads the tools in the versions that CI has, builds the
kernel's core and gets the programs that tests start. It doesn't ask for root. When a command that
it needs from your system is missing, it names the package and stops.

Rust comes with rustup, which `bin/setup` installs when you have none. Nothing is added to your `PATH`.
`bin/run COMMAND` runs a command with these tools.

## Change something

| Where                                       | What                                                       |
| ------------------------------------------- | ---------------------------------------------------------- |
| `crates/kernel/`                            | The kernel's core in Rust: files, processes, pipes, signals |
| `packages/waffle/kernel/`                   | What JavaScript does around it, in Workers and in the page |
| `packages/waffle/store/`                    | The volume on disk                                         |
| `packages/waffle/browser/`                  | Network, display, graphics card, sound                     |
| `packages/waffle/tests/`                    | Tests. Programs in C and their cases are in `programs/`    |
| `packages/waffle-relay/`                    | The relay to the outside network                           |
| `docs/`, `site/`                            | Documentation and the landing page                         |

[Development](docs/development.md) has the full list and the longer explanations. Numbers that Rust and
TypeScript share, such as those of errors, are written in TypeScript only. The builds copy them. The errors
are in `packages/waffle/kernel/tables/`, without their E: `INVAL` in `layout.ts`, and those that only sockets have
in `sockets.ts`. A repaired bug needs a test that fails without the repair. For the kernel, let Linux say what is right:

```sh
bin/run bun run test:kernel programs linux,bun new pipes/
```

This runs the cases in `tests/programs/pipes/` on your own Linux and on Waffle. On Ubuntu, Linux has to
allow it first, until the next restart: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`. The
[guide to the kernel's tests](packages/waffle/tests/kernel/README.md) shows how to add one.

## Check it

```sh
bin/check
```

`bin/check` compares your files with `main`, also those that you haven't committed, and picks the checks
by CI's own rules. With four processors that takes one or two minutes for a small change, about
15 for one in the kernel's core, and up to half an hour for a file that much of the kernel imports.
`bin/check --plan` only shows what it would run. `bin/check --all` also runs the
long checks, which takes hours. Those in browsers need `bin/setup --browsers` first. You don't have to: CI runs the ones that your change needs.

## Open a pull request

- If the change reaches people who use the packages, describe it for them with `bin/run bunx changeset`
  and choose `patch`. Otherwise run `bin/run bunx changeset --empty`. `bin/check` says when one is missing.
- `bin/run bun run --cwd packages/waffle format` formats TypeScript and Markdown, and
  `bin/run cargo fmt --all --manifest-path crates/kernel/Cargo.toml` the kernel's core.
- Write the title as a plain sentence that says what changes, such as "Let `kill` reach a stopped process".
- Say what was wrong, what you changed, and how you tried it.

Your code is published under the [MIT license](LICENSE).
