/** Shells and programs at a terminal, under Bun. Each types its lines, and all that it shows is compared. Usage: bun terminal-check.ts */
import { boot } from "./check.ts"
import { ENV, run, type Terminal } from "./driver.ts"

const HANG_MS = 8000
const PROMPT = "@> "
const LINE = "echo $((6 * 7)); clear | wc -c; exit 3\n"
const CASES: readonly (readonly [argv: readonly string[], typed: string, shown: string, code: number])[] = [
  [["/usr/bin/dash", "-i"], LINE, `${PROMPT}42\n11\n`, 3],
  // It asks for its directory without saying how much room there is, and then makes that much.
  [["/usr/bin/bash", "--norc", "--noprofile", "--noediting", "-i"], "echo $((6 * 7)); exit 3\n", `${PROMPT}42\nexit\n`, 3],
]

const host = await boot()
let bad = 0
for (const [argv, typed, shown, code] of CASES) {
  let out = ""
  const text = new TextDecoder()
  const type = (terminal: Terminal): void => terminal.type(new TextEncoder().encode(typed))
  const hang = setTimeout(() => {
    console.log("HANG", argv, JSON.stringify(out), host.describe())
    process.exit(1)
  }, HANG_MS)
  const exit = await run(host, {
    argv, env: { ...ENV, PS1: PROMPT }, cwd: "/work",
    stdout: (bytes) => void (out += text.decode(bytes, { stream: true })),
    stderr: () => {},
    terminal: { rows: 24, columns: 80, onReady: type },
  })
  clearTimeout(hang)
  if (out === shown && exit.code === code) continue
  bad++
  console.log("BAD", argv, JSON.stringify(out), exit)
}
console.log(`${CASES.length - bad} of ${CASES.length} right`)
process.exit(bad)
