/** The sweep on the core in TypeScript. It goes with that core. */
import { diskWith } from "./defects.ts"
import { conclude } from "../outcome.ts"
import { runSweep } from "./sweep-list.ts"

conclude(await runSweep(diskWith))
