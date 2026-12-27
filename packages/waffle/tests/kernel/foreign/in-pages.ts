/** Runs attempts in a page, each beside somebody who must not notice. */
import { type Attempt, Ends, FOLDER, NEW_PLAYGROUND, scriptOf, wrongEnd } from "./attempt.ts"
import { type BootOptions, type Ended, KernelPage } from "../runner/kernel-page.ts"
import type { TestRun } from "../runner/test-run.ts"

export enum Way {
  /** One Worker for all, who take turns. What a program leaves in its instance is looked through before the next one gets it. */
  ONE = "one",
  /** Threads and programs run at the same time. */
  FOUR = "four",
}
const WAYS: Readonly<Record<Way, BootOptions>> = {
  [Way.ONE]: { workers: 1, warm: 1, host: { spread: "none", checked: true } },
  [Way.FOUR]: { workers: 4, warm: 4, host: { spread: "busy" } },
}
const LIMIT_MS = 45_000
/** So long one may go on of which nobody can say whether it ends. */
const ANYHOW_MS = 300
const OWNER = { user: 0 }
const PENDING: unique symbol = Symbol("pending")

/** It holds text in its memory, moves it through pipes, and has files. No program from outside may see or change any of it. */
const PREPARE =
  "umask 077; mkdir -p /neighbour; for i in 1 2 3; do seq 1 ${i}000 >/neighbour/$i; done"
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
  const ran = page.call<Ended>("shInBytes", scriptOf(attempt))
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
export interface Named {
  readonly name: string
  readonly attempt: Attempt
}
async function untilEnd({ ends }: Attempt, ran: Promise<Ended>): Promise<Ended | typeof PENDING> {
  if (ends !== Ends.NEVER && ends !== Ends.ANYHOW) return ran
  const late = Bun.sleep(ends === Ends.NEVER ? 0 : ANYHOW_MS).then((): typeof PENDING => PENDING)
  return Promise.race([ran, late])
}

/** Of the attempts whose kind is in `kinds`, or of all, those that `partOf` chooses. */
export async function attemptAll(
  run: TestRun,
  way: Way,
  partOf: (all: readonly Named[]) => readonly Named[],
  kinds?: readonly string[],
): Promise<void> {
  // It takes a second to make the programs, and each part of every suite loads this file.
  const { ATTEMPTS } = await import("./attempts.ts")
  const all = (kinds ?? Object.keys(ATTEMPTS)).flatMap((kind) =>
    ATTEMPTS[kind]!.map((attempt) => ({ name: `${way}: ${kind}: ${attempt.name}`, attempt })),
  )
  const chosen = run.choose(partOf(all))
  if (chosen.length === 0) return
  const page = await KernelPage.open(run)
  await page.boot(WAYS[way])
  for (const { name, attempt } of chosen)
    await page.test(name, async () => (await meet(page, attempt)) || undefined, LIMIT_MS)
}
