/**
 * Many small pushes, and how much of each is the work of the other computer. The server's repositories take turns: one waits
 * for its disk as git does by default, one doesn't. Usage: pushes.ts ENGINE REPOSITORY PUSHES
 */
import { mkdtemp, rm } from "node:fs/promises"
import { loadavg } from "node:os"
import { type Engine, openLab } from "../../combined/browsers.ts"
import { SCRATCH } from "../../combined/places.ts"
import { FAR_ADDRESS, FAR_NAMES, FarPort } from "./names.ts"
import type { Ran } from "./page.ts"
import { startRemote } from "./start.ts"

const [engine, repository, pushes] = process.argv.slice(2) as [Engine, string, string]
const WHO = "GIT_AUTHOR_NAME=b GIT_AUTHOR_EMAIL=b@b GIT_COMMITTER_NAME=b GIT_COMMITTER_EMAIL=b@b"
/** 640 MiB, because everything is in memory, and there are two copies. */
const CACHE_PAGES = 163_840
const ROWS = 1 << 16
/** What the server says after its answer may come a little later than the answer. */
const SETTLE_MS = 50
const KINDS = { waits: "", "does not wait": "core.fsync none" } as const

const scratch = await mkdtemp(`${SCRATCH}/redesign-terminals-`)
function shell(command: string): string {
  const { stdout, stderr, success } = Bun.spawnSync(["bash", "-c", command], { cwd: scratch, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } })
  if (!success) throw new Error(`${command}: ${stderr.toString()}`)
  return stdout.toString().trim()
}
const urlOf = (host: string, name: string): string => `http://${host}:${FarPort.Web}/${name}.git`
const change = (i: number): string => `echo ${i} >> new && git add new && ${WHO} git commit -qm ${i}`
const served = (): Promise<number> => Bun.sleep(SETTLE_MS).then(() => remote.served())
const lab = await openLab(engine, { entries: import.meta.dir })
/** Runs it in the page. Whatever fails there ends the measurement. */
async function inPage(script: string): Promise<number> {
  const { text, ms } = await lab.call<Ran>("run", `cd /work; { ${script}; } && echo fine`)
  if (text.split("\n").at(-1) !== "fine") throw new Error(`${script}: ${text}`)
  return ms
}
const remote = await startRemote([await lab.run(() => location.origin)], scratch)
try {
  await lab.call("boot", { rows: ROWS, pages: CACHE_PAGES })
  await lab.call("reach", { endpoint: remote.endpoint, token: remote.token })
  for (const [i, setting] of Object.values(KINDS).entries())
    for (const who of ["page", "native"]) {
      const name = `${who}${i}`
      shell(`git clone -q --bare ${repository} ${name}.git && git -C ${name}.git config http.receivepack true ${setting && `&& git -C ${name}.git config ${setting}`}`)
      if (who === "native") shell(`git clone -q ${urlOf(FAR_ADDRESS, name)} ${name}`)
      else await inPage(`git clone -q ${urlOf(FAR_NAMES.server, name)} ${name}`)
    }
  for (let push = 0; push < Number(pushes); push++)
    for (const [i, kind] of Object.keys(KINDS).entries()) {
      await inPage(`cd page${i} && ${change(push)}`)
      await served()
      const ms = await inPage(`cd page${i} && git push -q origin main`)
      const page = await served()
      shell(`cd native${i}; ${change(push)}`)
      const from = performance.now()
      shell(`cd native${i}; git push -q origin main`)
      const nativeMs = performance.now() - from
      console.log(JSON.stringify({ engine, push, server: kind, ms: Math.round(ms), ofItServerMs: page, nativeMs: Math.round(nativeMs), ofItServerNativeMs: await served(), load: loadavg()[0]!.toFixed(1) }))
    }
  // All have arrived.
  for (const name of Object.keys(KINDS).flatMap((_, i) => [`page${i}`, `native${i}`])) console.log(name, shell(`git -C ${name}.git fsck --no-progress; git -C ${name}.git rev-list --count main`))
} finally {
  await remote.stop()
  await lab.close()
  await rm(scratch, { recursive: true, force: true })
}
process.exit(0)
