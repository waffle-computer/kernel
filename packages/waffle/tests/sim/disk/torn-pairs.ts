/** Both lists of torn root records on the core in TypeScript. It goes with that core. */
import { diskWith } from "./defects.ts"
import { conclude } from "../outcome.ts"
import { runTornPairs } from "./torn-pair-list.ts"

conclude(await runTornPairs(diskWith))
