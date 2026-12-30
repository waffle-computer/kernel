/** The sweep on the core in Rust. */
import { runSweep } from "../disk/sweep-list.ts"
import { diskInRustWith } from "./disk-suites.ts"

await runSweep(diskInRustWith)
