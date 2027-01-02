# Compile installed programs during download

## Prior art

[WebAssembly streaming compilation](https://webassembly.github.io/spec/web-api/#dom-webassembly-compilestreaming)
takes a response. Feeding it from one reader lets the Worker hash exactly the chunks
the engine sees. A tee could queue the whole download for its slower reader.
[hash-wasm](https://github.com/Daninet/hash-wasm) embeds another Wasm module.
[incremental-sha256-hasher](https://github.com/edwinhayward/incremental-sha256-hasher)
offers incremental updates in JavaScript. The file store already has that interface
in Sha256Hasher. It hashes the 252,628,770-byte sample in about a second in Bun.

## Ownership and order

A receipt covers both packed programs and Wafflify output that still needs a rewrite.
The build adds reset and memory exports during packing. Read through the exports
to decide whether to feed the engine directly or collect an input for the existing
rewrite. Keep the import declaration for the private memory limits. Only trust
the build's metadata after size and SHA-256 match.

The catalog owns one load for every name, including preload. A program Worker
compiles without adopting. The page vouches, keeps the result in the numbered
module cache and tells every Worker before marking the row ready and publishing
the file's digest. A lost compiler thus fails an ordinary Worker call. There is
no number waiting for a result that died with it. The ready mark matters because
a receipt or a saved copy alone can also have a number.

A file read can ask the source again. Verify the bytes before filling the file.
Taking over an installed file already replaces its contents with a pending source.

## Threat model and non-goals

Reject corrupt, incomplete, substituted and oversized responses. The page and
its receipts are trusted. Guest writes invalidate file identity as before.
Forks need bytes for later copies. Adapters, scripts, host runtimes and programs
without receipts keep their existing loader. No change to the guest ABI or disk format.

## Delivery and checks

Ship loading, publication and file reads together. Exercise concurrent starts,
preload, a lost compiler, failed downloads and retries, copies, threads and saved
volumes. Compare time to first output in the three browser engines. Check the
large program on WebKit against a 600 MB peak and run the kernel and quality suites.
