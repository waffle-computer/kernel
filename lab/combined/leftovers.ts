/**
 * Whether anything of a program is left for the next one. Every instance is compared with one that never ran, all of its
 * memory and each global, when it is given back and again when it is taken. Usage: bun leftovers.ts [cases|large|itself|rest]
 */
import { CASES } from "../home/cases.ts"
import { boot } from "./check.ts"
import { type Result, sh } from "./driver.ts"
import { EXEC_CASES } from "./exec-cases.ts"
import { FILE_CASES, type Script } from "./file-cases.ts"
import { PYTHON_MODULES } from "./places.ts"
import { PROC_CASES } from "./proc-cases.ts"
import { PYTHON_CASES, STARTER_CASES } from "./starter-cases.ts"
import type { SuspendHost } from "./suspend-host.ts"
import { VFORK_CASES } from "./vfork-cases.ts"

const HANG_MS = 15_000
let bad = 0
async function run(host: SuspendHost, script: string): Promise<Result> {
  const hang = setTimeout(() => {
    console.log("HANG", script, host.describe())
    process.exit(1)
  }, HANG_MS)
  const got = await sh(host, script)
  clearTimeout(hang)
  return got
}
function expect(what: string, right: boolean, found: unknown = ""): void {
  if (!right) bad++
  console.log(right ? "right" : "WRONG", what, right ? "" : JSON.stringify(found)?.slice(0, 1500))
}

/** Programs that end well, end badly and are cut off, one after the other and side by side. */
const ENDS: readonly Script[] = [
  ["for p in cat cp env head ls mkdir rm seq sort wc grep find rg sha256sum which clear; do for i in 1 2; do $p --no-such-option </dev/null >/dev/null 2>&1; $p </dev/null >/dev/null 2>&1; done; done; echo done", "done\n"],
  ["seq 1 100000 | head -n 1; seq 1 100000 | cat | head -n 1", "1\n1\n"],
  ["p=; for i in 1 2 3; do cat /dev/zero >/dev/null & p=\"$p $!\"; memory stray exit & done; memory clean; kill $p; wait; memory clean; echo a | cat", "clean\nclean\na\n"],
  ["for i in 1 2 3 4; do (memory grow $i; memory clean) & done | sort; memory clean", `${"clean\n".repeat(4)}${"zeros\n".repeat(4)}clean\n`],
  // The memory is larger than the program believes, so nothing stops it there.
  ["memory grow 9; memory beyond 5; echo $?; memory clean; memory grow 9", "zeros\n4\nclean\nzeros\n"],
  [`dash -c 'x=$(seq 1 3000); f() { [ $1 -gt 0 ] && f $(($1 - 1)); }; f 300; echo \${#x}'; dash -c 'echo \${x-none}; exit 3'; echo $?`, "13892\nnone\n3\n"],
]
async function usual(): Promise<void> {
  const host = await boot(undefined, { checked: true, diagnostic: () => {} })
  const cases = CASES.concat(FILE_CASES, PROC_CASES, EXEC_CASES, VFORK_CASES, STARTER_CASES, ENDS)
  for (const [script, out, status = 0] of cases) {
    const got = await run(host, script)
    if (got.out !== out || got.status !== status) expect(script, false, got)
  }
  const { counts } = host.slots
  expect(`${counts.checked} comparisons in ${cases.length} scripts: ${counts.made} instances made, ${counts.reused} runs in a kept one, ${counts.dropped} dropped`, counts.wrong.length === 0 && counts.checked > 300, counts)
}

const PYTHON_LIB = "/usr/local/lib/python3.15"
async function installPython(host: SuspendHost): Promise<void> {
  const files = await new Bun.Archive(await Bun.file(PYTHON_MODULES).bytes()).files()
  for (const [path, file] of files) await host.files.put(path.replace("Lib", PYTHON_LIB), await file.bytes())
  host.files.makeDirs(`${PYTHON_LIB}/lib-dynload`)
}
/** Programs that are too large to be kept otherwise. */
const LARGE: readonly Script[] = [
  ["bash -c 'declare -A a; for i in {1..200}; do a[$i]=$((i * i)); done; f() { local x=$1; [ $x -gt 0 ] && f $((x - 1)); }; f 100; echo ${#a[@]} ${a[14]}'", "200 196\n"],
  ["bash -c 'echo $(echo one) ${a[14]-none}; exit 4'; echo $?", "one none\n4\n"],
  ["for i in 1 2; do python -c 'import json, re; print(len(json.dumps(list(range(20000)))), re.sub(\"a+\", \"b\", \"caat\"))'; done", "128890 cbt\n128890 cbt\n"],
  ["python -c 'import sys; sys.exit(5)'; echo $?; python -c 'raise SystemError' 2>/dev/null; echo $?", "5\n1\n"],
]
async function large(): Promise<void> {
  const host = await boot(undefined, { checked: true, diagnostic: () => {}, kept: { slots: 12, pages: 8000, grown: 1000 } })
  await installPython(host)
  for (const [script, out] of LARGE.concat(PYTHON_CASES)) {
    const got = await run(host, script)
    const { counts } = host.slots
    expect(`${script.slice(0, 40)}… ${counts.reused} runs in a kept one, ${counts.dropped} dropped`, got.out === out && counts.wrong.length === 0, { got, counts })
  }
  expect("large programs ran in kept instances", host.slots.counts.reused >= 6 && host.slots.counts.dropped === 0, host.slots.counts)
}

/** The check itself: one changed byte far away from everything must be found. */
async function itself(): Promise<void> {
  const host = await boot(undefined, { checked: true, diagnostic: () => {} })
  await run(host, "clear >/dev/null")
  const { slots } = host
  const program = await host.programFor("clear")
  const image = slots.take(program)!
  slots.give(image)
  slots.tidy()
  image.place.guest.bytes[4242] = 1
  slots.take(program)
  expect("a changed byte is found", slots.counts.wrong.length === 1 && slots.counts.wrong[0]!.includes("at address 4240"), slots.counts)
}

/** After a pause only what was used last is kept, and programs still run as before. A shorter pause changes nothing. */
async function rest(): Promise<void> {
  const REST_MS = 150
  const host = await boot(undefined, { checked: true, diagnostic: () => {}, kept: { slots: 12, pages: 480, grown: 32, restMs: REST_MS, rested: 40 } })
  const { slots } = host
  const script = "ls / >/dev/null; seq 1 9 | sort -r | grep 7; clear >/dev/null"
  const first = await run(host, script)
  const full = slots.keptPages
  await Bun.sleep(REST_MS / 3)
  expect(`${full} pages are kept in a short pause`, full > 40 && slots.keptPages === full, slots.keptPages)
  await Bun.sleep(REST_MS * 2)
  expect(`${slots.keptPages} pages are kept after a long one`, slots.keptPages > 0 && slots.keptPages <= 40, slots.keptPages)
  const { reused } = slots.counts
  await run(host, "clear >/dev/null")
  expect("the program used last still has its instance", slots.counts.reused > reused, slots.counts)
  const again = await run(host, script)
  expect("the same script does the same again", again.out === first.out && again.out === "7\n" && slots.counts.wrong.length === 0, { first, again, counts: slots.counts })
}

const parts: Readonly<Record<string, () => Promise<void>>> = { cases: usual, large, itself, rest }
const chosen = process.argv[2]
for (const [name, part] of Object.entries(parts)) if (!chosen || chosen === name) await part()
process.exit(bad)
