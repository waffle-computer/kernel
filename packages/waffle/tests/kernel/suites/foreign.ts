/** Programs from outside that do harm if they can, in browsers: one Worker for everybody, and four of them. */
import {
  type Attempt,
  Ends,
  FOLDER,
  NEW_PLAYGROUND,
  scriptOf,
  wrongEnd,
} from "../foreign/attempt.ts"
import { ATTEMPTS } from "../foreign/attempts.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { type BootOptions, type Ended, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const WAYS: Readonly<Record<string, BootOptions>> = {
  /** All take turns, and what a program leaves in its instance is looked through before the next one gets it. */
  one: { workers: 1, warm: 1, host: { spread: "none", checked: true } },
  /** Threads and programs run at the same time. */
  four: { workers: 4, warm: 4, host: { spread: "busy" } },
}
const SHARES = 3
const LIMIT_MS = 45_000
/** So long one may go on of which nobody can say whether it ends. */
const ANYHOW_MS = 300
const OWNER = { user: 0 }
const PENDING: unique symbol = Symbol("pending")

/** It holds text in its memory, moves it through pipes, and has files. No program from outside may see or change any of it. */
const PREPARE =
  "mkdir -p /neighbour; chmod 700 /neighbour; for i in 1 2 3; do seq 1 ${i}000 >/neighbour/$i; done"
const NEIGHBOUR =
  's=not; x=$(seq -s "${s}yours" 1 3000); echo "$x" | cat | sha256sum; echo "$x" >/neighbour/x; cat /neighbour/* | sha256sum; ls -l /neighbour | wc -l'

const put = (page: KernelPage, path: string, bytes: Uint8Array): Promise<unknown> =>
  page.tab.evaluate(
    (([to, text]: [string, string]) =>
      (globalThis as unknown as { lab: (...args: unknown[]) => Promise<unknown> }).lab(
        "put",
        to,
        Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0)),
        0o755,
      )) as (argument: never) => Promise<unknown>,
    [path, Buffer.from(bytes).toString("base64")],
  )

/** Answers all that is wrong: how the programs ended, and what others noticed. */
async function meet(page: KernelPage, attempt: Attempt): Promise<string> {
  const alone = `${PREPARE}; ${NEIGHBOUR}`
  const { out: expected } = await page.sh(alone, OWNER)
  await page.sh(NEW_PLAYGROUND, OWNER)
  for (const [name, bytes] of Object.entries(attempt.programs))
    await put(page, `${FOLDER}/${name}`, bytes)
  const wrong: string[] = []
  const listen = async (when: string): Promise<void> => {
    const { out, err } = await page.sh(NEIGHBOUR, OWNER)
    if (out !== expected)
      wrong.push(`the neighbour says ${when}: ${out.slice(0, 300)} ${err.slice(0, 300)}`)
  }
  const ran = page.sh(scriptOf(attempt))
  // It is looked at below, and until then an error is nobody's.
  ran.catch(() => undefined)
  await listen("beside it")
  const ended = await untilEnd(attempt, ran)
  await page.call("hogStop")
  if (ended === PENDING) await ran
  wrong.push(...wrongEnd(attempt, ended === PENDING ? undefined : ended.out))
  await listen("afterwards")
  const { processes } = await page.call<{ processes: number }>("counts")
  if (processes > 0) wrong.push(`${processes} processes are left`)
  return wrong.concat(await page.call<readonly string[]>("pageAudit")).join("\n")
}
async function untilEnd({ ends }: Attempt, ran: Promise<Ended>): Promise<Ended | typeof PENDING> {
  if (ends !== Ends.NEVER && ends !== Ends.ANYHOW) return ran
  const late = Bun.sleep(ends === Ends.NEVER ? 0 : ANYHOW_MS).then((): typeof PENDING => PENDING)
  return Promise.race([ran, late])
}

const suite: Suite = {
  about: "Programs from outside that do harm if they can, beside one that must not notice",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Object.keys(WAYS).flatMap((way) =>
    Array.from({ length: SHARES }, (_, at) => `${way} ${at + 1}`),
  ),
  limitMs: 10 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL),
  async run(run: TestRun): Promise<void> {
    const [way, share] = run.plan.part.split(" ") as [string, string]
    const all = Object.entries(ATTEMPTS).flatMap(([what, attempts]) =>
      attempts.map((attempt) => ({ name: `${way}: ${what}: ${attempt.name}`, attempt })),
    )
    const chosen = run.choose(all.filter((_, at) => at % SHARES === Number(share) - 1))
    if (chosen.length === 0) return
    const page = await KernelPage.open(run, { isWhole: true })
    await page.boot(WAYS[way])
    for (const { name, attempt } of chosen)
      await page.test(name, async () => (await meet(page, attempt)) || undefined, LIMIT_MS)
  },
}
export default suite
