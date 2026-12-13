# Payload copies and ownership

The counts below describe application buffers and logical byte lengths. They are
not browser heap measurements or performance claims.

| Boundary                         | Copies, aliases and lifetime                                                                                                                                                                                               | Bound or admission                                                                                                                                                                                                                  |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Program catalog and installer    | A catalog selection retains the original definition. Canonical and alias paths share one source function, download and compilation promise. Each path has a small regular marker file.                                     | Live filesystem metadata and registration must still admit every execution. Final symlink executable aliases are not granted by catalog aliases.                                                                                    |
| Runtime source to compiler       | Borrowed source receives one private snapshot before asynchronous compilation. The owned compiler entry takes that snapshot without another source copy. A successful loader replaces its source with the compiled module. | The interrupt module cache retains 16 promises; registries retain their resolved modules. Instances and guest memory remain per launch. A count limit is not a byte budget.                                                         |
| URL and admitted-store downloads | The generic URL loader collects a response. Stored-module verification clones a response for streaming compilation and full-body digest verification.                                                                      | These are the separate download and admitted-cache hardening boundaries. This audit does not remove their copies or claim a body-size bound for them.                                                                               |
| Python payload download          | The loader snapshots `python-stdlib.tgz` into one compressed buffer. The streaming tar reader fills a separate exact-sized buffer for each file. The installer retains only the files it owns for conditional removal.     | The package pins compressed length and digest, tar length, file count and total bytes. All checks finish before hydration. Up to eight independent filesystem operations run at once.                                               |
| Python failure and retry         | The first terminal failure aborts owned fetches and prevents new file work. Readers join cancellation and release locks. Preparation joins the interpreter and payload work before rollback and retry.                     | Source and archive callbacks have no abort parameter, so their work is joined. Failed filesystem cleanup remains reported and owned for a later cleanup attempt.                                                                    |
| Page write to VFS                | The page sends the bytes to the VFS kernel worker in one message, which copies them. The kernel writes them into the volume. Reads come back as a new array.                                                               | The tmpfs budget or the volume's space bounds the write.                                                                                                                                                                            |
| Guest I/O                        | A guest copies write bytes into its lane's 64 KiB payload area, and the kernel copies read bytes there for the guest to copy into its iovecs. Larger transfers move frame by frame.                                        | Revocation and filesystem quiescence precede physical worker retirement. No payload change bypasses those fences.                                                                                                                   |
| Workspace archive (`WAFDA001`)   | Export reads file data from the source volume and emits one frame per stream pull. Import copies each frame out of the incoming chunk, checks it, and writes it into a draft workspace.                                    | A frame carries at most 65,536 bytes of payload, so a data frame holds at most 65,520 file bytes. Entry and byte limits, the end-frame SHA-256, truncation and cancellation stop import before the catalog publishes the workspace. |

Archive limits default to 1,000,000 entries and 1 TiB each of logical and stored bytes;
callers can pass smaller limits to `export` and `import`.

## Metadata and importer boundary

Python borrows byte-identical existing files without replacing them, preserving
their existing metadata. New files use exclusive creation; collisions and caller
edits survive rollback. The loader verifies ancestors before conditional
removal. It writes ordinary files using the caller's filesystem defaults.

Ordinary VFS content writes preserve the existing inode and mode while advancing mtime.
Archive frames carry mode, owner IDs and times. `workspaces.import` restores them only
when the embedder supplies `restoreMetadata`. It publishes the new workspace only after
its durable sync, so a failed import leaves no catalog entry.

## One binary fetch to guest path

`packages/curl/src/curl.ts` reads `Response.body` and awaits the selected output's
`write` for each chunk. `host-command.ts` passes only the explicitly granted file
callback, the original path, actual cwd and abort signal. A page owner may implement
that callback with `runtime.filesystem.writeFile`, as the curl runtime fixture does.
The page sends the bytes to the VFS kernel worker, which writes them. The Preview 1 guest
then opens the file through its own lane and reads bytes into Wasm memory.

File output does not pass through stdout or a binary-to-text conversion. Awaited
writes provide backpressure. Cancellation or partial response failure aborts the
owned output and cancels/releases the response reader. The file owner defines what
happens to already committed partial bytes; the fixture preserves them. Neither a
successful command nor filesystem `drain()` establishes durability. Only an explicit
`flush()` or `writeFileDurable()` syncs data and metadata. Upload Blob snapshots are a separate replay
requirement, not lazy file staging authority.

## Regressions and limits

- `packages/python/tests/python-payload.unit.ts` covers stream counts, hashes,
  bounded views, peer cancellation, joined cleanup, primary errors, rollback and retry.
  `packages/python/tests/stdlib-tar.unit.ts` checks malformed headers, paths, PAX and padding.
- `packages/python/tests/python-aliases.unit.ts` covers canonical and alias selection,
  original definition identity, deduplication and shared disposal.
- `packages/waffle/tests/runtime-facade.test.ts` counts one source snapshot and checks
  shared module identity and source release after successful compilation.
- `packages/waffle/tests/workspace-archive.test.ts` and `vfs-public-archive.test.ts`
  cover archive framing, limits, backpressure, cancellation and import rollback.
- `packages/curl/tests/runtime.test.ts` covers real command/stdio admission, granted
  VFS file callbacks, partial bytes, backpressure, signals and removal/disposal fences.

The separate
Python interpreter source still follows its source-loader contract. This audit does
not qualify native persistence, device execution or allocation
behavior inside Fetch, Web Crypto or the Wasm compiler.
