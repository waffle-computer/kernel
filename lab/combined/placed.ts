/**
 * A file that is larger than the memory for files, written and read with calls that name the place. Only the program may
 * wait for the disk then, and not its Worker. Usage: bun placed.ts ENGINE
 */
import { type Engine, openLab } from "./browsers.ts"

const [engine = "chromium"] = process.argv.slice(2) as [Engine]
/** Of 4 KiB each. */
const PAGES = 1024
const MIB = 12
type Numbers = Readonly<Record<string, number>>
const lab = await openLab(engine)
let bad = 0
for (const wait of ["suspend", "park"]) {
  await lab.reload()
  await lab.call("boot", { volume: `placed-${wait}`, pages: PAGES, wait, host: { spread: "none" }, ...(wait === "park" && { workers: 8, warm: 2 }) })
  const [counters, disk] = [await lab.call<Numbers>("counters"), await lab.call<Numbers>("disk")]
  const got = await lab.call<{ out: string; err: string }>("sh", `files placed big ${MIB}`)
  // The disk Worker tells its numbers with each commit.
  await lab.call("sh", "echo done >done; sync")
  const [after, diskAfter] = [await lab.call<Numbers>("counters"), await lab.call<Numbers>("disk")]
  const [waits, pagesIn] = [after.suspends! - counters.suspends!, diskAfter.pagesIn! - disk.pagesIn!]
  const isRight = got.out === "right\n" && pagesIn > 0 && (wait === "park" || waits >= MIB)
  if (!isRight) bad++
  console.log(engine, lab.version, wait, isRight ? "right" : "WRONG", JSON.stringify({ ...got, waits, pagesIn }))
}
await Promise.race([lab.close(), Bun.sleep(5000)])
process.exit(bad)
