/**
 * The lane in one engine: every known command with its programs behind lanes, small programs that run JavaScript, and
 * some that attack, and the released Bun. Usage: check.ts ENGINE [cases|scripts|calls|attacks|bun]...
 */
import { openLab } from "../../combined/browsers.ts"
import { EXEC_CASES } from "../../combined/exec-cases.ts"
import { FILE_CASES } from "../../combined/file-cases.ts"
import { GUEST_NAMES } from "../../combined/guest-names.ts"
import { PROC_CASES } from "../../combined/proc-cases.ts"
import { VFORK_CASES } from "../../combined/vfork-cases.ts"
import { CASES } from "../../home/cases.ts"
import type { Engine } from "../../home/browsers.ts"
import { BUN_CASES } from "./bun/cases.ts"
import { ATTACK_SCRIPT, attacks, CALL_CASES, LANE_CASES } from "./cases.ts"

const [engine = "chromium", ...parts] = process.argv.slice(2) as [Engine, ...string[]]
const HANG_MS = Number(process.env.HANG_MS ?? 60_000)
/** Only the scripts with this text, and how often. */
const ONLY = process.env.ONLY ?? ""
const TIMES = Number(process.env.TIMES ?? 1)
/** Programs that never fork, so all of them can run behind a lane. */
const PLAIN = ["cat", "clear", "cp", "echo", "env", "find", "grep", "head", "ls", "mkdir", "rm", "seq", "sha256sum", "sort", "wc", "which", "rg"]
const OWN = ["jsguest", "costs", "costs-lane", "bun"]
/** Cases between two lines of output, which show how far it came when the page is lost. */
const AT_ONCE = 10
interface Checked { total: number; bad: unknown[]; diagnostics: string }

const lab = await openLab(engine, { guests: OWN })
const boot = (lanes: readonly string[]): Promise<number> => lab.call("boot", { guests: GUEST_NAMES.concat(OWN), workers: 3, warm: 2, runners: 2, host: { lanes, traceLanes: Boolean(process.env.TRACE) } })
const PARTS: Readonly<Record<string, () => Promise<string[]>>> = {
  async cases() {
    await boot(PLAIN)
    const all = CASES.concat(FILE_CASES, PROC_CASES, EXEC_CASES, VFORK_CASES)
    const wrong: string[] = []
    for (let from = 0; from < all.length; from += AT_ONCE) wrong.push(...right(await lab.call<Checked>("check", all.slice(from, from + AT_ONCE))))
    return wrong
  },
  async scripts() {
    await boot(["jsguest"])
    const chosen = LANE_CASES.filter(([script]) => script.includes(ONLY))
    return right(await lab.call<Checked>("check", Array.from({ length: TIMES }, () => chosen).flat()))
  },
  async calls() {
    await boot(["jsguest", "costs-lane"])
    return right(await lab.call<Checked>("check", CALL_CASES))
  },
  async bun() {
    await boot(["bun"])
    return right(await lab.call<Checked>("check", BUN_CASES))
  },
  async attacks() {
    await boot(["jsguest"])
    await lab.call("put", "/work/attack.js", Array.from(new TextEncoder().encode(ATTACK_SCRIPT)))
    const wrong: string[] = []
    for (const script of attacks(20)) wrong.push(...right(await lab.call<Checked>("check", [[script, ""], ["echo still here; ls /usr/bin | wc -l > /dev/null", "still here\n"]])))
    return wrong.concat(right(await lab.call<Checked>("check", LANE_CASES)))
  },
}
function right({ total, bad, diagnostics }: Checked): string[] {
  console.log(`${total - bad.length} of ${total} right`)
  return bad.map((each) => JSON.stringify(each).slice(0, 600)).concat(bad.length > 0 ? diagnostics.slice(0, 600) : [])
}
let bad = 0
for (const [name, part] of Object.entries(PARTS)) {
  if (parts.length > 0 && !parts.includes(name)) continue
  await lab.reload()
  let timer: ReturnType<typeof setTimeout> | undefined
  const hang = new Promise<string[]>((resolve) => {
    timer = setTimeout(async () => resolve([`HANG ${await Promise.race([lab.call("whereabouts"), Bun.sleep(1000)]).catch(String)}`]), HANG_MS)
  })
  const wrong = await Promise.race([part().then(async (found) => found.concat(await lab.call<string[]>("pageAudit"))), hang]).catch((error: unknown) => [String(error).slice(0, 2000)])
  clearTimeout(timer)
  bad += wrong.length
  console.log(engine, lab.version, name, wrong.length === 0 ? "right" : `WRONG\n${wrong.join("\n")}`)
}
await lab.close()
process.exit(bad)
