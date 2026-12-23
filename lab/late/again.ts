/** Scripts in turn, again and again in one engine, and how often each one answered what. Usage: bun again.ts ENGINE WAY SECONDS SCRIPT... */
import { type Engine, openLab } from "../combined/browsers.ts"

const [engine = "chromium", way = "usual", seconds = "30", ...scripts] = process.argv.slice(2) as [Engine, string?, string?, ...string[]]
const WAYS: Readonly<Record<string, object>> = {
  usual: {},
  stages: { workers: 4, warm: 4, host: { spread: "stages" } },
  park: { workers: 24, warm: 8, wait: "park", host: { spread: "stages" } },
}
interface Result { readonly out: string; readonly err: string; readonly status: number }
const lab = await openLab(engine, { entries: import.meta.dir, guests: ["late"] })
const answers = new Map<string, number>()
try {
  await lab.call("boot", WAYS[way])
  const end = performance.now() + Number(seconds) * 1000
  for (let turn = 0; performance.now() < end; turn++) {
    const which = turn % scripts.length
    const { out, err, status } = await lab.call<Result>("sh", scripts[which]!)
    const answer = `${which} ${JSON.stringify([out, err, status])}`
    answers.set(answer, (answers.get(answer) ?? 0) + 1)
  }
} finally {
  await lab.close()
}
for (const [answer, count] of Array.from(answers).toSorted()) console.log(count, answer.slice(0, 2000))
process.exit(answers.size === scripts.length ? 0 : 1)
