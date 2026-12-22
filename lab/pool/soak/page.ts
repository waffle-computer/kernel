// A long shell loop with many idle Workers around, to see whether anything stalls, fails or grows.
import { EXPECTED, SCRIPT } from "../shell/script.ts"
import { loop, summary, System, VARIANTS } from "../shell/page.ts"

interface Request {
  readonly variant: string
  readonly workers?: number
  readonly seconds?: number
  readonly batch?: number
}

;(globalThis as any).runBench = async ({ variant, workers = 12, seconds = 7, batch = 50 }: Request) => {
  const system = await System.start({ ...VARIANTS[variant], workers })
  const memory = async () => Math.round((await (globalThis as any).contentMemory()).pssKiB / 1024)
  const perCommand: number[] = []
  const pss: number[] = [await memory()]
  const cats = Array.from({ length: workers - 3 }, () => "cat").join(" | ")
  const end = performance.now() + seconds * 1000
  let failed: string | undefined
  let programs = 0
  try {
    while (performance.now() < end) {
      const { ms, status } = await system.shell(loop(batch, "clear"))
      if (status !== 0) throw new Error(`status ${status}`)
      programs += batch + 1
      perCommand.push(ms[0]! / batch)
      if (perCommand.length % 5 > 0) continue
      // Wake every Worker and give each a dead program to collect.
      const wide = await system.shell(`echo x | ${cats}`)
      if (wide.output !== "x\n") throw new Error(`wrong: ${wide.output} ${wide.status}`)
      programs += workers - 2
      const check = await system.shell(SCRIPT)
      if (check.output !== EXPECTED || check.audit.length > 0) throw new Error(`wrong: ${JSON.stringify(check)}`)
      programs += 26
      if (perCommand.length % 20 === 0) pss.push(await memory())
    }
  } catch (error) {
    failed = String((error as Error).message ?? error).slice(0, 200)
  }
  pss.push(await memory())
  const tenth = Math.max(1, Math.floor(perCommand.length / 10))
  system.stop()
  return {
    variant,
    workers,
    failed,
    programs,
    firstTenth: summary(perCommand.slice(0, tenth)),
    lastTenth: summary(perCommand.slice(-tenth)),
    slowestBatchMs: Math.round(Math.max(...perCommand) * batch),
    pssMiB: pss.length > 10 ? pss.filter((_, i) => i % Math.ceil(pss.length / 10) === 0).concat(pss.at(-1)!) : pss,
  }
}
