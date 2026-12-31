import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { BLOCK } from "../../../../kernel/abi/calls.ts"
import { Restart } from "../../../../kernel/abi/placement.ts"
import { Clock, EINTR } from "../../../../kernel/abi/wire.ts"
import { LEAVE } from "../../../../kernel/abi/trap.ts"
import { ATOMIC_FENCE } from "../../../../kernel/shared-memory/exchange/atomic.ts"
import { Errno, P, Signal } from "../../../../kernel/tables/layout.ts"
import { ForRoom } from "../../../../kernel/worker/task/task.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import type { Steps, Wait } from "../../../../kernel/shared-memory/entry/contract.ts"
import { MAPPED, OUT, PAGE, PRIVATE, Rig } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const COUNT = `note ${OUT}+4`
const FOR_EVER = -1n
/** 5 ms, so that it sleeps. */
const A_WHILE = 5_000_000n
const NOT_EQUAL = 1
const TIMED_OUT = 2
const [NOTIFY, WAIT32, WAIT64, ADD64] = [0, 1, 2, 0x1f]
const SYNC = 5
const MAP = 1

/** What an exchange waits for until its thread has slept once. */
function heldOnce(rig: Rig) {
  const { promise, resolve } = Promise.withResolvers<void>()
  const asleep = async (): Promise<void> => {
    rig.hold = undefined
    resolve()
    await promise
  }
  return { hold: promise, asleep }
}

/** `mapping_work` with one exchange. When a buffer never comes, it leaves that and answers why. */
function mappingWork(rig: Rig): WebAssembly.ImportValue {
  const { seat, entry } = rig.place
  const { kernel } = rig.world
  const { slot } = rig.task
  let steps: Steps<number> | undefined
  let refused = 0
  function* exchange(): Steps<number> {
    const thread = yield* entry!.working()
    if (typeof thread === "number") return thread
    yield* thread.before()
    return 0
  }
  async function over(wait: Wait): Promise<void> {
    if ("settles" in wait) await wait.settles
    else refused = await rig.request()
    kernel.wakeProcess(slot)
  }
  function answered(errno: number): number {
    steps = undefined
    refused = 0
    return errno
  }
  return rig.placement.blocking(
    seat,
    entry!.staying({
      arity: 0,
      restart: Restart.NOINTR,
      interrupted: () => EINTR,
      isQuiet: () => true,
      call() {
        steps ??= exchange()
        const step = refused === 0 ? steps.next() : steps.return(refused)
        if (step.done) return answered(step.value)
        kernel.parkedAt = kernel.proc(slot, P.Wake)
        void over(step.value)
        return BLOCK
      },
    }),
  )
}

inRust(
  "a call has one exchange before it and one after it, and what it writes is noted between",
  async () => {
    const rig = await Rig.started()
    const { from, to } = await rig.pipe()
    rig.view.setUint32(MAPPED, 0x01020304, true)
    expect(await rig.move("fd_write", to, MAPPED, 4)).toBe(0)
    expect(rig.take()).toEqual(["before", COUNT, "after"])
    expect(await rig.move("fd_read", from, MAPPED + 8, 4)).toBe(0)
    expect(rig.take()).toEqual(["before", COUNT, `note ${MAPPED + 8}+4`, "after"])
    expect(rig.view.getUint32(MAPPED + 8, true)).toBe(0x01020304)
    expect(await rig.call("sched_yield")).toBe(0)
    expect(rig.take()).toEqual(["before", "after"])
  },
)

inRust("each return leaves the program with the turn of its last In", async () => {
  const rig = await Rig.started()
  const turns = [rig.program.note_turn.value]
  for (let i = 0; i < 3; i++) {
    await rig.call("interrupted")
    turns.push(rig.program.note_turn.value)
  }
  expect(turns).toEqual([2, 3, 4, 5])
})

inRust("a call that nobody can see needs no exchange, but its answer is noted", async () => {
  const rig = await Rig.started()
  expect(await rig.call("clock_time_get", Clock.MONOTONIC, 0n, MAPPED)).toBe(0)
  expect(rig.take()).toEqual([`note ${MAPPED}+8`])
  expect(rig.view.getBigUint64(MAPPED, true)).toBeGreaterThan(0n)
  expect(await rig.call("getpid")).toBeGreaterThan(0)
  expect(rig.take()).toEqual([])
})

inRust(
  "a thread notes what a quiet call writes, also when a sibling has mapped something since",
  async () => {
    const rig = await Rig.started({ isMapped: false })
    rig.map()
    expect(rig.loads).toBe(0)
    expect(await rig.call("clock_time_get", Clock.MONOTONIC, 0n, MAPPED)).toBe(0)
    expect(rig.loads).toBe(1)
    const events = new Set(rig.take().filter((event) => event !== "sleep"))
    expect(Array.from(events)).toEqual(["before", `note ${MAPPED}+8`])
    // It has the last turn of before, and those that came later.
    const turn = rig.program.note_turn.value
    expect(rig.turns).toEqual([turn - 1, turn])
    // Only once. After that it is as quiet as before.
    expect(await rig.call("clock_time_get", Clock.MONOTONIC, 0n, MAPPED)).toBe(0)
    expect(rig.take()).toEqual([`note ${MAPPED}+8`])
  },
)

inRust(
  "a call that sleeps is out meanwhile, and takes the news before the kernel writes",
  async () => {
    const rig = await Rig.started()
    const { from, to } = await rig.pipe()
    const { by } = rig.world
    rig.onSleep = () => {
      rig.onSleep = undefined
      expect(rig.thread!.isIn).toBe(false)
      expect(by.write(rig.task, to, Uint8Array.of(7))).toBe(1)
    }
    expect(await rig.move("fd_read", from, MAPPED, 1)).toBe(0)
    const notes = [COUNT, `note ${MAPPED}+1`]
    expect(rig.take()).toEqual(["before"].concat(notes, "leave", "sleep", "enter", notes, "after"))
    expect(rig.view.getUint8(MAPPED)).toBe(7)
  },
)

inRust(
  "a wait in private memory has no exchange around it, but what was stored goes out before it sleeps",
  async () => {
    const rig = await Rig.started()
    expect(await rig.call("__waffle_wait32", PRIVATE, 1, FOR_EVER, 0)).toBe(NOT_EQUAL)
    expect(rig.take()).toEqual([])
    expect(await rig.call("__waffle_wait32", PRIVATE, 0, A_WHILE, 0)).toBe(TIMED_OUT)
    const events = rig.take()
    expect(events.slice(0, 4)).toEqual(["before", "leave", "sleep", "enter"])
    expect(events).not.toContain("after")
    // It may have stored more in between.
    expect(await rig.call("__waffle_wait32", PRIVATE, 0, A_WHILE, 0)).toBe(TIMED_OUT)
    expect(rig.take().slice(0, 4)).toEqual(["before", "leave", "sleep", "enter"])
  },
)

inRust(
  "a wait and a wake in a mapping have an exchange around them, and others go to the exchange itself",
  async () => {
    const rig = await Rig.started()
    rig.map(false)
    rig.map()
    expect(await rig.instruction(WAIT32, PRIVATE, 5n, FOR_EVER)).toBe(BigInt(NOT_EQUAL))
    expect(await rig.instruction(WAIT64, PRIVATE, 5n, FOR_EVER)).toBe(BigInt(NOT_EQUAL))
    expect(await rig.instruction(NOTIFY, PRIVATE, 1n, 0n)).toBe(0n)
    expect(rig.take()).toEqual(["before", "after", "before", "after", "before", "after"])
    rig.value = -(2n ** 63n)
    const first = 2n ** 62n + 1n
    expect(await rig.instruction(ADD64, MAPPED + 8, first, 0n)).toBe(rig.value)
    expect(await rig.instruction(ATOMIC_FENCE, 0, 0n, 0n)).toBe(rig.value)
    expect(rig.take()).toEqual([`atomic ${ADD64} ${MAPPED + 8} ${first} 0`, "atomic 3 0 0 0"])
  },
)

inRust(
  "a handler sees what others have stored, and what it stores is out before the call goes on",
  async () => {
    const rig = await Rig.started()
    rig.raise(Signal.INT, () => void rig.events.push("handler"))
    expect(await rig.call("sched_yield")).toBe(0)
    expect(rig.take()).toEqual(["before", "before", "after", "handler", "before", "after"])
  },
)

inRust(
  "a handler in the middle of a read leaves the places noted where the read writes",
  async () => {
    const rig = await Rig.started()
    const { from, to } = await rig.pipe()
    rig.onSleep = () => {
      rig.onSleep = () => void rig.world.by.write(rig.task, to, Uint8Array.of(9))
      rig.raise(Signal.WINCH, () => void rig.events.push("handler"))
    }
    await rig.move("fd_read", from, MAPPED, 1)
    const events = rig.take()
    const handled = events.indexOf("handler")
    const notes = [COUNT, `note ${MAPPED}+1`]
    expect(events.slice(handled - 2, handled)).toEqual(["before", "after"])
    expect(events.slice(handled + 1, handled + 4)).toEqual(["before"].concat(notes))
  },
)

inRust(
  "after a handler has jumped out of a call, a private wait brings the stores to the files again",
  async () => {
    const rig = await Rig.started()
    const jump = new Error("longjmp")
    rig.raise(Signal.INT, () => {
      throw jump
    })
    await expect(rig.call("sched_yield")).rejects.toBe(jump)
    rig.take()
    expect(await rig.call("__waffle_wait32", PRIVATE, 0, A_WHILE, 0)).toBe(TIMED_OUT)
    expect(rig.take().slice(0, 2)).toEqual(["before", "leave"])
  },
)

inRust("a handler that is copied by a fork waits for nothing", async () => {
  const rig = await Rig.started()
  rig.raise(Signal.INT, () => void (rig.isCaptured = true))
  await rig.call("sched_yield")
  expect(rig.take()).toEqual(["before", "before", "after", "after"])
})

inRust("an exchange that has to wait puts the program aside in the same turn", async () => {
  const rig = await Rig.started()
  const { promise, resolve } = Promise.withResolvers<void>()
  rig.hold = promise
  rig.onSleep = () => {
    expect(rig.thread!.isIn).toBe(true)
    rig.hold = undefined
    resolve()
  }
  expect(await rig.call("sched_yield")).toBe(0)
  const events = rig.take()
  expect(events.slice(0, 2)).toEqual(["before", "sleep"])
  expect(events.filter((event) => event !== "sleep")).toEqual(["before", "after"])
})

inRust(
  "a signal waits for an exchange, and a kill ends it with the thread in only once",
  async () => {
    const rig = await Rig.started()
    const { promise, resolve } = Promise.withResolvers<void>()
    rig.hold = promise
    rig.onSleep = () => {
      rig.onSleep = () => {
        rig.hold = undefined
        resolve()
      }
      rig.raise(Signal.INT, () => void rig.events.push("handler"))
    }
    expect(await rig.call("sched_yield")).toBe(0)
    const events = rig.take()
    expect(events.indexOf("handler")).toBeGreaterThan(events.lastIndexOf("sleep"))

    rig.hold = new Promise(() => {})
    rig.onSleep = () => {
      rig.hold = undefined
      rig.world.signals.kill(rig.task.pid, Signal.KILL)
    }
    await expect(rig.call("sched_yield")).rejects.toBe(LEAVE)
    expect(rig.take()).toEqual(["before", "sleep"])
    expect(rig.thread!.isIn).toBe(true)
    await rig.thread!.before()
    rig.thread!.leave()
    expect(rig.take()).toEqual(["before", "leave"])
    expect(rig.thread!.isIn).toBe(false)
  },
)

inRust("a buffer that never comes doesn't keep a thread whose memory is torn", async () => {
  const rig = await Rig.started()
  rig.refusal = 0
  rig.hasBuffer = false
  rig.isLost = true
  rig.isPatient = true
  rig.onSleep = () => (rig.fault = new Error("half an exchange"))
  await expect(rig.call("sched_yield")).rejects.toBe(LEAVE)
  expect(rig.task.over).toBe(Signal.KILL)
})

inRust("a thread that can't start is out again", async () => {
  const rig = new Rig()
  rig.fault = new Error("half an exchange")
  rig.thread = rig.place.entry!.begin(rig.task)
  await expect(rig.thread.start()).rejects.toBe(rig.fault)
  expect(rig.take()).toEqual(["start", "leave"])
  expect(rig.thread.isIn).toBe(false)
})

inRust(
  "a wait in a mapping has the buffer before the kernel looks, and again after a sleep",
  async () => {
    const rig = await Rig.started()
    rig.hasBuffer = false
    rig.onSleep = () => {
      // In its first sleep it waits for the buffer and is in. The next one is that of the wait. Then another file is mapped there.
      if (rig.thread!.isIn) return
      rig.onSleep = undefined
      rig.hasBuffer = false
    }
    expect(await rig.instruction(WAIT32, MAPPED, 0n, A_WHILE)).toBe(BigInt(TIMED_OUT))
    const events = rig.take()
    expect(events.filter((event) => event === "request")).toHaveLength(2)
    const turns = events.filter((event) => event !== "sleep")
    expect(turns.slice(0, 5)).toEqual(["before", "request", "leave", "enter", "request"])
    expect(rig.hasBuffer).toBe(true)
  },
)

inRust("a wait in a mapping has the buffer again after a handler", async () => {
  const rig = await Rig.started()
  rig.raise(Signal.INT, () => {
    rig.events.push("handler")
    rig.hasBuffer = false
  })
  await rig.instruction(WAIT32, MAPPED, 0n, A_WHILE)
  const events = rig.take().filter((event) => event !== "sleep")
  const handled = events.indexOf("handler")
  expect(events.slice(handled + 1, handled + 3)).toEqual(["before", "request"])
})

for (const [name, args] of [
  ["__waffle_wait32", [MAPPED - 8, 0, A_WHILE, 16]],
  ["__waffle_wait64", [MAPPED - 8, 0n, A_WHILE, 16]],
] as const)
  inRust(`${name} of a program that nobody has prepared can be in a mapping`, async () => {
    const rig = await Rig.started({ isPrepared: false, hasNotes: false })
    rig.hasBuffer = false
    expect(await rig.call(name, ...args)).toBe(TIMED_OUT)
    const events = rig.take().filter((event) => event !== "sleep")
    expect(events.slice(0, 4)).toEqual(["before", "request", "leave", "enter"])
    expect(events).toContain("after")
  })

inRust(
  "such a wait has nothing around it while nothing is mapped, and asks the kernel itself for that",
  async () => {
    const rig = await Rig.started({ isMapped: false, isPrepared: false, hasNotes: false })
    const { hasMaps } = rig
    rig.hasMaps = () => {
      throw new Error("A wait needs no JavaScript")
    }
    expect(await rig.call("__waffle_wait32", PRIVATE, 1, FOR_EVER, 0)).toBe(NOT_EQUAL)
    expect(await rig.call("__waffle_wait64", PRIVATE, 1n, FOR_EVER, 0)).toBe(NOT_EQUAL)
    rig.hasMaps = hasMaps
    rig.map()
    expect(await rig.call("__waffle_wait32", PRIVATE, 1, FOR_EVER, 0)).toBe(NOT_EQUAL)
    expect(rig.take()).toEqual(["before", "after"])
  },
)

for (const isForked of [false, true])
  inRust(
    `a wake through the table of ${isForked ? "a fork's copies" : "a program"} has an exchange around it, unless nothing is mapped`,
    async () => {
      const program = { isPrepared: false, hasNotes: false }
      const rig = await Rig.started({ ...program, isMapped: false })
      const wake = rig.waking(isForked)
      const { hasMaps } = rig
      rig.hasMaps = () => {
        throw new Error("A wake needs no JavaScript")
      }
      expect(await wake(MAPPED, 1)).toBe(0)
      rig.hasMaps = hasMaps
      expect(rig.take()).toEqual([])
      rig.map()
      expect(await wake(MAPPED, 1)).toBe(0)
      expect(rig.take()).toEqual(["before", "after"])
    },
  )

inRust(
  "a program that waits for nothing, or only for short words, has these exchanges too",
  async () => {
    const program = { isPrepared: false, hasNotes: false }
    const [short, long] = ["__waffle_wait32", "__waffle_wait64"]
    const waker = await Rig.started({ ...program, lacks: [short, long] })
    expect(await waker.waking()(MAPPED, 1)).toBe(0)
    expect(waker.take()).toEqual(["before", "after"])
    const waiter = await Rig.started({ ...program, lacks: [long] })
    expect(await waiter.call(short, MAPPED, 1, FOR_EVER, 0)).toBe(NOT_EQUAL)
    expect(waiter.take()).toEqual(["before", "after"])
  },
)

inRust("a wake through the table of a prepared program is only for private memory", async () => {
  const rig = await Rig.started()
  expect(await rig.waking()(PRIVATE, 1)).toBe(0)
  expect(rig.take()).toEqual([])
})

inRust("a wait in private memory never asks for a buffer", async () => {
  const rig = await Rig.started()
  rig.hasBuffer = false
  expect(await rig.instruction(WAIT32, PRIVATE, 0n, A_WHILE)).toBe(BigInt(TIMED_OUT))
  expect(rig.take()).not.toContain("request")
})

inRust("mapping_work stays in while it waits, and no handler runs before it is over", async () => {
  const rig = await Rig.started()
  const { kernel } = rig.world
  let left = 2
  const work = rig.placement.blocking(
    rig.place.seat,
    rig.place.entry!.staying({
      arity: 0,
      restart: Restart.NOINTR,
      interrupted: () => EINTR,
      isQuiet: () => true,
      call() {
        rig.events.push("work")
        if (left-- === 0) return 0
        kernel.parkedAt = kernel.proc(rig.task.slot, P.Wake)
        return BLOCK
      },
    }),
  )
  rig.onSleep = () => {
    rig.onSleep = undefined
    expect(rig.thread!.isIn).toBe(true)
    rig.raise(Signal.INT, () => void rig.events.push("handler"))
  }
  expect(await rig.run("", work, [])).toBe(0)
  expect(rig.take()).toEqual(["work", "sleep", "work", "sleep", "work"])
  await rig.call("sched_yield")
  expect(rig.take()).toContain("handler")
})

inRust(
  "an exchange that breaks in mapping_work ends the program as one of a call does",
  async () => {
    const rig = await Rig.started()
    const { seat, entry } = rig.place
    const breaks = (error: unknown) =>
      rig.placement.blocking(
        seat,
        entry!.staying({
          arity: 0,
          restart: Restart.NOINTR,
          interrupted: () => EINTR,
          call() {
            throw error
          },
        }),
      )
    const other = new Error("something else")
    await expect(rig.run("", breaks(other), [])).rejects.toBe(other)
    expect(rig.task.over).toBeUndefined()
    rig.fault = new Error("half an exchange")
    await expect(rig.run("", breaks(rig.fault), [])).rejects.toBe(LEAVE)
    expect(rig.task.over).toBe(Signal.KILL)
    expect(rig.thread!.isIn).toBe(true)
  },
)

inRust(
  "a buffer that never comes is the answer of mapping_work, unless the memory is torn",
  async () => {
    const rig = await Rig.started()
    const work = mappingWork(rig)
    rig.isPatient = true
    rig.hasBuffer = false
    rig.refusal = Errno.NOMEM
    expect(await rig.run("", work, [])).toBe(Errno.NOMEM)
    expect(rig.task.over).toBeUndefined()
    expect(rig.thread!.isIn).toBe(true)
    const events = rig.take()
    expect(events).not.toContain("leave")
    expect(events.filter((event) => event === "request")).toHaveLength(1)
    rig.refusal = 0
    expect(await rig.run("", work, [])).toBe(0)
    expect(rig.take()).not.toContain("leave")

    rig.hasBuffer = false
    rig.onSleep = () => (rig.fault = new Error("half an exchange"))
    await expect(rig.run("", work, [])).rejects.toBe(LEAVE)
    expect(rig.task.over).toBe(Signal.KILL)
  },
)

inRust("a handler that sleeps right after mapping_work is out meanwhile", async () => {
  const rig = await Rig.started()
  const { kernel } = rig.world
  const { seat, entry } = rig.place
  expect(await rig.run("", mappingWork(rig), [])).toBe(0)
  rig.take()
  let hasSlept = false
  const sleeps = rig.placement.blocking(seat, {
    arity: 0,
    restart: Restart.SYS,
    interrupted: () => EINTR,
    call() {
      if (hasSlept) return 0
      hasSlept = true
      kernel.parkedAt = kernel.proc(rig.task.slot, P.Wake)
      return BLOCK
    },
  })
  rig.onSleep = () => expect(rig.thread!.isIn).toBe(false)
  const handler = entry!.aroundHandlers(sleeps as unknown as () => number)
  expect(await rig.run("", handler as unknown as WebAssembly.ImportValue, [])).toBe(0)
  expect(rig.take().filter((event) => event === "leave")).toHaveLength(1)
  expect(rig.thread!.isIn).toBe(true)
})

inRust(
  "a call that gives way is out meanwhile, and goes on by itself after what it had to bring",
  async () => {
    const rig = await Rig.started()
    const { calls } = rig.world
    const { hold, asleep } = heldOnce(rig)
    rig.hold = hold
    const given: boolean[] = []
    rig.task.yielding = true
    await rig.place.entry!.sleep(
      rig.task,
      (p) => {
        given.push(p.yielding)
        p.yielding = false
        return asleep()
      },
      (p) => calls.gone(p),
    )
    expect(given.at(-1)).toBe(true)
    expect(given.slice(0, -1)).not.toContain(true)
    expect(rig.take()).toEqual(["before", "leave", "enter"])
  },
)

inRust(
  "a program that has mapped nothing calls as before, and nothing is loaded for it",
  async () => {
    const rig = await Rig.started({ isMapped: false })
    const { from, to } = await rig.pipe()
    expect(await rig.move("fd_write", to, PRIVATE, 4)).toBe(0)
    expect(await rig.move("fd_read", from, PRIVATE, 4)).toBe(0)
    expect(await rig.call("sched_yield")).toBe(0)
    expect(rig.take()).toEqual([])
    await rig.place.entry!.readyToFill()
    expect(rig.loads).toBe(0)
    rig.map()
    await rig.place.entry!.readyToFill()
    expect(rig.loads).toBe(1)
  },
)

inRust("such a program asks the kernel in Wasm, before each call and after it", async () => {
  const rig = await Rig.started({ isMapped: false })
  const { to } = await rig.pipe()
  rig.hasMaps = () => {
    throw new Error("A call needs no JavaScript for this")
  }
  expect(await rig.call("getpid")).toBeGreaterThan(0)
  expect(await rig.call("interrupted")).toBe(0)
  expect(await rig.call("clock_time_get", Clock.MONOTONIC, 0n, OUT)).toBe(0)
  expect(await rig.call("sched_yield")).toBe(0)
  expect(await rig.move("fd_write", to, PRIVATE, 4)).toBe(0)
  expect(await rig.instruction(WAIT32, PRIVATE, 5n, FOR_EVER)).toBe(BigInt(NOT_EQUAL))
  expect(await rig.instruction(NOTIFY, PRIVATE, 1n, 0n)).toBe(0n)
  expect(rig.take()).toEqual([])
})

inRust(
  "a read that began with nothing mapped takes the news of what a sibling has mapped meanwhile",
  async () => {
    const rig = await Rig.started({ isMapped: false })
    const { from, to } = await rig.pipe()
    rig.onSleep = () => {
      rig.onSleep = undefined
      rig.map()
      rig.world.by.write(rig.task, to, Uint8Array.of(7))
    }
    expect(await rig.move("fd_read", from, PRIVATE, 1)).toBe(0)
    const events = rig.take()
    expect(events).not.toContain("before")
    expect(events.at(-1)).toBe("after")
  },
)

inRust(
  "a call that waits for memory says so to its own sleep, and not to that of an exchange before it",
  async () => {
    const rig = await Rig.started({ isMapped: false })
    const { from, to } = await rig.pipe()
    const { task } = rig
    const { hold, asleep } = heldOnce(rig)
    rig.onBlock = () => {
      rig.onBlock = undefined
      task.needsRoom = ForRoom.BEGINS
      // A sibling maps a file before the call sleeps.
      rig.map()
      rig.hold = hold
    }
    const marks: ForRoom[] = []
    rig.onSleep = () => {
      // As a host does, for which each sleep uses it up.
      marks.push(task.needsRoom)
      task.needsRoom = ForRoom.NO
      if (rig.hold) return void asleep()
      rig.onSleep = undefined
      rig.world.by.write(task, to, Uint8Array.of(7))
    }
    expect(await rig.move("fd_read", from, PRIVATE, 1)).toBe(0)
    expect(marks).toEqual([ForRoom.NO, ForRoom.BEGINS])
    expect(rig.take().slice(0, 4)).toEqual(["before", "sleep", "leave", "sleep"])
  },
)

inRust(
  "a call whose mapping has gone meanwhile is over like any other, so a later sleep brings the stores out",
  async () => {
    const rig = await Rig.started()
    const { from, to } = await rig.pipe()
    rig.onSleep = () => {
      rig.onSleep = undefined
      rig.map(false)
      rig.world.by.write(rig.task, to, Uint8Array.of(7))
    }
    expect(await rig.move("fd_read", from, PRIVATE, 1)).toBe(0)
    expect(rig.take()[0]).toBe("before")
    rig.map()
    expect(await rig.call("__waffle_wait32", PRIVATE + 8, 0, A_WHILE, 0)).toBe(TIMED_OUT)
    expect(rig.take().slice(0, 2)).toEqual(["before", "leave"])
  },
)

inRust("a program that can't map anything has no part in this", async () => {
  const rig = new Rig({ canMap: false })
  expect(rig.place.entry).toBeUndefined()
  expect(rig.entries).toBe(0)
  expect(await rig.call("sched_yield")).toBe(0)
  expect(rig.take()).toEqual([])
  expect(rig.loads).toBe(0)
})

inRust("a program without notes has the same exchanges, and nobody notes for it", async () => {
  const rig = await Rig.started({ hasNotes: false })
  expect(await rig.call("clock_time_get", Clock.MONOTONIC, 0n, MAPPED)).toBe(0)
  expect(await rig.call("sched_yield")).toBe(0)
  expect(rig.take()).toEqual(["before", "after"])
})

inRust(
  "mmap asks the host first, and its instructions ask about the new place before it is used",
  async () => {
    const rig = await Rig.started({ isMapped: false })
    const place = (operation: number, capacity: number) =>
      [operation, -1, 0n, PAGE, 0, 0, 0, MAPPED, MAPPED + PAGE, capacity, OUT] as const
    await rig.call("mmap_shared", ...place(MAP, 0))
    await rig.call("mmap_shared", ...place(SYNC, 0))
    expect(rig.take()).toEqual([])
    expect(rig.header.mapped).toBeUndefined()
    rig.errno = 48
    expect(await rig.call("mmap_shared", ...place(MAP, PAGE))).toBe(rig.errno)
    expect(rig.take()).toEqual(["mapping"])
    expect(rig.header.mapped).toBeUndefined()
    rig.errno = 0
    rig.map()
    await rig.call("mmap_shared", ...place(MAP, 2 * PAGE))
    expect(rig.header.mapped).toEqual({ from: MAPPED, bytes: 2 * PAGE })
    expect(rig.take()[0]).toBe("mapping")
  },
)

inRust(
  "a program can't catch the end of its exchange, and its thread leaves nothing behind",
  async () => {
    const rig = await Rig.started()
    rig.fault = new Error("half an exchange")
    await expect(rig.call("sched_yield")).rejects.toBe(LEAVE)
    expect(rig.task.over).toBe(Signal.KILL)
    rig.fault = undefined
    expect(rig.thread!.isIn).toBe(true)
    await rig.thread!.before()
    rig.thread!.leave()
    expect(rig.thread!.isIn).toBe(false)
    expect(rig.take()).toEqual(["before", "before", "leave"])
    await expect(rig.instruction(ADD64, MAPPED, 0n, 0n)).rejects.toThrow("Nobody runs")
  },
)

inRust(
  "a buffer that can't be had ends the program, and one that comes lets the call go on",
  async () => {
    const rig = await Rig.started()
    rig.refusal = 0
    rig.hasBuffer = false
    expect(await rig.call("sched_yield")).toBe(0)
    expect(rig.loads).toBe(1)
    expect(rig.rooms).toBe(1n)
    rig.refusal = Errno.NOMEM
    rig.hasBuffer = false
    await expect(rig.call("sched_yield")).rejects.toBe(LEAVE)
    expect(rig.task.over).toBe(Signal.KILL)
    rig.thread!.leave()
    expect(rig.rooms).toBe(0n)
  },
)

inRust(
  "a memory that is torn on the way out to a sleep ends the program with a signal",
  async () => {
    const rig = await Rig.started()
    const { from } = await rig.pipe()
    // Its stores are out already, and only its count is left.
    rig.onBlock = () => (rig.fault = new Error("half an exchange"))
    await expect(rig.move("fd_read", from, MAPPED, 1)).rejects.toBe(LEAVE)
    expect(rig.task.over).toBe(Signal.KILL)
    expect(rig.thread!.isIn).toBe(false)
    const events = rig.take()
    expect(events[0]).toBe("before")
    expect(events.at(-1)).toBe("leave")
  },
)

inRust(
  "a thread that could not leave is still in, and its next call has its exchanges",
  async () => {
    const rig = await Rig.started()
    const { from } = await rig.pipe()
    const full = new RangeError("the stack is full")
    rig.onBlock = () => (rig.stuck = full)
    // It never gets to sleep.
    rig.onSleep = () => void rig.world.signals.kill(rig.task.pid, Signal.KILL)
    await expect(rig.move("fd_read", from, MAPPED, 1)).rejects.toBe(full)
    expect(rig.task.over).toBeUndefined()
    expect(rig.thread!.isIn).toBe(true)
    rig.onBlock = undefined
    rig.take()
    expect(await rig.call("sched_yield")).toBe(0)
    expect(rig.take()).toEqual(["before", "after"])
  },
)

inRust("a thread that is ended in its sleep is out and stays out", async () => {
  const rig = await Rig.started()
  const { from } = await rig.pipe()
  rig.onSleep = () => rig.world.signals.kill(rig.task.pid, Signal.KILL)
  await expect(rig.move("fd_read", from, MAPPED, 1)).rejects.toBe(LEAVE)
  expect(rig.world.kernel.proc(rig.task.slot, P.Kill)).toBe(Signal.KILL)
  expect(rig.thread!.isIn).toBe(false)
  const events = rig.take()
  expect(events.slice(-2)).toEqual(["leave", "sleep"])
  rig.stuck = new Error("the thread is not in")
  expect(() => rig.thread!.leave()).toThrow(rig.stuck)
  expect(rig.thread!.isIn).toBe(false)
})
