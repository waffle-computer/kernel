// A long shell loop with many idle Workers around, to see whether anything stalls or grows.
import { EXPECTED, SCRIPT } from "../shell/script.ts"
import { summary, System } from "../shell/page.ts"
import type { Idle } from "../shell/worker.ts"

interface Request {
  readonly idle: Idle
  readonly workers?: number
  readonly seconds?: number
  readonly batch?: number
}
const loop = (count: number, body: string) => `i=0; while [ $i -lt ${count} ]; do ${body}; i=$((i+1)); done`

;(globalThis as any).runBench = async ({ idle, workers = 16, seconds = 15, batch = 100 }: Request) => {
  const system = await System.start({ workers, idle })
  const memory = async () => Math.round((await (globalThis as any).contentMemory()).pssKiB / 1024)
  const perCommand: number[] = []
  const pss: number[] = [await memory()]
  const cats = Array.from({ length: workers - 3 }, () => "cat").join(" | ")
  const end = performance.now() + seconds * 1000
  let worst = 0
  while (performance.now() < end) {
    const { ms, status } = await system.shell(loop(batch, "clear"))
    if (status !== 0) throw new Error(`status ${status}`)
    perCommand.push(ms[0]! / batch)
    worst = Math.max(worst, ms[0]!)
    if (perCommand.length % 5 > 0) continue
    // Wake every Worker and give each a dead program to collect.
    const wide = await system.shell(`echo x | ${cats}`)
    if (wide.output !== "x\n") throw new Error(`wrong: ${wide.output}`)
    if (perCommand.length % 20 === 0) pss.push(await memory())
  }
  const check = await system.shell(SCRIPT)
  if (check.output !== EXPECTED || check.audit.length > 0) throw new Error(`wrong: ${JSON.stringify(check)}`)
  pss.push(await memory())
  const tenth = Math.max(1, Math.floor(perCommand.length / 10))
  system.stop()
  return {
    idle,
    workers,
    commands: perCommand.length * batch,
    first: summary(perCommand.slice(0, tenth)),
    last: summary(perCommand.slice(-tenth)),
    all: summary(perCommand),
    slowestBatchMs: Math.round(worst),
    pssMiB: pss.length > 12 ? pss.filter((_, i) => i % Math.ceil(pss.length / 12) === 0).concat(pss.at(-1)!) : pss,
  }
}
