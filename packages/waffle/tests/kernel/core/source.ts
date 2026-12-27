/** The core in Rust for a system that a test starts. */
import { compileForLanes, loadModules } from "../../../kernel/core/load.ts"
import { PageInRust } from "../../../kernel/core/page-in-rust.ts"
import type { BytesOf, CoreSource } from "../../../kernel/core/source.ts"

export const sourceOf = (bytesOf: BytesOf): CoreSource => ({
  addressOf: (file) => file,
  getModule: async (file) => ({ module: WebAssembly.compile(await bytesOf(file)) }),
  loadModules,
  compileForLanes,
  PageInRust,
})
