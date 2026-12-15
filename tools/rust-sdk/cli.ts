import { build } from "./build.ts"

const [executable, ...args] = process.argv.slice(2)
await build({ executable, args, cwd: process.cwd() })
