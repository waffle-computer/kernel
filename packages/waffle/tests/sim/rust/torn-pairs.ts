/** Both lists of torn root records on the core in Rust. */
import { runTornPairs } from "../disk/torn-pair-list.ts"
import { diskInRustWith } from "./disk-suites.ts"

await runTornPairs(diskInRustWith)
