/** Both lists of torn root records on the core in Rust. */
import { conclude } from "../outcome.ts"
import { runTornPairs } from "../disk/torn-pair-list.ts"
import { diskInRustWith } from "./disk-suites.ts"

conclude(await runTornPairs(diskInRustWith))
