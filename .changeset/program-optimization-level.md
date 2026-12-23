---
"@waffle-os/runtime": patch
---

`stageProgram` takes an `optimizationLevel`. `ProgramOptimizationLevel.Speed` runs `wasm-opt` with `-O3` for that program, and the receipt records it. Without the option every program is still built with `-Oz`.
