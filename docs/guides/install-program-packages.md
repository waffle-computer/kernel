# Install program packages

A program package lists the executables and aliases your app installs.
Put them on the runtime's own filesystem. A Linux host directory is for
guest access and cannot hold a page installation.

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

`path` is the canonical absolute path. Each entry in `aliases` shares the same single download. The installer creates a file for each name. For `wasm` or `source` bytes, Waffle checks the supplied `prepared` receipt or instruments unprepared bytes at load time.

For a package that needs extra files, use an async `source(signal)` loader.
Stage those files before returning the Wasm bytes. Provide a package
`dispose` hook to release resources. Stop work when the signal aborts.

For a program whose libraries are files of their own, [`linkedSource`](link-libraries.md) makes the `source`.

## Install into a runtime

For the package above, call `await runtime.programs.onDemand(myTools)`.
To install only one program, pass `myTools.pick("ls")`.
Set the command's `env.PATH` to `runtime.programs.path.join(":")`
if it should find other commands by name.

Install program packages built for the runtime you pin: each family's `waffleHostInterface` must equal the runtime's. The release scripts enforce this when they qualify a family; the runtime does not read the integer when it loads one. See [Compatibility](../host-abi.md#compatibility) and [Preparing program packages](../contributor/program-builds.md).

Use `installPrograms` to install one or more packages and remove them as a unit. Await the
call before starting any of their commands. It resolves when all executable files and aliases
are in place. Loading their contents can wait until first use.

```ts
import { installPrograms } from "@waffle-os/runtime/programs";

const installation = await installPrograms(runtime, [myTools]);
console.log(installation.executables);
```

`runtime.programs.path` lists the directories of all installed programs in the order the
runtime claimed them. Only members of the collection have handles in `runtime.programs.get()`.

A program can supply a `Uint8Array` as `source`. Waffle copies those bytes during the call.
To load a program in the background, set [`preload: true`](configure-program-loading.md)
on the program. A browser program can also name a [registered adapter](program-adapters.md).
Pass `{ onLoad(program, state) { … } }` as the third argument to follow each program's loads.

For prepared executable files outside the catalog, supply trusted receipts
with `createRuntime({ preparedReceipts: [receipt] })`. A registered program's
`prepared` field vouches for those bytes, so a copy of its file runs as well. See [prepared programs](../host-abi.md#prepared-programs).

In a browser an installed program can run while its file still holds only the
digest. Reading the file then asks the package for the bytes again. If the source
fails or the package is removed, the read tries the next installed package with
the same digest, including packages installed during the read. It asks each
source at most once and makes at most twice as many attempts as there were
sources at the start. If all fail, the first error other than an abort takes
precedence. Cancelling the read stops it entirely.

Install the package on each visit. A rename or a hard link keeps the same file and digest.
A pending file moved away from the installation path needs a package with that
exact build. Installing another build updates the package path, including any
hard links to the same file. A detached file awaiting the old digest still needs
the old build. An ordinary copy made with `cp` has its own bytes.

A receipt or a remembered digest can authorize a copy that has bytes. Neither
supplies the bytes for a pending file. Keep supplying receipts for copies you
need on later visits. A saved
workspace can [remember up to 512 hashes](../architecture.md#which-programs-the-kernel-trusts).
Older entries can be evicted. Writes run in the background and reads can
fail or arrive too late for a launch.

## Failures and rollback

- A duplicate path in the request or a path already registered raises `ProgramConflictError` before installation starts. No files change and no `dispose` hook runs.
- If an existing file occupies a program path or alias, the call rejects with `ProgramConflictError`. Its `path` identifies the file. Waffle leaves that file alone, removes the files it created, and runs the packages' `dispose` hooks. If someone already started a program from this call, rollback waits for it to exit before the promise rejects. Waffle can reuse an unchanged executable left by an earlier visit, including one with an adapter.
- A failed fetch or `source()`, and bytes that are cut off, aren't a program or don't match their receipt, end only that start, with `EIO`. `onLoad` gets the reason, and the next start loads the program again. Wasm that arrives whole and still can't run gives `ENOEXEC`.
- If a browser Worker ends while compiling, the runtime tries the load once more in a replacement or another available Worker.
- When a browser reports exhausted executable memory as a WebAssembly `CompileError`, the start fails with `EIO` and the next start tries again. This applies to streamed programs, programs in the system image and programs compiled from a whole file.
- For programs compiled during download, the kernel remembers a retired import or an incompatible packed program after verifying the bytes. Later starts report `ENOEXEC` without another download. Other compiler refusals of verified code give `ENOEXEC` for that start alone. An explicit `preload()` retries either kind of refusal.
- The kernel accepts [threaded programs](../host-abi.md#threaded-program-imports). Invalid thread imports or an incompatible shared memory declaration fail admission with `ENOEXEC`. A program that uses [exec](../host-abi.md#process-image-replacement) needs enough memory for both the running and reserved images.

## Uninstall

Call `installation.dispose()` to stop new launches and remove unchanged files the installation
created. Running processes continue. You can keep working while the promise is pending.
If a program asks the page to remove it, let it exit before awaiting `dispose()`.
A program that waits for its own removal will wait until the runtime ends.
The promise resolves once those processes have stopped, each package's `dispose` hook has run
and the paths are free. Await it before reinstalling. For a collection entry use `handle.remove()`.

For a separate `installPrograms` installation, call `installation.dispose()`
before ending the runtime. Only packages in `runtime.programs` get their
hooks called automatically by `runtime.dispose()`. It waits for them to finish. Give a hook that waits for something outside a time limit of its own. See [cleanup functions](../storage.md#cleanup-functions).
