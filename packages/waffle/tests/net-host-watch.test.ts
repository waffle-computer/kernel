import { expect, test } from "bun:test"
import { NetHost } from "../browser/net/host.js"
import { RingWriter, createRing } from "../browser/net/ring.js"
import { Kind } from "../browser/net/protocol.js"
import type { NotificationWaitSet } from "../browser/notification-wait.js"
import type { GuestWatchReadiness } from "../core/wasi/guest-watch.js"
import { guestWatches, longQueue } from "./fixtures/watch-vfs.js"

/** A single-thread stand-in for the armed set: one sequence word plus the filesystem counter. */
function waitSet(cells: Int32Array, onWait: (count: number, deadline: number) => void = () => {}) {
  const sequence = new Int32Array(new SharedArrayBuffer(4))
  let closed = false
  let waits = 0
  const set: NotificationWaitSet = {
    covered: true,
    get disposed() {
      return closed
    },
    sample: () => ({
      sequence: Atomics.load(sequence, 0),
      filesystem: Atomics.load(cells, 3),
      network: undefined,
      process: undefined,
    }),
    wait(observed, deadline) {
      onWait(++waits, deadline)
      if (closed) return "closed"
      if (Atomics.load(cells, 3) !== observed.filesystem) return "not-equal"
      const remaining = Math.max(0, deadline - performance.now())
      if (!remaining) return "timed-out"
      return Atomics.wait(sequence, 0, observed.sequence, remaining)
    },
    setProcessSubscriptions() {},
    dispose() {
      closed = true
    },
  }
  return { set, waits: () => waits }
}

function readiness(cells: Int32Array, pending = false): GuestWatchReadiness & { ready: boolean } {
  return {
    ready: pending,
    active: true,
    word: cells,
    pending() {
      return this.ready
    },
  }
}

const counter = () => new Int32Array(new SharedArrayBuffer(16))
/** Install a then that a guest could have replaced after runtime modules loaded. */
const replaceThen = (then: typeof Promise.prototype.then) =>
  Reflect.set(Promise.prototype, "then", then)

test("a pending guest watch ends poll(60000) without waiting", () => {
  const cells = counter()
  const host = new NetHost(createRing(), () => {})
  try {
    const { set, waits } = waitSet(cells)
    host.attachNotifications(set, () => readiness(cells, true))
    const start = performance.now()
    expect(host.poll(60000)).toBe(1)
    expect(performance.now() - start).toBeLessThan(1000)
    expect(waits()).toBe(0)
  } finally {
    host.dispose()
  }
})

test("a watch split across drain pages, then read to EAGAIN by id, lets poll wait", () => {
  const h = guestWatches()
  const host = new NetHost(createRing(), () => {})
  try {
    const { id, expected } = longQueue(h)
    // Room for a whole drain reply's records, so the first page empties the guest's buffer.
    h.guest.memory.grow(3)
    const page = h.guest.next(180_000)
    expect(page).toMatchObject({ errno: 0, id })
    expect(page.records.length).toBeLessThan(expected.length)
    expect(h.guest.ready()).toBe(1)
    const rest = h.guest.drain(id)
    expect(page.records.concat(rest.records)).toEqual(expected)
    // Every watch is idle now: readiness is 0 and a poll blocks until its deadline.
    expect(h.guest.ready()).toBe(0)
    const { set, waits } = waitSet(h.real.cells)
    host.attachNotifications(set, () => h.wasi.filesystemWatches)
    for (let attempt = 0; attempt < 3; attempt++) expect(host.poll(50)).toBe(0)
    expect(waits()).toBeGreaterThanOrEqual(3)
    expect(h.guest.close(id)).toBe(0)
  } finally {
    host.dispose()
    h.fs.close()
  }
})

test("a counter move without a pending guest watch keeps the original deadline", () => {
  const cells = counter()
  const host = new NetHost(createRing(), () => {})
  try {
    const { set, waits } = waitSet(cells, (count) => {
      if (count === 1) Atomics.add(cells, 3, 1)
    })
    host.attachNotifications(set, () => readiness(cells))
    const start = performance.now()
    expect(host.poll(80)).toBe(0)
    const elapsed = performance.now() - start
    expect(elapsed).toBeGreaterThanOrEqual(79)
    expect(elapsed).toBeLessThan(1000)
    expect(waits()).toBe(2)
  } finally {
    host.dispose()
  }
})

test("a closed wait set ends poll(60000) with no news", () => {
  const cells = counter()
  const host = new NetHost(createRing(), () => {})
  try {
    const { set } = waitSet(cells)
    set.dispose()
    host.attachNotifications(set, () => undefined)
    expect(host.poll(60000)).toBe(0)
  } finally {
    host.dispose()
  }
})

test("an expired poll ends even when every wait races irrelevant filesystem news", () => {
  const cells = counter()
  const host = new NetHost(createRing(), () => {})
  const delay = new Int32Array(new SharedArrayBuffer(4))
  try {
    const { set, waits } = waitSet(cells, (count, deadline) => {
      if (count !== 1) throw new Error("poll reentered an expired wait")
      Atomics.wait(delay, 0, 0, Math.max(0, deadline - performance.now()))
      Atomics.add(cells, 3, 1)
    })
    host.attachNotifications(set, () => undefined)
    expect(host.poll(100)).toBe(0)
    expect(waits()).toBe(1)
  } finally {
    host.dispose()
  }
})

test("a timed-out wait performs its final readiness scan before returning", () => {
  const cells = counter()
  const host = new NetHost(createRing(), () => {})
  const watches = readiness(cells)
  try {
    const { set, waits } = waitSet(cells, () => {
      watches.ready = true
    })
    host.attachNotifications(set, () => watches)
    expect(host.poll(100)).toBe(1)
    expect(waits()).toBe(1)
  } finally {
    host.dispose()
  }
})

test("an attached poll still reports helper ring news and local news once", async () => {
  const cells = counter()
  const ring = createRing()
  const host = new NetHost(ring, () => {})
  const writer = new RingWriter(ring)
  try {
    const { set } = waitSet(cells)
    host.attachNotifications(set, () => undefined)
    await writer.write(1, Kind.Data, new Uint8Array([1]))
    expect(host.poll(60000)).toBe(1)
    expect(host.poll(0)).toBe(0)
    const listener = host.listen("127.0.0.1", 49300)
    expect(host.connect("127.0.0.1", 49300)).toBeGreaterThan(0)
    expect(host.poll(60000)).toBe(1)
    expect(host.poll(0)).toBe(0)
    host.close(listener)
  } finally {
    writer.dispose()
    host.dispose()
  }
})

test("onNews wakes the engine on a commit only while a guest watch is pending", async () => {
  const cells = counter()
  const host = new NetHost(createRing(), () => {})
  let news = 0
  try {
    const watches = readiness(cells)
    host.attachNotifications(waitSet(cells).set, () => watches)
    host.onNews(() => news++)
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
    await settle()
    const quiet = news
    Atomics.add(cells, 3, 1)
    Atomics.notify(cells, 3)
    await settle()
    expect(news).toBe(quiet)
    watches.ready = true
    Atomics.add(cells, 3, 1)
    Atomics.notify(cells, 3)
    await settle()
    expect(news).toBe(quiet + 1)
    host.dispose()
    Atomics.add(cells, 3, 1)
    Atomics.notify(cells, 3)
    await settle()
    expect(news).toBe(quiet + 1)
  } finally {
    host.dispose()
  }
})

test("onNews wait loops never hand their callbacks to guest-replaceable schedulers", async () => {
  const cells = counter()
  const host = new NetHost(createRing(), () => {})
  const originalThen = Promise.prototype.then
  const originalQueue = globalThis.queueMicrotask
  const originalTimeout = globalThis.setTimeout
  const originalPost = MessagePort.prototype.postMessage
  const originalImmediate = globalThis.setImmediate
  const observed: string[] = []
  let news = 0
  // A pending check that commits forces the not-equal branch on every turn until it stops.
  let commits = 3
  try {
    const watches = readiness(cells)
    watches.pending = () => {
      if (commits-- > 0) Atomics.add(cells, 3, 1)
      return false
    }
    const observedThen = function (this: Promise<unknown>, ...args: never[]) {
      if (args.length) observed.push("then")
      return Reflect.apply(originalThen, this, args)
    }
    replaceThen(observedThen)
    globalThis.queueMicrotask = (callback) => {
      observed.push("queueMicrotask")
      originalQueue(callback)
    }
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      observed.push("setTimeout")
      return originalTimeout(...args)
    }) as typeof setTimeout
    globalThis.setImmediate = ((...args: Parameters<typeof setImmediate>) => {
      observed.push("setImmediate")
      return originalImmediate(...args)
    }) as typeof setImmediate
    MessagePort.prototype.postMessage = function (this: MessagePort, message: unknown) {
      observed.push("postMessage")
      originalPost.call(this, message)
    }
    host.attachNotifications(waitSet(cells).set, () => watches)
    host.onNews(() => news++)
    const settle = () => new Promise((resolve) => originalTimeout(resolve, 20))
    await settle()
    watches.ready = true
    watches.pending = () => watches.ready
    Atomics.add(cells, 3, 1)
    Atomics.notify(cells, 3)
    await settle()
  } finally {
    replaceThen(originalThen)
    globalThis.queueMicrotask = originalQueue
    globalThis.setTimeout = originalTimeout
    MessagePort.prototype.postMessage = originalPost
    globalThis.setImmediate = originalImmediate
    host.dispose()
  }
  expect(commits).toBeLessThan(0)
  expect(news).toBe(1)
  expect(observed).toEqual([])
})

/** Every kind of news, and how to publish it to `host`. */
const newsSources = [
  {
    name: "a helper record",
    async publish(_: NetHost, ring: SharedArrayBuffer) {
      const writer = new RingWriter(ring)
      await writer.write(1, Kind.Data, new Uint8Array([1]))
      writer.dispose()
    },
  },
  {
    name: "a local connection",
    async publish(host: NetHost) {
      host.listen("127.0.0.1", 49300)
      expect(host.connect("127.0.0.1", 49300)).toBeGreaterThan(0)
    },
  },
]
/** Leaves time for a callback that must not come. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 20))

for (const { name, publish } of newsSources) {
  test(`onNews reports ${name} from before it was registered, once`, async () => {
    const ring = createRing()
    const host = new NetHost(ring, () => {})
    try {
      await publish(host, ring)
      const called = Promise.withResolvers<void>()
      let news = 0
      host.onNews(() => {
        news++
        called.resolve()
      })
      await called.promise
      await settled()
      expect(news).toBe(1)
    } finally {
      host.dispose()
    }
  })

  test(`onNews stays quiet about ${name} that a poll already reported`, async () => {
    const ring = createRing()
    const host = new NetHost(ring, () => {})
    try {
      await publish(host, ring)
      expect(host.poll(0)).toBe(1)
      let news = 0
      host.onNews(() => news++)
      await settled()
      expect(news).toBe(0)
    } finally {
      host.dispose()
    }
  })
}

test("a second onNews replaces the callback and adds no second wake", async () => {
  const ring = createRing()
  const host = new NetHost(ring, () => {})
  const called = Promise.withResolvers<void>()
  let first = 0
  let second = 0
  try {
    host.onNews(() => first++)
    host.onNews(() => {
      second++
      called.resolve()
    })
    change(generationWord(ring), 0)
    await called.promise
    await settled()
    expect([first, second]).toEqual([0, 1])
  } finally {
    host.dispose()
  }
})

/** The ring's generation word, which every record changes. */
const generationWord = (ring: SharedArrayBuffer) => new Int32Array(ring, 0, 1)

function change(cells: Int32Array, index: number): void {
  Atomics.add(cells, index, 1)
  Atomics.notify(cells, index)
}

/** Both onNews loops: the word each one waits on, and a host whose loop watches it. */
const newsLoops = [
  {
    name: "ring",
    index: 0,
    open() {
      const ring = createRing()
      return { host: new NetHost(ring, () => {}), cells: generationWord(ring) }
    },
  },
  {
    name: "filesystem",
    index: 3,
    open() {
      const cells = counter()
      const host = new NetHost(createRing(), () => {})
      host.attachNotifications(waitSet(cells).set, () => readiness(cells, true))
      return { host, cells }
    },
  },
]

for (const { name, index, open } of newsLoops) {
  test(`onNews reports a ${name} change that arrives during its own callback`, async () => {
    const { host, cells } = open()
    const second = Promise.withResolvers<void>()
    let news = 0
    try {
      host.onNews(() => {
        news++
        host.poll(0)
        if (news === 1) change(cells, index)
        if (news === 2) second.resolve()
      })
      change(cells, index)
      await second.promise
    } finally {
      host.dispose()
    }
  })

  test(`onNews gives its thread a task while every callback sees another ${name} change`, async () => {
    const { host, cells } = open()
    let passes = 0
    let fired = false
    const finished = Promise.withResolvers<void>()
    try {
      const timer = setTimeout(() => {
        fired = true
        finished.resolve()
      }, 0)
      host.onNews(() => {
        // The changes end here, so a loop that never yields still comes back.
        if (fired || ++passes >= 100_000) return finished.resolve()
        change(cells, index)
      })
      change(cells, index)
      await finished.promise
      clearTimeout(timer)
      expect(fired).toBe(true)
    } finally {
      host.dispose()
    }
  })

  test(`disposing the host inside its ${name} callback leaves no waiter behind`, async () => {
    const { host, cells } = open()
    const called = Promise.withResolvers<void>()
    let disposed = false
    host.onNews(() => {
      disposed = true
      host.dispose()
      called.resolve()
    })
    // A pending file watch calls back at once. Another change would end the waiter it must not leave.
    if (!disposed) change(cells, index)
    await called.promise
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(Atomics.notify(cells, index)).toBe(0)
  })
}
