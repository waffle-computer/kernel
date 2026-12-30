/** The sweep on the core in Rust. */
import { conclude } from "../outcome.ts"
import { runSweep } from "../disk/sweep-list.ts"
import { diskInRustWith } from "./disk-suites.ts"

conclude(await runSweep(diskInRustWith))
