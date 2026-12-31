/** Two programs with a file that has a name and one that has none, the disk Worker that has given up the volume's file, and the page. */
import { DiskHold, Durable, Head } from "../../../../kernel/tables/store.ts"
import { rest } from "../../lock/rest.ts"
import { nameOf, storeWords } from "../../lock/tables.ts"
import { Seen } from "../../lock/watch.ts"
import { type Context, needed, type Subject } from "../../threads.ts"
import { Called } from "../calls.ts"
import { setWorkerOf } from "../scene.ts"
import { formatTables, kernelFor, TABLES_BYTES } from "../tables.ts"
import { Changes, restSceneOf } from "./calls.ts"
import { restAsDisk } from "./disk.ts"
import { restAsPage } from "./page.ts"
import { diskOf, N, PAGE, type RestPlan, Saw, writerOf } from "./plan.ts"
import { check } from "./rules.ts"
import { RestWatch } from "./watch.ts"

/** The page's own process has the first row. */
const slotOf = (writer: number): number => writer + 1

async function run(context: Context<RestPlan>): Promise<void> {
  const { me, plan, note, receive, wasm } = context
  await new Promise<void>((resolve) => receive(() => resolve()))
  const writer = writerOf(me)
  const { acts, afterMs } = plan.writers[writer]!
  const changes = new Changes(kernelFor(context, writer), slotOf(writer), needed(wasm).memory)
  rest(afterMs)
  for (const act of acts) {
    note(N.CHANGES, act)
    note(N.CHANGED, act, changes.make(act))
    if (changes.isWaiting) return
  }
}
/** The volume has everything so far, and the page has just given its file away. */
function giveAway(w: Int32Array): void {
  w[Head.DURABLE] = Durable.DISK
  for (const half of [0, 1]) w[Head.LATEST_SAVED + half] = w[Head.LATEST + half]!
  w[Head.DISK_HOLD] = DiskHold.LET_GO
}

export const subject: Subject<RestPlan> = {
  sizes: [TABLES_BYTES],
  setUp([memory], plan, alone) {
    formatTables(memory!)
    const scene = restSceneOf(alone)
    const host = scene.host()
    for (const [writer, { acts }] of plan.writers.entries()) {
      const slot = scene.fork(host)
      setWorkerOf(memory!, slot, writer)
      scene.openAll(slot, acts)
    }
    giveAway(storeWords(memory!))
  },
  act(context) {
    const { me, plan } = context
    if (me === PAGE) return restAsPage(context)
    if (me === diskOf(plan)) return restAsDisk(context)
    return run(context)
  },
  watch: (watching) => new RestWatch(watching),
  check: (rules, { notes, plan, memories }) => check(rules, notes, plan, memories[0]!),
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
