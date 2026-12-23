/**
 * How much memory a page has while it runs short commands for a long time. One line per round goes to OUT.
 * Usage: bun growth.ts ENGINE OUT.jsonl COMMANDS NAME=DIRECTORY... where `freeze.ts` has built each directory.
 */
import { appendFile } from "node:fs/promises"
import { type Engine, openLab } from "./browsers.ts"

const [engine, out, wanted, ...named] = process.argv.slice(2) as [Engine, string, string, ...string[]]
const EACH = 200
const PER_TURN = 10
const HANG_MS = 60_000
/** Ten programs each time around, as people type them. */
const SCRIPT = `i=0; while [ $i -lt ${EACH} ]; do clear >/dev/null; cat /dev/null; echo $i | wc -c >/dev/null; seq 1 10 | sort -r >/dev/null; mkdir d; : >d/f; ls d >/dev/null; rm -rf d; sh -c :; head -n 1 /etc/passwd >/dev/null; x=$(echo $i); i=$((i+1)); done; echo $x`

async function grow(name: string, directory: string): Promise<readonly number[]> {
  const lab = await openLab(engine, { dist: `${directory}/dist`, programs: `${directory}/programs` })
  const found: number[] = []
  try {
    await lab.call("boot", {})
    await lab.call("sh", "echo root:x:0:0 >/etc/passwd")
    for (let commands = 0; commands < Number(wanted); commands += EACH * PER_TURN) {
      const got = await Promise.race([lab.call<{ out: string; ms: number }>("sh", `cd /tmp; ${SCRIPT}`), Bun.sleep(HANG_MS)])
      if (got?.out !== `${EACH - 1}\n`) throw new Error(`${name}: ${JSON.stringify(got)}`)
      const mib = await lab.memory()
      found.push(mib)
      await appendFile(out, `${JSON.stringify({ engine, version: lab.version, name, commands: commands + EACH * PER_TURN, ms: got.ms, mib })}\n`)
    }
  } finally {
    await lab.close()
  }
  return found
}
for (const argument of named) {
  const [name, directory] = argument.split("=") as [string, string]
  const found = await grow(name, directory)
  const at = (share: number): string => found[Math.min(found.length - 1, Math.floor(found.length * share))]!.toFixed(0)
  console.log(engine, name, `MiB after ${EACH * PER_TURN} commands ${at(0)}, a quarter ${at(0.25)}, half ${at(0.5)}, end ${at(1)}, most ${Math.max(...found).toFixed(0)}`)
}
process.exit(0)
