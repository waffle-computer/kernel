/** Who may open a memory group, and that a member begins no thread. A refusal leaves everything as it was. LAB_CORE=rust or
 * rust-checked. */
import {
  deepStrictEqual as same,
  notStrictEqual as different,
  strictEqual as equal,
} from "node:assert"
import { SpawnHow } from "../../../kernel/core/shared-numbers.ts"
import { Errno, Job, P, Signal, THREAD_OVER, HOME } from "../../../kernel/tables/layout.ts"
import { actorOf, check, group, refuses, runnerOf, scene } from "./mapping-group-fixture.ts"
import { INITIAL, startSibling, Turn, Side } from "./mapping-table.ts"
import { OTHER } from "../workers.ts"
import { FIRST, NOW, SECOND, type Workers } from "./memory-groups/workers.ts"

const PROGRAM = 1
/** The first free number after the two that take part. */
const THIRD = 2
const PAGES = 16

type Actor = Pick<ReturnType<typeof actorOf>, "calls" | "caller">
const open =
  ({ calls, caller }: Actor) =>
  (): number =>
    calls.open_group(caller)

function threads(): void {
  const { workers, calls, caller, memory } = group()
  equal(calls.add_program(caller, PROGRAM, Job.Thread), 0)
  const spawn = (): number => calls.spawn_thread(caller, PROGRAM, 0, 0, 0, NOW)
  refuses(workers, spawn, Errno.NOSYS)
  equal(workers.of(HOME, P.Threads), 0)
  equal(workers.of(HOME, P.Memory), memory + 1)

  const threaded = scene()
  const sibling = startSibling(threaded.workers, threaded.memory)
  refuses(threaded.workers, open(threaded), Errno.INVAL)
  // It has gone by itself, and the process goes on alone.
  equal(sibling.calls.end(sibling.caller, THREAD_OVER, NOW), 0)
  equal(open(threaded)(), 0)
}

/** A forked child in the Worker of its parent, whose memory it may get. */
function forked(workers: Workers, parent: number, child: number): Actor {
  const from = actorOf(workers, parent, FIRST)
  equal(from.calls.fork(from.caller, NOW), child)
  workers.put(child, P.Worker, FIRST)
  return actorOf(workers, child, FIRST)
}
const lend = ({ calls, caller }: Actor, to: number): void =>
  void equal(calls.pass_memory(caller, to), 0)

/** Whoever has lent the memory gets it back, so it isn't the child's to share. Also when others stand between the two. */
function borrowed(): void {
  const { workers, ...home } = scene()
  const child = forked(workers, HOME, OTHER)
  lend(home, OTHER)
  refuses(workers, open(child), Errno.INVAL)
  const grandchild = forked(workers, OTHER, THIRD)
  lend(child, THIRD)
  refuses(workers, open(grandchild), Errno.INVAL)
  lend(grandchild, OTHER)
  refuses(workers, open(child), Errno.INVAL)
  // A lender that is told to end waits all the same.
  equal(home.calls.kill(child.caller, workers.of(HOME, P.Pid), Signal.KILL), 0)
  equal(workers.of(HOME, P.Kill), Signal.KILL)
  refuses(workers, open(child), Errno.INVAL)
}

/** The memory is the child's own as soon as its parent has another one, or has copies for one. */
function owned(): void {
  const copied = scene()
  const child = forked(copied.workers, HOME, OTHER)
  equal(copied.workers.giveMemory(OTHER, PAGES) >= 0, true)
  equal(open(child)(), 0)

  const left = scene()
  const heir = forked(left.workers, HOME, OTHER)
  lend(left, OTHER)
  equal(left.workers.giveMemory(HOME, PAGES) >= 0, true)
  equal(open(heir)(), 0)

  const moving = scene(true)
  const stays = forked(moving.workers, HOME, OTHER)
  lend(moving, OTHER)
  refuses(moving.workers, open(stays), Errno.INVAL)
  equal(stays.calls.mapping_split(stays.caller, HOME), 0)
  equal(moving.workers.of(HOME, P.Memory) < 0, true)
  equal(open(stays)(), 0)
}

/** As a program that can run in a group gets its place: it has begun, and only then it gets a memory. Its parent may have none. */
function placed(): void {
  const { workers, ...home } = scene()
  equal(home.calls.release_memory(home.caller), 0)
  equal(home.calls.spawn_child(home.caller, NOW, 0, 0, 0, 0), OTHER)
  workers.put(OTHER, P.Worker, SECOND)
  const child = actorOf(workers, OTHER, SECOND)
  equal(child.calls.prepare_exec(child.caller), 0)
  equal(workers.giveMemory(OTHER, PAGES) >= 0, true)
  equal(open(child)(), 0)
  runnerOf(workers, OTHER)
}

/** The tables can't tell this copy from a loan, because the parent has no memory for a reason of its own. */
function copyOfNobody(): void {
  const { workers, ...home } = scene()
  const child = forked(workers, HOME, OTHER)
  equal(workers.giveMemory(OTHER, PAGES) >= 0, true)
  equal(home.calls.release_memory(home.caller), 0)
  refuses(workers, open(child), Errno.INVAL)
  equal(child.calls.prepare_exec(child.caller), 0)
  equal(open(child)(), 0)
}

/** The process has lost a thread and doesn't know yet. The 1 of that thread stays until the end, which nobody else may put off. */
function toldBefore(): void {
  const { workers, memory, counts, turn, ...home } = scene()
  const sibling = startSibling(workers, memory)
  equal(turn(Turn.In), INITIAL)
  equal(sibling.turn(Turn.In), INITIAL)
  const [page, agent] = workers.page
  equal(page.condemn(agent, SECOND, NOW), 0)
  equal(workers.of(HOME, P.Threads), 0)
  different(workers.of(HOME, P.Kill), 0)
  refuses(workers, open(home), Errno.AGAIN)
  workers.repair(SECOND)
  equal(workers.bury(SECOND), 0)
  same(counts(), [2, 0])
  refuses(workers, open(home), Errno.AGAIN)
  equal(home.calls.end(home.caller, 0, NOW), 0)
  same(counts(), [0, 0])
}

/** Right after it there is no further thread to lose. So the 1 of each member is its own, and goes back while the other one goes on. */
function toldAfter(): void {
  for (const isLost of [false, true]) {
    const { workers, memory, counts, turn, ...home } = scene()
    const sibling = startSibling(workers, memory)
    equal(sibling.turn(Turn.In), INITIAL)
    equal(sibling.calls.end(sibling.caller, THREAD_OVER, NOW), 0)
    same(counts(), [0, 0])
    equal(open(home)(), 0)
    equal(home.calls.spawn_child(home.caller, NOW, SpawnHow.SHARES_MEMORY, 0, 0, 0), OTHER)
    workers.put(OTHER, P.Worker, SECOND)
    const other = actorOf(workers, OTHER, SECOND)
    equal(turn(Turn.In), INITIAL)
    equal(other.turn(Turn.In), INITIAL)
    const [page, agent] = workers.page
    if (isLost) {
      equal(page.condemn(agent, FIRST, NOW), 0)
      same(counts(), [2, 0])
      workers.repair(FIRST)
      equal(workers.bury(FIRST), 0)
    } else {
      equal(other.calls.kill(other.caller, workers.of(HOME, P.Pid), Signal.KILL), 0)
      equal(home.calls.end(home.caller, 0, NOW), 0)
    }
    same(counts(), [1, 0])
    equal(workers.of(OTHER, P.InTurn), Side.Even)
    equal(other.turn(Turn.Out), INITIAL)
    same(other.renew(), [INITIAL + 1, INITIAL + 1])
  }
}

check({ threads, borrowed, owned, placed, copyOfNobody, toldBefore, toldAfter })
