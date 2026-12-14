# Install Python on the caller's runtime

`installPython` from `@waffle-os/python/install` installs the package through the public
`waffle/programs` installer. The caller supplies its existing `Runtime` and generic
preview1 launcher. The family creates no runtime, worker or process service.

```ts
import { installPython } from "@waffle-os/python/install"
const python = await installPython(runtime, { launcher })
// Spawn /usr/bin/python through the caller's existing process controller.
await python.dispose()
```

Unmodified CPython links the Waffle libc profile for relative paths and process calls. `createPythonPackage` installs no launcher override: ordinary
`env.PWD`, other environment entries, argv, and descriptor bindings pass through unchanged
to the caller's generic preview1 launcher (which sets only the interpreter's required
argv0).

For explicit composition, `createPythonPackage` exports the exact `ProgramPackage` shape:
lazy `source`, canonical `/usr/bin/python`, interpreter `argv0`, and payload disposal.

## Read the library without installing it

```ts
import { PYTHON_STDLIB, readPythonStdlib } from "@waffle-os/python/archive"

const files = await readPythonStdlib({ signal })
const json = files.get("Lib/json/__init__.py")
```

`readPythonStdlib` fetches `pythonStdlibUrl()` by default. Pass `archiveUrl` to use another
location or `archive` to supply compressed bytes. All three paths verify the compressed
length and SHA-256 against the packaged `PYTHON_STDLIB` descriptor. The promise resolves
only after the reader checks the complete tar inventory. The caller owns the returned
map of relative paths to file bytes. Aborting the signal cancels download or inflation.
The reader makes no filesystem changes.

For a file installation, use `pythonWasmUrl()`, `PYTHON_ARGV0` and `PYTHON_PREPARED`
from `@waffle-os/python`. Verify the interpreter against `PYTHON_PREPARED.output`, write
it as an executable at `PYTHON_ARGV0` and preserve the archive paths under the same root.
Supply `preparedReceipts: [PYTHON_PREPARED]` when creating the runtime.

## Stage an accepted producer artifact

The producer's output directory is an intermediate artifact. The staging helper verifies
the externally accepted producer receipt SHA-256, pinned unmodified CPython identity,
libc profile admission (`python-cpython-c` / `waffle-process.o`),
all 2,650 payload entries, interpreter admission and memory cap, and the receipt's asset
hashes before copying anything. The original `python-build.json` remains byte-identical;
consumer qualification records the current Waffle source separately. Staging optimizes a
private snapshot with pinned Binaryen, verifies the actual named optimized code, then
removes its names. `python-program.json` binds that two-step chain and final hash/size
to the unchanged producer receipt and original interpreter identity. It does
not identify the staging runtime as a new producer.

```sh
bun run --cwd packages/python prepare:package --receipt-sha256 HEX /path/to/accepted-artifact
```

The public defaults read `assets/python.wasm` and `assets/python-stdlib.tgz`. Packing
checks the staged interpreter, archive and its generated descriptor, notices, licenses, original receipt and final-program derivation receipt.
It does not rebuild CPython. Disposal waits for admitted processes, removes only owned
unchanged payload files, and preserves borrowed identical files and caller data.
