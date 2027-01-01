/** Runs the kernel's tests in Bun and in browsers. See `README.md`, or start it without arguments. */
import { standInForBuild } from "./runner/stand-in.ts"

standInForBuild()
await import("./runner/main.ts")
