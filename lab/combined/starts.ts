/**
 * Workers that are ended while they start. Usage: bun starts.ts ENGINE [ROUNDS] [WAY...]
 * Every one must be buried, its number must work again, and a shell with background jobs must go on.
 */
import { type Engine, openLab } from "./browsers.ts"

const [engine = "chromium", rounds = "60", ...wanted] = process.argv.slice(2) as [Engine, string?, ...string[]]
const WAYS: Readonly<Record<string, object>> = {
  stages: { workers: 6, warm: 3, host: { spread: "stages" } },
  park: { workers: 24, warm: 8, wait: "park" },
}
/** Never in use otherwise: the page takes the lowest free number, and the scripts need fewer. */
const NUMBER = 30
const LONGEST_START_MS = 60
const LIMIT_MS = 5000
const SCRIPT = "(seq 1 3000 | sort -r | cat | head -n 1) & (seq 1 3000 | sort -r | cat | head -n 1) & wait"

let bad = 0
for (const way of wanted.length > 0 ? wanted : Object.keys(WAYS)) {
  const lab = await openLab(engine)
  const within = async <T>(what: string, work: Promise<T>): Promise<T> => {
    const got = await Promise.race([work.then((value) => ({ value })), Bun.sleep(LIMIT_MS)])
    if (!got) throw new Error(`HANG in ${what}\n${await Promise.race([lab.call("whereabouts"), Bun.sleep(1000)])}`)
    return got.value
  }
  let round = 0
  try {
    await lab.call("boot", WAYS[way])
    for (; round < Number(rounds); round++) {
      const started = lab.call("start", NUMBER)
      // After a failure the page closes under it.
      started.catch(() => {})
      await Bun.sleep(Math.random() * LONGEST_START_MS)
      const marked = round % 2 === 0
      await within(marked ? "a marked kill" : "an unmarked kill", lab.call("kill", NUMBER, marked))
      await within("the start of an ended Worker", started)
      if (round % 6 !== 0) continue
      const { out } = await within("a shell", lab.call<{ out: string }>("sh", SCRIPT))
      if (out !== "999\n999\n") throw new Error(`wrong output ${JSON.stringify(out)}`)
    }
    await within("a last start", lab.call("start", NUMBER))
    const wrong = await within("the check of the tables", lab.call<string[]>("pageAudit"))
    if (wrong.length > 0) throw new Error(wrong.join("\n"))
    console.log(engine, lab.version, way, `${round} Workers ended while they started, all buried`)
  } catch (error) {
    bad++
    console.log(engine, lab.version, way, `FAILED in round ${round}:`, String(error).slice(0, 1500))
  }
  await Promise.race([lab.close(), Bun.sleep(LIMIT_MS)])
}
process.exit(bad)
