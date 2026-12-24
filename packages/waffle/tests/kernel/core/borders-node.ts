/**
 * The same in V8. Node takes no enums, so it gets a bundle: `bun build packages/waffle/tests/kernel/core/borders-node.ts
 * --target=node --outfile=FILE && LAB_CORE=rust node FILE`.
 */
import { readFile } from "node:fs/promises"

const file = (path: string) => ({ bytes: async () => new Uint8Array(await readFile(path)) })
Object.assign(globalThis, { Bun: { file, env: process.env } })
await import("./borders.ts")
