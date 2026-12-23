/** The same in V8: `LAB_CORE=rust node packages/waffle/tests/kernel/core/borders-node.ts`. */
import { readFile } from "node:fs/promises"

const file = (path: string) => ({
  text: () => readFile(path, "utf8"),
  bytes: async () => new Uint8Array(await readFile(path)),
  exists: async () => true,
})
Object.assign(globalThis, { Bun: { file, env: process.env } })
await import("./borders.ts")
