# Python

`@waffle-os/python` prepares the official CPython 3.15.2 `wasm32-wasip1` interpreter for the Waffle runtime the page already owns. The public installer is `installPython`; it borrows the caller's runtime and generic launcher.

```ts
import { installPython } from "@waffle-os/python/install"
const python = await installPython(runtime, { launcher })
// Spawn /usr/bin/python or /usr/bin/python3 with the existing process controller.
await python.dispose()
```

`installPython` is the production composition with Waffle's generic installer. It uses
`createPythonPackage` with no per-program launcher override; the interpreter links
Waffle's shared Preview 1 cwd routing object (`waffle-process.o`) so the
kernel's requested cwd establishes libc cwd before `main` while ordinary `env.PWD`
passes through unchanged. Lower-level `createPythonProgram` remains the payload/source
implementation.

The canonical program path is `/usr/bin/python`. `/usr/bin/python3` and `/bin/python3` are aliases of that same program, so a shell can find `python3` through `/usr/bin` or `/bin` on PATH. Its fixed CPython argv0 is `/cross-build/wasm32-wasip1/python.wasm`. `createPythonProgram` is lazy: construction does not fetch the interpreter or payload. The first `source()` call loads the interpreter and prepares the payload, and concurrent calls share that work.

For collection loading, `createPythonPackage(runtime).pick("/usr/bin/python3")` selects the original Python entry and payload owner. Once that package is installed, `runtime.programs.get("/bin/python3")` returns the same handle as `runtime.programs.get("python")`. Alias selectors are absolute paths in Waffle's catalog contract; `python3` alone is a shell command name, not a catalog selector. Preloading or executing either alias shares the canonical program's cached source, payload preparation, compiled module, and disposal fences. Aliases do not add another interpreter asset or guest filesystem copy.

Serve the [qualified build](python-build.md) with `python.wasm`, `python-stdlib.tgz`, the notices and the license inventory. Serve the archive as stored, without a `Content-Encoding` header. Fetch must return the compressed bytes so the loader can verify their SHA-256. The first launch fetches the interpreter and archive concurrently. No metadata request is needed.

The supported slice is `--version`, `-c`, script files and arguments, standard-library imports including `json`, `os`, `sys`, and `sysconfig`, ordinary guest file I/O, stdin/stdout/stderr, exit status, and the caller's requested cwd for `os.getcwd()` and relative paths. The `socket` module works over Waffle's kernel sockets: TCP and UDP on the runtime's loopback, `getaddrinfo` through the kernel's `/etc/hosts` and its DNS forwarder, and `getservbyname` through `/etc/services`. Names, datagrams and connections outside the loopback leave only through the `resolve`, `datagram` and `connect` egress the page passes as `networkEgress` when it launches Python; without them, lookups fail with `EAI_AGAIN` and external sends with `ENETUNREACH`. Subprocesses, threads, TLS (`ssl`), pip, dynamic native extensions, and interactive REPL behavior are outside this slice. This is a WASI build, not a promise that every CPython module works in a browser.

## Options and payload ownership

`PythonOptions` accepts either `source` or `wasmUrl` for the interpreter. When serving the packaged Wasm at another location, pass `prepared: PYTHON_PREPARED` with it. Use `archiveUrl` to relocate the standard library or `archive` to supply its bytes as a `Uint8Array` or a lazy function returning one, synchronously or asynchronously. Both forms must match the archive this package was built with.

The loader checks the compressed length, takes a private copy of supplied bytes and verifies the digest before decompression. It reads through gzip EOF and checks the tar length, paths, file count and total size before creating directories or files. It writes up to eight independent files at once and drains the filesystem before returning the interpreter. All three executable names share this work.

A failed load or early disposal aborts both downloads. The loader waits for caller callbacks and outstanding writes, then rolls back its own unchanged files. A later launch can retry a failed load. Reserve the two library trees against concurrent remounts and ancestor replacement during preparation and cleanup. When upgrading a persistent installation, replace the versioned system trees separately from the user workspace.

Existing identical regular files are borrowed. Different files, directories, and symlinks at payload file paths cause a collision; missing files use exclusive creation. Parent components must be directories. Reserve these payload paths while preparing Python: the shared filesystem does not provide an atomic tree swap against unrelated concurrent edits.

`dispose()` joins active loading and removes only files this program created whose bytes remain unchanged. It leaves directories, borrowed or changed files, and Python-created caches in the caller's tree. It never unregisters a Waffle program, removes a whole payload tree, or disposes the runtime; the package installer owns registration release. Call disposal after Python processes have stopped. If the caller already disposed its runtime, the program makes no further filesystem calls.

The payload unit tests cover loading, hashes, collisions, rollback, retries, and disposal races; launcher tests cover argv0. The browser acceptance suite separately qualifies the real build artifact and supported command slice on the pinned Waffle runtime.
