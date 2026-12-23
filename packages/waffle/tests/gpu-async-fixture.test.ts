import { describe, expect, test } from "bun:test"
import { verifiedGpuAsyncFixture } from "../tooling/build-gpu-fixture.js"
const directory = process.env.GPU_FIXTURE_DIR
const wasm = directory ? verifiedGpuAsyncFixture(directory) : undefined

describe.skipIf(!wasm)(
  "real compiled C decoder under protocol controls, not native acceptance",
  () => {
    test("wasm32-wasip1 imports have no JS stream producer or unexpected custom capability", () => {
      if (!wasm) throw new Error("Missing WASM")
      const module = new WebAssembly.Module(wasm)
      expect(
        WebAssembly.Module.imports(module)
          .filter((entry) => entry.module !== "wasi_snapshot_preview1")
          .map((entry) => `${entry.module}.${entry.name}`)
          .toSorted(),
      ).toEqual([
        "runtime_gpu.append",
        "runtime_gpu.close",
        "runtime_gpu.completions",
        "runtime_gpu.open",
        "runtime_gpu.payload",
      ])
      expect(WebAssembly.Module.imports(module).every((entry) => entry.kind === "function")).toBe(
        true,
      )
    })
  },
)
