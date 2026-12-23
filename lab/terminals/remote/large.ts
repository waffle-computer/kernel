/**
 * A large repository: a copy over HTTP, what people do with it, and the way back. The sides take turns, each in a browser of its
 * own, and the first is always native git on this machine, which says what is right.
 * Run it in a network where nothing else can be reached. Usage: large.ts ENGINE REPOSITORY SIDE...
 * A side is `new` or `main`, with `+saved` for files in the site's storage, and for `new` with `+sparing` for a git
 * that is told to keep little in memory, with `+64` for the most MiB that it may have, and with `+few` for the usual number
 * of files in memory, which is less than the repository has.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { cpus, loadavg } from "node:os"
import { type Engine, openLab } from "../../combined/browsers.ts"
import { SCRATCH } from "../../combined/places.ts"
import { openMain } from "../against/main.ts"
import { FAR_ADDRESS, FAR_NAMES, FarPort } from "./names.ts"
import type { Ran } from "./page.ts"
import { startRemote } from "./start.ts"

const [engine, repository, ...sides] = process.argv.slice(2) as [Engine, string, ...string[]]
const MIB = 1 << 20
const PAGES_PER_MIB = 16
const CACHE_PAGES_PER_MIB = 256
/** Names and rows for all files, and with files in memory room for their bytes. */
const FILES = 1 << 16
const ROOM_MIB = { memory: 640, saved: 64 }
const WHO = "GIT_AUTHOR_NAME=b GIT_AUTHOR_EMAIL=b@b GIT_COMMITTER_NAME=b GIT_COMMITTER_EMAIL=b@b GIT_AUTHOR_DATE='1700000000 +0000' GIT_COMMITTER_DATE='1700000000 +0000'"
/** What a system for small devices would have in `/etc/gitconfig`. LAB_GIT_SETTINGS leaves only those that it names. */
const SPARING = { "core.deltaBaseCacheLimit": "8m", "core.packedGitLimit": "16m", "core.packedGitWindowSize": "1m", "pack.threads": "1", "pack.windowMemory": "8m", "core.bigFileThreshold": "4m" }
const settings = Object.entries(SPARING)
  .filter(([key]) => process.env.LAB_GIT_SETTINGS?.split(",").includes(key) ?? true)
  .map(([key, value]) => `[${key.split(".")[0]}]\n\t${key.split(".")[1]} = ${value}\n`)
  .join("")
const links = `git -C ${repository} ls-tree -r main | awk -F'\t' '/^120000/ {print $2}'`
/** The commit has the same name wherever it is made, if everything in it is the same. */
const steps = (): Readonly<Record<string, (url: string) => string>> => ({
  clone: (url) => `git clone -q ${url} large 2> warnings; cd large && git rev-parse HEAD`,
  status: () => "cd large && git status --short | wc -l",
  "status again": () => "cd large && git status --short | wc -l",
  log: () => "cd large && git log --oneline | wc -l",
  "log of a folder": () => "cd large && git log --oneline -- src/util | wc -l",
  "a change": () => `cd large && export ${WHO} && for f in $(git ls-files src/util | head -n 5); do echo changed >> $f; done && echo new > src/new && git add src/new && git commit -qam change && git rev-parse HEAD HEAD^{tree}`,
  push: () => "cd large && git push -q origin main && git rev-parse origin/main",
  // The bytes of every file. A link can only be asked for its name, and the list has that.
  "all files": () => `cd large && git status --short; git ls-files -s | sha256sum; git ls-files -- . ${shell(links).split("\n").map((path) => `':(exclude)${path}'`).join(" ")} | git hash-object --stdin-paths | sha256sum`,
  fsck: () => "cd large && git fsck --no-progress 2>&1; echo $?",
})
type Runner = (script: string) => Promise<Ran>
interface Side {
  readonly run: Runner
  close(): Promise<void>
}
const scratch = await mkdtemp(`${SCRATCH}/redesign-terminals-`)
function shell(command: string, cwd = scratch): string {
  const { stdout, stderr, success } = Bun.spawnSync(["bash", "-c", command], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", LC_ALL: "C" } })
  if (!success) throw new Error(`${command.slice(0, 100)}: ${stderr.toString().slice(-500)}`)
  return stdout.toString().trim()
}
/** A repository that can be written to, with the objects of the real one. */
const offer = (name: string): void => void shell(`git clone -q --bare --shared ${repository} ${name}.git && git -C ${name}.git config http.receivepack true`)

const natively = (): Side => ({
  async run(script) {
    const from = performance.now()
    const text = shell(script)
    return { text, ms: performance.now() - from, threaded: 0, others: 0 }
  },
  close: async () => {},
})
async function inBrowser(side: string): Promise<Side> {
  const [kind, ...options] = side.split("+") as [string, ...string[]]
  const isSaved = options.includes("saved")
  const most = Number(options.find((option) => Number(option) > 0) ?? 0)
  const volume = isSaved ? "large" : undefined
  const room = isSaved ? ROOM_MIB.saved : ROOM_MIB.memory
  const lab = kind === "main" ? await openMain(engine) : await openLab(engine, { entries: import.meta.dir })
  const remote = await startRemote([await lab.run(() => location.origin)], scratch)
  const close = async (): Promise<void> => {
    await remote.stop()
    await lab.close()
  }
  try {
    const usual = { volume, ...(!options.includes("few") && { rows: FILES }), pages: room * CACHE_PAGES_PER_MIB, ...(most > 0 && { host: { mostPages: most * PAGES_PER_MIB } }) }
    await lab.call("boot", kind === "main" ? { volume, room: room * MIB, warm: "echo | cat" } : usual)
    if (options.includes("sparing")) await lab.call("put", "/etc/gitconfig", settings)
    await lab.call("reach", { endpoint: remote.endpoint, token: remote.token })
  } catch (error) {
    await close()
    throw error
  }
  return { run: (script) => lab.call<Ran>("run", `cd /work; ${script}`), close }
}
const right = new Map<string, string>()
let bad = 0
async function turn(side: string, number: number): Promise<void> {
  const name = `n${number}`
  offer(name)
  const isNative = side === "native"
  const host = isNative ? FAR_ADDRESS : FAR_NAMES.server
  const { run, close } = isNative ? natively() : await inBrowser(side)
  try {
    for (const [step, script] of Object.entries(steps())) {
      const { text, ms, threaded, others } = await run(script(`http://${host}:${FarPort.Web}/${name}.git`))
      if (isNative) right.set(step, text)
      const isRight = text === right.get(step)
      if (!isRight) bad++
      console.log(JSON.stringify({ engine, side, number, step, ms: Math.round(ms), threadedMiB: threaded / MIB, othersMiB: others / MIB, isRight, load: loadavg()[0]!.toFixed(1), ...(!isRight && { text: text.slice(-600), wanted: right.get(step)!.slice(-200) }) }))
      if (!isRight && step === "clone") return
    }
    // What it sent is whole, and is the same commit.
    const sent = shell(`git -C ${name}.git fsck --no-progress 2>&1; git -C ${name}.git rev-parse main`)
    if (sent !== right.get("push")) bad++
    console.log(JSON.stringify({ engine, side, number, step: "what it sent", isRight: sent === right.get("push"), text: sent.slice(-300) }))
  } catch (error) {
    bad++
    console.log(JSON.stringify({ engine, side, number, step: "failed", isRight: false, text: String(error).slice(0, 1200) }))
  } finally {
    await close()
    shell(`rm -rf ${name}.git large`)
  }
}
console.log(JSON.stringify({ processors: cpus().length, model: cpus()[0]!.model, git: shell("git --version"), repository: shell(`git -C ${repository} rev-list --count main; git -C ${repository} ls-tree -r main | wc -l; du -sm ${repository} | cut -f1`).split("\n") }))
try {
  // It answers native git too, which has the address itself.
  const remote = await startRemote(["http://127.0.0.1:9"], scratch)
  await turn("native", 0)
  await remote.stop()
  for (const [i, side] of sides.entries()) await turn(side, i + 1)
} finally {
  await rm(scratch, { recursive: true, force: true })
}
console.log(engine, bad === 0 ? "all right" : `${bad} wrong`)
process.exit(bad)
