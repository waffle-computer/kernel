/** `long.ts` in this process: `bun lab/core-rust/long-process.ts`. */
import { show } from "../combined/core/parts.ts"
import { stopClock } from "../combined/core/world.ts"
import { Core } from "../../packages/waffle/kernel/core/core.ts"
import { coreFile } from "../../packages/waffle/tests/kernel/built-core.ts"
import { long, LONG_PART } from "./long.ts"
import { chooseCore } from "./version.ts"

stopClock()
show("bun", LONG_PART, await long(() => chooseCore(Core.RUST, coreFile)))
process.exit(0)
