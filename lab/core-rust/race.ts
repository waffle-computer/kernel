/** Rust looks at files without the lock while another Worker changes their names. Usage: bun race.ts ENGINE [ROUNDS] */
import { type Engine, openLab } from "../combined/browsers.ts"
import type { Result } from "../combined/driver.ts"

const [engine = "chromium", rounds = "6"] = process.argv.slice(2) as [Engine, string?]
process.env.LAB_CORE ??= "rust-checked"
const lab = await openLab(engine)
await lab.call("boot", { workers: 4, warm: 4, host: { spread: "busy" } })
const SCRIPT = `mkdir -p race; : >race/it; core change-names 1 >/dev/null
core change-names 3000 >c & core watch-names 40000 >a & core watch-names 40000 >b & wait; cat a b c; rm -r race a b c`
const FINE = "0 torn, 0 missing, 0 failed, changes seen\n".repeat(2) + "0 wrong\n"
let bad = 0
for (let round = 0; round < Number(rounds); round++) {
  const { out, err, ms } = await lab.call<Result>("sh", SCRIPT)
  if (out !== FINE) bad++
  console.log(engine, lab.version, out === FINE ? "right" : "WRONG", Math.round(ms), "ms", out === FINE ? "" : JSON.stringify({ out, err }))
}
const audit = await lab.call<string[]>("pageAudit")
if (audit.length > 0) console.log("WRONG", audit)
await lab.close()
process.exit(bad + audit.length)
