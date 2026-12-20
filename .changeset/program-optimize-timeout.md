---
"@waffle-os/runtime": patch
---

Raise the default `wasm-opt` timeout in `@waffle-os/runtime/tooling` to 30 minutes (`DEFAULT_OPTIMIZER_TIMEOUT_MS`) and add optional bounded `timeoutMs` / `optimizerTimeoutMs` overrides (up to `MAX_OPTIMIZER_TIMEOUT_MS`) for large Wasm modules.
