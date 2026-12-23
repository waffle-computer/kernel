/** `long.ts` in one engine: `LAB_CORE=rust bun lab/core-rust/long-browser.ts ENGINE`. */
import { type Engine, openLab } from "../combined/browsers.ts"
import { type PartResult, show } from "../combined/core/parts.ts"
import { LONG_PART } from "./long.ts"

const [engine = "chromium"] = process.argv.slice(2) as [Engine]
const lab = await openLab(engine)
show(`${engine} ${lab.version}`, LONG_PART, await lab.call<PartResult>("contract", LONG_PART))
await lab.close()
process.exit(0)
