/** Runs each case of a list in a process of its own, because some of them never come back, and says which did harm. */
export interface Case {
  readonly name: string
  /** What should happen, for the report. */
  readonly should: string
}
/** What a case did: something it should not be able to do, and what others noticed. */
export interface Verdict { readonly found?: string; readonly damage: readonly string[] }

const AT_ONCE = 4
const LINES = 6
const LINE = 260

/** The main program of a file with cases. `one` runs a single case, in the process that was made for it. */
export async function apart<C extends Case>(file: string, cases: readonly C[], one: (chosen: C) => Promise<Verdict>, limitMs: number): Promise<void> {
  const [only, ...rest] = process.argv.slice(2)
  if (only !== undefined && rest.length === 0) {
    console.log(JSON.stringify(await one(cases[Number(only)]!).catch((error: unknown) => ({ found: `threw ${String(error).slice(0, LINE)}`, damage: [] }))))
    process.exit(0)
  }
  const verdicts: Verdict[] = []
  let next = 0
  const work = async (): Promise<void> => {
    for (let i = next++; i < cases.length; i = next++) verdicts[i] = await inProcess(file, i, limitMs)
  }
  await Promise.all(Array.from({ length: AT_ONCE }, work))
  let bad = 0
  for (const [i, { name, should }] of cases.entries()) {
    const { found, damage } = verdicts[i]!
    const isRight = !found && damage.length === 0
    if (!isRight) bad++
    console.log(isRight ? "right" : "WRONG", `${i} ${name}`, isRight ? "" : `: ${found ?? "harm to others"} (should be: ${should})`)
    for (const line of damage.slice(0, LINES)) console.log("     ", line.slice(0, LINE))
  }
  console.log(`${cases.length - bad} of ${cases.length} harmless`)
  process.exit(bad)
}

async function inProcess(file: string, index: number, limitMs: number): Promise<Verdict> {
  const child = Bun.spawn(["bun", file, String(index)], { stdout: "pipe", stderr: "pipe" })
  const limit = setTimeout(() => child.kill("SIGKILL"), limitMs)
  const [text, errors] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  clearTimeout(limit)
  const last = text.trimEnd().split("\n").at(-1)!
  if (last.startsWith("{")) return JSON.parse(last) as Verdict
  await child.exited
  return { found: child.signalCode === "SIGKILL" ? `the whole Worker stands still, for more than ${limitMs} ms` : `the Worker ended: ${errors.trim().split("\n").at(-1)?.slice(0, LINE)}`, damage: [] }
}
