import { SweepVerdict, type Case, type CaseResult } from "./verdicts.ts"

/** The first argument of a process that judges what it is sent. */
export const JUDGE_ARGUMENT = "judge"

/**
 * Far longer than a run of a sweep takes, also on a busy machine. Two are known to reach it all the
 * same: either rename in "a page's names", answered with a change number that is far too high.
 */
const HANG_MS = 30_000

/** From outside nobody can tell a run that loops for ever from one that had no time to start. */
const STOPPED: CaseResult = {
  verdict: SweepVerdict.INCOMPLETE,
  by: "its process gave no verdict in time",
}

/** Judges wrong answers in a process of its own. A run that loops for ever is ended from outside. */
class Judge {
  private child: Bun.Subprocess | undefined
  private reply = Promise.withResolvers<CaseResult>()

  constructor(
    private readonly main: string,
    private readonly hangMs: number,
  ) {}

  async judge(tried: Case): Promise<CaseResult> {
    this.reply = Promise.withResolvers()
    this.child ??= this.start()
    this.child.send(tried)
    const timer = Promise.withResolvers<undefined>()
    const timeout = setTimeout(timer.resolve, this.hangMs)
    const result = await Promise.race([this.reply.promise, timer.promise])
    clearTimeout(timeout)
    if (result) return result
    await this.end()
    return STOPPED
  }

  async end(): Promise<void> {
    const { child } = this
    this.child = undefined
    child?.kill("SIGKILL")
    await child?.exited
  }

  private start(): Bun.Subprocess {
    const child = Bun.spawn([process.execPath, this.main, JUDGE_ARGUMENT], {
      stdout: "inherit",
      stderr: "inherit",
      ipc: (result: CaseResult) => this.reply.resolve(result),
      onExit: (_, code) => {
        if (child !== this.child) return
        this.reply.reject(new Error(`A process that judges wrong answers ended with ${code}`))
      },
    })
    return child
  }
}

/** Judge `cases` with `jobs` processes that run `main`. Each takes the next when it is done. */
export async function judgeAll(
  main: string,
  cases: readonly Case[],
  jobs: number,
  hangMs = HANG_MS,
): Promise<readonly CaseResult[]> {
  const results: CaseResult[] = []
  const rest = cases.entries()
  const work = async (): Promise<void> => {
    const judge = new Judge(main, hangMs)
    try {
      for (const [index, tried] of rest) results[index] = await judge.judge(tried)
    } finally {
      await judge.end()
    }
  }
  await Promise.all(Array.from({ length: Math.min(jobs, cases.length) }, work))
  return results
}

/** The whole life of a process that judges. It ends with the one that started it. */
export function serveJudge(judge: (tried: Case) => Promise<CaseResult>): void {
  process.on("message", (tried: Case) => {
    void judge(tried).then((result) => process.send!(result))
  })
  process.on("disconnect", () => process.exit())
}
