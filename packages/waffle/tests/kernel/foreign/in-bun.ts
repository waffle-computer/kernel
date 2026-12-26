/** Tests of attempts, each beside a program that must not notice. In Bun all take turns in one Worker, `in-pages.ts` gives them more. */
import { sh } from "../../../kernel/worker/driver.ts"
import { testReleased } from "../program-tests.ts"
import { Neighbourhood, OWNER } from "../worker/neighbour.ts"
import { type Attempt, Ends, FOLDER, NEW_PLAYGROUND, scriptOf, wrongEnd } from "./attempt.ts"
import { shInBytes } from "./in-bytes.ts"

/** How long one runs that never ends, or may not. */
const SHORT_MS = 200
/** Only what hangs takes so long. */
const HANG_MS = 30_000

let shared: Neighbourhood | undefined
/** What the kernel says about programs that it had to end. */
const said: string[] = []
/** One system for all, so that what one attempt leaves behind can harm the next ones. */
async function open(): Promise<Neighbourhood> {
  if (shared) return shared
  const system = await Neighbourhood.open({ diagnostic: (line) => said.push(line) })
  system.root.mkdir(FOLDER)
  shared = system
  return shared
}
async function run(attempt: Attempt): Promise<string[]> {
  const n = await open()
  said.length = 0
  await sh(n.host, NEW_PLAYGROUND, OWNER)
  for (const [name, bytes] of Object.entries(attempt.programs))
    n.root.put(`${FOLDER}/${name}`, bytes, 0o755)
  const mayStay = attempt.ends === Ends.NEVER || attempt.ends === Ends.ANYHOW
  const { result, wrong } = await n.beside(
    scriptOf(attempt),
    mayStay ? SHORT_MS : HANG_MS,
    shInBytes,
  )
  const all = wrongEnd(attempt, result?.out).concat(wrong)
  return all.length === 0 ? all : all.concat(said.slice(0, 20))
}
export function testAttempts(what: string, attempts: readonly Attempt[]): void {
  for (const attempt of attempts)
    testReleased(
      `${what}: ${attempt.name}`,
      async () => {
        const wrong = await run(attempt)
        // The comparison of `expect` would leave out most of a long text.
        if (wrong.length > 0) throw new Error(wrong.join("\n"))
      },
      2 * HANG_MS,
    )
}
