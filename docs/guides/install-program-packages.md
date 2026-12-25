# Install program packages

A program package (`@waffle-os/base`, `@waffle-os/ripgrep`, `@waffle-os/sed`, `@waffle-os/python`, or your own WASI package) declares WASI programs and their canonical VFS paths. Installing a package writes tiny executable markers and registers metadata; nothing downloads, rewrites, or compiles until a command first runs.

## Host directory mounts

Install programs and aliases on tmpfs or diskfs. A host process can rewrite a file without
changing the revision Waffle sees, even on a mount the guest can only read. `installPrograms`
returns `ENOTSUP` if it would create a directory, write a marker or adopt one on a host mount.

A registration can never supply the code for a file that resolves to a host mount. Executable
access checks, spawn and exec return `EACCES` if the host file's revision matches a binding,
including through a hard link. They also return `EACCES` if a program has reserved the resolved
file's path or the absolute path used for lookup. Unmounting reveals the original installation.

For example, suppose a host mount covers a registered `/mnt/host/link` with a symlink to an
unregistered executable `/mnt/host/raw`. Looking up `/mnt/host/link` fails with `EACCES`. A
guest looking up `./link` relative to its live working directory at `/mnt/host` can run the bytes
in `raw`. The same applies to `/alias/link` if `/alias` points to `/mnt/host` and `/alias/link`
is unregistered. Waffle checks the final path after following symlinks, without checking every
intermediate name. If the caller supplies a working directory as a path string, Waffle joins it
to a relative name before lookup, so the absolute path check applies too.

## Describe a package

Export a `ProgramPackage` created with `defineProgramPackage` from `@waffle-os/runtime/programs`. Write each `wasm` URL as `new URL("./name.wasm", import.meta.url)` so bundlers emit and rewrite the asset URL automatically:

```ts
import { defineProgramPackage } from "@waffle-os/runtime/programs";

export const myTools = defineProgramPackage({
  name: "my-tools",
  programs: [
    { path: "/usr/bin/ls", aliases: ["/bin/ls"], wasm: new URL("./ls.wasm", import.meta.url) },
    { path: "/usr/bin/env", aliases: ["/bin/env"], wasm: new URL("./env.wasm", import.meta.url) },
  ],
});
```

`path` is the canonical absolute path. Each entry in `aliases` shares the same single download. With a `prepared` receipt they share one compiled module too; without one, each name is prepared and compiled when it first starts. For `wasm` or `source` bytes, Waffle checks the supplied `prepared` receipt or instruments unprepared bytes at load time.

A package that needs to stage extra files (such as Python's standard library) passes an async `source` loader and an optional `dispose` cleanup hook:

```ts
const pkg = defineProgramPackage({
  name: "python",
  programs: [{ path: "/usr/bin/python", argv0: python.argv0, source: python.source }],
  dispose: python.dispose,
});
```

### Programs that fork

A build can [make the copies for `fork`](../contributor/program-builds.md#make-the-copies-for-fork-in-the-build). When they
are large, they are one or two files beside the program. Name them in `forkFiles`, in this order:

```ts
const shell = {
  path: "/usr/bin/shell",
  wasm: new URL("./shell.wasm", import.meta.url),
  prepared: receipt,
  forkFiles: [
    new URL("./shell.fork.wasm", import.meta.url),
    new URL("./shell.fork-rest.wasm", import.meta.url),
  ],
};
```

Nothing loads them before a `fork` needs one. If a file is missing or from another build, that `fork` fails with `EIO`,
the console says why, and the program goes on. `registerProgram` takes `forkFiles` too. In Node and Bun they can be files
of this computer, like `wasm`.

## Install into a runtime

The simplest way is passing packages directly to `createRuntime()` or `runtime.programs.onDemand()`:

```ts
import { createRuntime } from "@waffle-os/runtime";
import { ripgrep } from "@waffle-os/ripgrep";
import { sed } from "@waffle-os/sed";

const runtime = createRuntime({
  programs: { onDemand: [ripgrep, sed] },
});

await runtime.programs.ready;
const env = { PATH: runtime.programs.path.join(":") };
```

The program families on npm are older than the current runtime and don't run on it. Until newer ones are published, [define a package](#describe-a-package) from a [program release](../program-release.md), as the [quickstart](../getting-started.md) does.

Install program packages built for the runtime you pin: each family's `waffleHostInterface` must equal the runtime's. The release scripts enforce this when they qualify a family; the runtime does not read the integer when it loads one. See [Compatibility](../host-abi.md#compatibility) and [Preparing program packages](../contributor/program-builds.md).

You can also install packages manually with `installPrograms` from `@waffle-os/runtime/programs`. `options` and `options.launcher` are optional; when omitted, Waffle uses its built-in `preview1` worker (including interactive terminal propagation):

```ts
import { installPrograms } from "@waffle-os/runtime/programs";

const installation = await installPrograms(runtime, [myTools]);
console.log(installation.executables);
```

`runtime.programs.path` reflects every directory currently holding registered executables (including runtimes registered via `registerProgram`), in first-registration order.

For prepared executable files outside the catalog, supply trusted receipts
with `createRuntime({ preparedReceipts: [receipt] })`. A registered program's
`prepared` field vouches for those bytes, so a copy of its file runs as well. See [prepared programs](../host-abi.md#prepared-programs).

## Failures and rollback

- Two programs in one call claiming the same path throw `ProgramConflictError` before changing any files.
- An already-registered path or a colliding non-marker file fails the call, rolls back every registration and marker created by that call, and runs package `dispose` hooks. Matching markers left on persistent storage by an earlier page load are reused cleanly.
- A fetch, `source()`, or compile failure fails only that execution (`EIO` for failed fetch, `ENOEXEC` for invalid Wasm). Later runs retry cleanly.
- The built-in `preview1` launcher accepts [threaded programs](../host-abi.md#threaded-program-imports). Invalid thread imports or an incompatible shared memory declaration fail admission with `ENOEXEC`. A program that uses [exec](../host-abi.md#process-image-replacement) needs enough memory for both the running and reserved images.

## Uninstall

`installation.dispose()` (or `handle.remove()` on a `runtime.programs` entry) stops new launches immediately, removes unchanged owned markers atomically, waits for running processes of those programs to stop physically, runs each package's `dispose` hook once, and releases the paths.

`runtime.dispose()` runs the `dispose` hooks of the packages in `runtime.programs` too, and waits for them however long they take. Give a hook that waits for something outside a time limit of its own. See [cleanup functions](../storage.md#cleanup-functions).
