/** Every attempt beside a program that must not notice. Here all take turns in one Worker, `suites/foreign.ts` gives them more. */
import { expect } from "bun:test"
import { sh } from "../../../kernel/worker/driver.ts"
import { testPrograms } from "../program-tests.ts"
import { Neighbourhood, OWNER } from "../worker/neighbour.ts"
import { type Attempt, Ends, FOLDER, NEW_PLAYGROUND, scriptOf, wrongEnd } from "./attempt.ts"
import { ATTEMPTS } from "./attempts.ts"

/** How long one runs that never ends, or may not. */
const SHORT_MS = 400
/** Only what hangs takes so long. */
const HANG_MS = 30_000

let shared: Neighbourhood | undefined
/** What the kernel says about programs that it had to end. */
const said: string[] = []
/** One system for all, so that what one attempt leaves behind can harm the next ones. */
async function open(): Promise<Neighbourhood> {
  shared ??= await Neighbourhood.open({ diagnostic: (line) => said.push(line) })
  return shared
}
async function run(attempt: Attempt): Promise<string[]> {
  const n = await open()
  said.length = 0
  const { files } = n.host
  await sh(n.host, NEW_PLAYGROUND, OWNER)
  for (const [name, bytes] of Object.entries(attempt.programs))
    await files.put(`${FOLDER}/${name}`, bytes, 0o755)
  const mayStay = attempt.ends === Ends.NEVER || attempt.ends === Ends.ANYHOW
  const { result, wrong } = await n.beside(scriptOf(attempt), mayStay ? SHORT_MS : HANG_MS)
  const all = wrongEnd(attempt, result?.out).concat(wrong)
  return all.length === 0 ? all : all.concat(said.slice(0, 20))
}
for (const [what, attempts] of Object.entries(ATTEMPTS))
  for (const attempt of attempts)
    testPrograms(
      `${what}: ${attempt.name}`,
      async () => {
        expect(await run(attempt)).toEqual([])
      },
      2 * HANG_MS,
    )
