// Runs the shared shell cases under Bun: bun shell/cases.ts [home|away|stay|alone] [fresh]
// Cases that change files are left out: this lab's tree is read-only.
import { CASES } from "../../home/cases.ts"

const WRITES = /mkdir|ln -s|> t;|> s;|chmod/
// Bun drops a "--" that directly follows the script name, so there is always a flag before it.
const flags = process.argv.length > 2 ? process.argv.slice(2) : ["home"]
let bad = 0
let ran = 0
const run = async ([script, out, status = 0]: (typeof CASES)[number]) => {
  const child = Bun.spawn(["bun", `${import.meta.dir}/try.ts`, ...flags, "--", "dash", "-c", script], { stdout: "pipe", stderr: "pipe" })
  const text = await new Response(child.stdout).text()
  ran++
  try {
    const got = JSON.parse(text)
    const code = got.status & 127 ? 128 + (got.status & 127) : got.status >> 8
    if (got.output.replace(/^(dash: .*not found|Terminated)\n/m, "") === out && code === status && got.audit.length === 0) return
  } catch {}
  bad++
  console.log("BAD", JSON.stringify(script), "expected", JSON.stringify(out), status, "got", text.replaceAll("\n", "").slice(0, 300))
}
const cases = CASES.filter(([script]) => !WRITES.test(script))
for (let i = 0; i < cases.length; i += 4) await Promise.all(cases.slice(i, i + 4).map(run))
console.log(`${flags.join(" ")}: ${ran - bad} of ${ran} right, ${CASES.length - ran} left out`)
