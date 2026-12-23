/** Workers are ended at random moments while programs with threads, `git` and `rg` run in them. Usage: kills.ts ENGINE SECONDS [WAY]... */
import { openLab } from "../combined/browsers.ts"
import type { Script } from "../combined/file-cases.ts"
import { GUEST_NAMES } from "../combined/guest-names.ts"
import type { StormPlan } from "../combined/storm.ts"
import type { Engine } from "../home/browsers.ts"

const [engine = "chromium", seconds = "20", ...wanted] = process.argv.slice(2) as [Engine, string?, ...string[]]
const WAYS: Readonly<Record<string, object>> = {
  busy: { workers: 5, warm: 5, host: { spread: "busy" } },
  /** The page adds Workers while others are ended. */
  usual: { workers: 5, restMs: 100, volume: "thread-kills3" },
  stages: { workers: 5, warm: 5, volume: "thread-kills1", host: { spread: "stages" } },
  park: { workers: 24, warm: 8, wait: "park", volume: "thread-kills2", host: { spread: "stages" } },
}
const GIT = "export GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL=a@b.c GIT_COMMITTER_NAME=a GIT_COMMITTER_EMAIL=a@b.c"
/** With the answers when nothing is ended. */
const WORK: readonly Script[] = [
  ["threads join", "sum 140, own variable of the first thread 0\n"],
  ["threads mutex | cat", "counted 80000\n"],
  ["threads first-leaves; threads turns 200", "the last thread, joined with 0\n200 rounds\n"],
  ["threads fork", "0 wrong children\nthe others went on\n"],
  /** Its calls hold a file most of the time, which has to be given back when their Worker is ended. */
  ["threads closes", "0 files with foreign bytes\n"],
  /** Its calls keep a file that nobody else has while they wait. */
  ["threads writes-closed; threads waits-handled", "wrote 200001, 200001 came, 0 in the other file\nthe other file, Interrupted system call, handled 2\n"],
  ["threads wait-for-kill > /dev/null & threads signal-in-wait; kill $!; wait $!; echo $?", "handled 3\ngot the lock\n143\n"],
  [`${GIT}; d=g$$; git init -q $d && cd $d && echo a > a && git add a && git commit -qm one && echo b >> a && git status --short; cd ..; rm -r $d`, " M a\n"],
  ["rg -c file /tree/d1/f1", "207\n"],
  ["(threads mutex & threads join & wait) | sort", "counted 80000\nsum 140, own variable of the first thread 0\n"],
]
interface Storm { readonly failures: readonly string[]; readonly right: number }
let bad = 0
for (const [way, options] of Object.entries(WAYS)) {
  if (wanted.length > 0 && !wanted.includes(way)) continue
  const lab = await openLab(engine, { guests: ["threads"], entries: `${import.meta.dir}/../terminals` })
  const limit = Bun.sleep(Number(seconds) * 1000 + 40_000).then(async () => {
    throw new Error(`HANG ${await Promise.race([lab.call("whereabouts"), Bun.sleep(1000)]).catch(String)} ${await Promise.race([lab.call("describe"), Bun.sleep(1000)]).catch(String)}`)
  })
  try {
    await lab.call("boot", { guests: GUEST_NAMES.concat("threads"), ...options })
    for (const mark of [1, 0.3]) {
      const plan: StormPlan = { seconds: Number(seconds) / 2, mark, restMs: 60, side: 2, work: WORK }
      const result = await Promise.race([lab.call<Storm>("storm", plan), limit])
      bad += result.failures.length + (result.right === 0 ? 1 : 0)
      console.log(engine, lab.version, way, `marked ${mark}`, JSON.stringify(result).slice(0, 6000))
    }
  } catch (error) {
    bad++
    console.log(engine, way, "FAILED", String(error).slice(0, 4000))
  }
  await Promise.race([lab.close(), Bun.sleep(5000)])
}
process.exit(bad)
