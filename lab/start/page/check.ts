/** The shell scripts of `lab/home`, started as a page would ship it: right output, and every kept instance like a new one. */
import { CASES } from "../../home/cases.ts"
import { Runtime, type StartOptions } from "../runtime.ts"
import packed from "packed-programs"

const ROUNDS = 2
const query = new URLSearchParams(location.search)
/** A program that another one reads as a file, and forks of a shell inside a shell. */
const MORE: typeof CASES = [
  ["head -c 4 /usr/bin/clear | wc -c", "4\n"],
  ["wc -c < /usr/bin/which", `${packed.find(({ id }) => id === "which")!.size}\n`],
  ["cp /usr/bin/clear c && ./c && rm c", "\u001b[H\u001b[2J\u001b[3J"],
  ["(sh -c '(echo in; exit 3)'; echo $?) | cat", "in\n3\n"],
]
async function all(options: Partial<StartOptions>): Promise<{ right: number; wrong: string[] }> {
  const runtime = new Runtime({ programs: packed, base: "/start/", checked: true, ...options })
  const wrong: string[] = []
  let right = 0
  for (let round = 0; round < ROUNDS; round++) {
    for (const [script, out, status = 0] of CASES.concat(MORE)) {
      const got = await runtime.sh(["-c", script])
      if (got.out === out && got.status === status && !/ (taken|put back): /.test(got.err)) right++
      else wrong.push(`${script}: ${JSON.stringify(got).slice(0, 600)}`)
    }
  }
  await runtime.stop()
  return { right, wrong }
}
async function report(): Promise<unknown> {
  const together = await all({ volume: "check" })
  const inTurn = await all({ volume: "check", inTurn: true })
  const inMemory = await all({})
  const warm = await all({ volume: "check", warm: { programs: ["clear", "cat"], script: "clear; clear", times: 3 } })
  const four = await all({ workers: 4 })
  return { together, inTurn, inMemory, warm, four }
}
const post = (body: object): Promise<unknown> => fetch("/result", { method: "POST", body: JSON.stringify({ run: query.get("run"), ...body }) })
report().then((modes) => post({ modes }), (error: unknown) => post({ error: `${String(error)} ${(error as Error).stack}` }))
