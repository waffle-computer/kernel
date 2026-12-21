---
"@waffle-os/runtime": patch
---

Speed up the WebAssembly bytecode scanner in `memory/code.ts` and `interrupt/threaded-initializer.ts` with a 256-entry opcode table, inline bitwise LEB128 decoding, and zero-allocation function body scanning while preserving all validation and policy rejections.
