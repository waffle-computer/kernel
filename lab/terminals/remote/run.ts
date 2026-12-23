/**
 * Programs in a browser use another computer: its name, its web server and its git repositories, all through main's relay.
 * Run it in a network where nothing else can be reached. Usage: run.ts ENGINE [PART OF A NAME...], with SIDE=main for main.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { type Engine, openLab } from "../../combined/browsers.ts"
import { GUEST_NAMES } from "../../combined/guest-names.ts"
import { ADDED_GUESTS, SCRATCH } from "../../combined/places.ts"
import { openMain } from "../against/main.ts"
import { type Check, checks, FILE_BYTES, STATE } from "./checks.ts"
import { FAR_ADDRESS, FarPort } from "./names.ts"
import type { Limits, Ran } from "./page.ts"
import { startRemote } from "./start.ts"

const [engine, ...parts] = process.argv.slice(2) as [Engine, ...string[]]
const isMain = process.env.SIDE === "main"
const WITHIN_MS = 20_000
/** 128 MiB, because all files are in memory, and python's own are many. */
const CACHE_PAGES = 32_768
/** Three commits, a branch, a tag, a link, a program and a file that went away. */
const REPOSITORY = `set -e
export GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL=a@a GIT_COMMITTER_NAME=a GIT_COMMITTER_EMAIL=a@a
git init -q -b main work; cd work; mkdir -p src/deep
for i in $(seq 200); do seq $i 400 > src/f$i; done
echo '#!/bin/sh' > src/deep/run; chmod +x src/deep/run; ln -s f1 src/link; git add .; git commit -qm one
rm src/f2; echo more >> src/f3; git add -A; git commit -qm two; git tag -a -m t v1; git branch side
echo last >> src/f4; git commit -qam three
git clone -q --bare . ../small.git; git -C ../small.git config http.receivepack true
git clone -q ../small.git ../copy`

const scratch = await mkdtemp(`${SCRATCH}/redesign-terminals-`)
/** What a command prints on this machine. */
function native(command: string, cwd = scratch): string {
  const { stdout, stderr, success } = Bun.spawnSync(["bash", "-c", command], { cwd })
  if (!success) throw new Error(`${command}: ${stderr.toString()}`)
  return stdout.toString().trim()
}
let bad = 0
function say(name: string, isRight: boolean, more: string): void {
  if (!isRight) bad++
  console.log(isRight ? "good" : "BAD ", name, more)
}
async function run({ name, script, wanted, isAlone }: Check): Promise<void> {
  const limits: Limits = { isAlone, withinMs: WITHIN_MS }
  const ran = await lab.call<Ran>("run", script, limits).catch((reason: unknown) => String(reason).slice(0, 900))
  if (typeof ran === "string") return say(name, false, ran)
  const isRight = typeof wanted === "string" ? ran.text === wanted : wanted.test(ran.text)
  const time = `${Math.round(ran.ms)} ms`
  if (!isRight) return say(name, false, `${time}\n${ran.text}\nwanted ${wanted}`)
  say(name, true, name.startsWith("the time") ? ran.text.split("\n")[0]! : time)
}

native(REPOSITORY)
const lab = await (isMain ? openMain(engine) : openLab(engine, { entries: import.meta.dir }))
const remote = await startRemote([await lab.run(() => location.origin)], scratch)
try {
  const sum = native(`curl -sS http://${FAR_ADDRESS}:${FarPort.Web}/bytes/${FILE_BYTES} | sha256sum`).split(" ")[0]!
  await lab.call("boot", isMain ? { warm: "echo | cat" } : { workers: 4, warm: 2, rows: 16_384, pages: CACHE_PAGES, guests: GUEST_NAMES.concat(ADDED_GUESTS) })
  if (!isMain) await lab.call("python")
  await lab.call("reach", { endpoint: remote.endpoint, token: remote.token })
  for (const check of checks(sum, native(STATE, `${scratch}/copy`))) if (parts.length === 0 || parts.some((part) => check.name.includes(part))) await run(check)
  if (parts.length === 0) {
    const sent = native("git -C small.git fsck --strict; git -C small.git log --format='%an %s' -1 main; git -C small.git show main:src/new")
    say("what git sent is there", sent === "b four\nnew", sent.replaceAll("\n", ", "))
  }
  const wrong = await lab.call<string[]>("audits")
  say("the tables", wrong.length === 0, wrong.join("\n"))
} catch (error) {
  say("", false, String(error).slice(0, 1500))
} finally {
  await remote.stop()
  await lab.close()
  await rm(scratch, { recursive: true, force: true })
}
console.log(engine, lab.version, bad === 0 ? "all right" : `${bad} wrong`)
process.exit(bad)
