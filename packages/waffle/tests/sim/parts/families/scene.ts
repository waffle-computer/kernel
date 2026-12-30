import { BLOCK_BYTES, NONE, Signal } from "../../../../kernel/tables/layout.ts"
import { beginInMemory } from "../../../kernel/given-memory.ts"
import { SceneInRust } from "../../rust/scene.ts"
import type { WasmAlone } from "../../threads.ts"
import { maskOf } from "../mask/calls.ts"
import { type Scene, sceneOf, SceneInTypeScript, setWorkerOf } from "../scene.ts"
import { formatTables, PAGES_WORKER } from "../tables.ts"
import {
  CAUGHT,
  CHILD,
  children,
  extra,
  type Family,
  How,
  inGroup,
  INIT,
  News,
  Orphan,
  PARENT,
  slotOf,
} from "./plan.ts"

interface Household extends Scene {
  first(slot: number): void
  group(slot: number, group: number): void
  memoryFor(slot: number): void
}
class InRust extends SceneInRust implements Household {
  first(slot: number): void {
    this.works(this.core.beFirst(slot))
  }
  group(slot: number, group: number): void {
    this.works(this.calls.setpgid(this.core.caller(slot), 0, group))
  }
  memoryFor(slot: number): void {
    this.works(beginInMemory(this.core, slot, 1) ? 0 : NONE)
  }
}
class InTypeScript extends SceneInTypeScript implements Household {
  first(slot: number): void {
    this.works(this.kernel.beFirst(slot))
  }
  group(slot: number, group: number): void {
    this.works(this.kernel.setpgid(slot, slot, group))
  }
  memoryFor(slot: number): void {
    this.works(beginInMemory(this.kernel, slot, 1) ? 0 : NONE)
  }
}

const PROGRAM = 0
export function furnish(
  memory: SharedArrayBuffer,
  pids: Int32Array,
  plan: Family,
  alone?: WasmAlone,
): void {
  formatTables(memory)
  const scene: Household = alone
    ? new InRust(PAGES_WORKER, alone)
    : new InTypeScript(memory, PAGES_WORKER)
  const make = (actor: number, parent: number): number => {
    const slot = scene.fork(parent)
    if (slot !== slotOf(actor)) throw new Error("unexpected row of a child")
    pids[actor] = scene.pidOf(slot)
    setWorkerOf(memory, slot, actor)
    return slot
  }
  const host = scene.host()
  const init = make(INIT, host)
  scene.ignores(host, Signal.CHLD)
  scene.first(init)
  pids[INIT] = scene.pidOf(init)
  const parent = make(PARENT, init)
  for (const actor of children(plan)) {
    const slot = make(actor, parent)
    if (inGroup(actor)) scene.group(slot, scene.pidOf(slotOf(CHILD)))
    scene.pipe(slot)
    scene.reserve(slot, BLOCK_BYTES)
  }
  if (plan.orphan !== Orphan.NONE) make(extra(plan), slotOf(CHILD))
  if (plan.news === News.IGNORE) scene.ignores(parent, Signal.CHLD)
  if (plan.news === News.HANDLE || plan.news === News.BLOCK) scene.handles(parent, Signal.CHLD)
  if (plan.news === News.BLOCK) scene.holdsBack(parent, maskOf(Signal.CHLD))
  if (plan.how === How.THREAD) beginHelper(memory, plan, scene, alone)
  for (const actor of children(plan)) scene.memoryFor(slotOf(actor))
}

function beginHelper(
  memory: SharedArrayBuffer,
  plan: Family,
  scene: Scene,
  alone?: WasmAlone,
): void {
  const slot = slotOf(CHILD)
  scene.handles(slot, CAUGHT)
  const helper = sceneOf(memory, extra(plan), alone)
  helper.begin()
  if (helper.beginThread(slot, PROGRAM) !== slotOf(extra(plan))) throw new Error("missing thread")
  scene.holdsBack(slot, maskOf(CAUGHT))
}
