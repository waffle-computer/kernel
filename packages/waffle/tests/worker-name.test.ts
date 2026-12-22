import { expect, test } from "bun:test"
import { nameWorker } from "../browser/worker/lifetime.js"
import type { LifetimeArm } from "../core/lifetime.js"
import {
  reportWorkerLifetime,
  WorkerLifetimeType,
  type WorkerLifetimeReply,
} from "../core/worker-exit-lock.js"
import { FakeLocks } from "../../../tools/waffle-sim/origin/locks.ts"

// The entry of a program Worker names it with its own copy of the lifetime handshake, because it
// may import no shared code. Both copies have to answer alike and leave the same requests behind.

const WORKER = "worker"
const THIEF = "thief"
const ARM: LifetimeArm = { exit: "exit", anchors: ["anchor-a", "anchor-b"] }

type Handshake = (
  arm: LifetimeArm,
  locks: LockManager,
  send: (reply: WorkerLifetimeReply) => void,
) => Promise<boolean>

/** The shared handshake reads its lock manager from `navigator`. */
async function shared(...[arm, locks, send]: Parameters<Handshake>): Promise<boolean> {
  const own = Object.getOwnPropertyDescriptor(navigator, "locks")
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true })
  try {
    return await reportWorkerLifetime({ type: WorkerLifetimeType.HOLD, arm }, send)
  } finally {
    if (own) Object.defineProperty(navigator, "locks", own)
    else Reflect.deleteProperty(navigator, "locks")
  }
}
const entry: Handshake = (arm, locks, send) => nameWorker(arm, locks, send)

const steal = (locks: FakeLocks) => {
  void locks.as(THIEF, () => locks.request(ARM.exit, { steal: true }, () => new Promise(() => {})))
}

const cases: readonly (readonly [string, (locks: FakeLocks) => void, boolean])[] = [
  ["nothing stands in the way", () => {}, true],
  ["someone holds the exit lock", steal, false],
  [
    "the exit lock is stolen before the Worker finds its name",
    (locks) => {
      locks.beforeSnapshot = async () => steal(locks)
    },
    false,
  ],
  [
    "the manager refuses an anchor",
    (locks) => {
      locks.refuse = (name) => name === ARM.anchors[1]
    },
    false,
  ],
  [
    "the manager refuses the exit lock",
    (locks) => {
      locks.refuse = (name) => name === ARM.exit
    },
    false,
  ],
  [
    "the manager gives no snapshot",
    (locks) => {
      locks.queryFailures = 1
    },
    false,
  ],
]

async function outcome(handshake: Handshake, prepare: (locks: FakeLocks) => void) {
  const locks = new FakeLocks()
  // The page holds every anchor before the Worker exists.
  for (const anchor of ARM.anchors) void locks.request(anchor, {}, () => new Promise(() => {}))
  prepare(locks)
  await Bun.sleep(0)
  const replies: WorkerLifetimeReply[] = []
  const named = await handshake(ARM, locks.manager(WORKER) as LockManager, (reply) =>
    replies.push(reply),
  )
  await Bun.sleep(0)
  return { named, clients: replies.map(({ client }) => client), left: locks.entries(WORKER) }
}

test.each(cases)(
  "a Worker's entry names it as the shared handshake does: %s",
  async (_, prepare, named) => {
    const result = await outcome(entry, prepare)
    expect(result).toEqual({
      named,
      clients: [named ? WORKER : undefined],
      // The exit lock and a place in both queues, until the thread ends.
      left: named ? 3 : 0,
    })
    expect(result).toEqual(await outcome(shared, prepare))
  },
)
