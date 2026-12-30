/**
 * What `kernel/page/own/machine.ts` starts in Node and Bun for tests of the core in Rust. The runtime that ships there has only the
 * one in TypeScript yet, so `runner/host-in-rust.ts` puts this in the place of `kernel/page/system.ts`.
 */
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import type { GetModule } from "../../../kernel/core/source.ts"
import { System as Shipped, type SystemOptions } from "../../../kernel/page/system.ts"
import { coreBeside } from "./page-core-in-rust.ts"

/** Node's `fetch` takes no file of this computer. */
const getModule: GetModule = async (address) => ({
  module: WebAssembly.compile(await readFile(fileURLToPath(address))),
})
export const System = {
  boot: (options: SystemOptions): Promise<Shipped> =>
    Shipped.boot({ ...options, core: coreBeside(options.sources?.forkTool), getModule }),
}
