/** Without a browser: bun build --target=node --outfile=X.mjs local.ts, then node X.mjs DIR or bun X.mjs DIR */
import { readFile } from "node:fs/promises"
import { copyCosts } from "./bytes.ts"

console.table(await copyCosts((name) => readFile(`${process.argv[2]}/${name}.wasm`)))
