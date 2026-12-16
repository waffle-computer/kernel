---
"@waffle-os/runtime": patch
---

The tooling command runner (`wasiCommandPath()`) runs guests that import their memory, including `wasm32-wasip1-threads` programs and their threads, on Waffle's kernel through `createRuntime` with one read-write host directory. Without `--cwd`, the guest starts in the guest path of the host working directory when a `--dir` covers it, so the runner works as CMake's `CMAKE_CROSSCOMPILING_EMULATOR` for build-time generators.
