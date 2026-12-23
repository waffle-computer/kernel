/** Programs with threads, and the released `git` and `rg`, in one engine. Usage: browser.ts ENGINE [one|usual|busy|park|opfs]... */
import { openLab } from "../combined/browsers.ts"
import type { Cases } from "../combined/check.ts"
import { GUEST_NAMES } from "../combined/guest-names.ts"
import type { Engine } from "../home/browsers.ts"
import { GIT_CASES } from "./git-cases.ts"
import { SHORT_TURNS, THREAD_CASES } from "./thread-cases.ts"

const [engine = "chromium", ...wanted] = process.argv.slice(2) as [Engine, ...string[]]
const HANG_MS = Number(process.env.HANG_MS ?? 45_000)
/** Only the cases with one of these words, some times over. */
const ONLY = process.env.ONLY?.split(",")
const TIMES = Number(process.env.TIMES ?? 1)
const chosen = (cases: Cases): Cases => Array.from({ length: TIMES }, () => cases.filter(([script]) => !ONLY || ONLY.some((word) => script.includes(word)))).flat()
const WAYS: Readonly<Record<string, object>> = {
  /** One Worker to begin with, so every thread but the first has to wait for a new one, or takes turns. They are so short that a long call never gets done in one. */
  one: { workers: 1, host: SHORT_TURNS },
  /** What a page gets that asks for nothing: others come when they are wanted, and end soon. */
  usual: { restMs: 200 },
  busy: { workers: 6, warm: 4 },
  opfs: { workers: 6, warm: 4, volume: "threads" },
  /** Each thread needs a Worker here, and one case makes 32. */
  park: { workers: 40, warm: 6, wait: "park", host: { spread: "none" } },
}
interface Checked { total: number; bad: unknown[]; diagnostics: string }

const lab = await openLab(engine, { guests: ["threads"], entries: `${import.meta.dir}/../terminals` })
let bad = 0
for (const [way, options] of Object.entries(WAYS)) {
  if (wanted.length > 0 && !wanted.includes(way)) continue
  await lab.reload()
  let timer: ReturnType<typeof setTimeout> | undefined
  const hang = new Promise<never>((_, reject) => {
    timer = setTimeout(async () => {
      const where = await Promise.race([lab.call("whereabouts"), Bun.sleep(1000)]).catch(String)
      const what = await Promise.race([lab.call("describe"), Bun.sleep(1000)]).catch(String)
      reject(new Error(`HANG ${where}\n${what}`))
    }, HANG_MS)
  })
  try {
    await Promise.race([check(way, options), hang])
  } catch (error) {
    bad++
    console.log(engine, way, "FAILED", String(error).slice(0, 4000))
  }
  clearTimeout(timer)
}
await lab.close()
process.exit(bad)

async function check(way: string, options: object): Promise<void> {
  await lab.call("boot", { guests: GUEST_NAMES.concat("threads"), ...options })
  for (const [name, cases] of Object.entries({ git: GIT_CASES, threads: THREAD_CASES })) {
    const { total, bad: wrong, diagnostics } = await lab.call<Checked>("check", chosen(cases))
    const audit = await lab.call<string[]>("pageAudit")
    bad += wrong.length + audit.length
    console.log(engine, lab.version, way, name, `${total - wrong.length} of ${total} right`, JSON.stringify(audit), JSON.stringify(await lab.call("counters")), wrong.map((each) => `\n${JSON.stringify(each).slice(0, 700)}`).join(""), diagnostics.slice(0, 600))
  }
}
