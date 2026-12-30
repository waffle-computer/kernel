/** A selected Rust core must never leave an inotify queue or terminal owned by the other core. */
import { tryCreateHost } from "../processes.ts"
import { afterAll, expect, spyOn, test } from "bun:test"
import { PathRows } from "../core/path-rows.ts"
import { holderOf, LockKeeper } from "../lock-keeper.ts"
import { PageInRust } from "../core.ts"
import { Errno, G, NONE, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { ModeFlag } from "../../../kernel/tables/store.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"
import { addConsole } from "../../../kernel/devices/console.ts"
import { CONSOLE } from "../../../kernel/devices/number.ts"
import { openSync } from "node:fs"
import { computer } from "../../../kernel/node/folder/computer.ts"
import { PAGE_TURN } from "../../../kernel/node/folder/for-threads.ts"
import { Table, TABLE_BYTES } from "../../../kernel/node/folder/table.ts"
import { Turn } from "../../../kernel/node/folder/turn.ts"
import { pageFolder } from "../../../kernel/node/folder/install.ts"
import { PageWatches } from "../../../kernel/page/page-watch.ts"
import { Notices } from "../../../kernel/page/own/notices.ts"
import { PageTerminals } from "../../../kernel/page/own/terminals.ts"
import { Errno as Vfs } from "../../../vfs/errno.ts"
import { pageStore, type PageStore } from "./page-store.ts"

const selected = await chooseForFile(afterAll)
const inRust = test.skipIf(selected === Core.TYPESCRIPT)
const listener = { onBatch() {} }

function whileHeld<T>({ mutex }: PageStore["page"], work: () => T): T {
  expect(mutex.tryTake()).toBe(true)
  try {
    return work()
  } finally {
    mutex.drop()
  }
}

function unavailable() {
  const store = pageStore()
  const core = new PageInRust(
    store.page,
    store.core!.ready!.modules,
    () => {},
    () => {
      throw new Error("no memory for the module")
    },
  )
  store.page.pageCore = core
  return { ...store, core }
}

inRust("a missing instance cannot open a watch in the other core", async () => {
  const { page, files, tables, core } = unavailable()
  const watches = new PageWatches(page, files, tables, core.watches)
  try {
    await expect(watches.watch("/", listener)).rejects.toMatchObject({ errno: Vfs.ENOMEM })
  } finally {
    watches.stop()
  }
})

inRust("a page without a free process reports which watch failed", async () => {
  const { page, watches } = pageStore()
  while (tryCreateHost(page, PAGE_OWNER) >= 0);
  try {
    await expect(watches.watch("/", listener)).rejects.toMatchObject({ errno: Vfs.EAGAIN })
  } finally {
    watches.stop()
  }
})

inRust("a busy watch read retries in Rust and delivers the event once", async () => {
  const { watches, core, lock, beside } = pageStore()
  const names: (string | null)[] = []
  const leave = await watches.watch("/", {
    onBatch: ({ events }) => names.push(...events.map(({ name }) => name)),
  })
  const take = spyOn(core!.watches, "take")
  try {
    expect(beside.system.mkdir("/one")).toBe(0)
    lock.take()
    const flush = watches.flush()
    lock.drop()
    await flush
    expect(names).toEqual(["one"])
    expect(take.mock.results[0]?.value).toBeUndefined()
    expect(take.mock.results.some(({ value }) => typeof value === "number" && value > 0)).toBe(true)
  } finally {
    take.mockRestore()
    await leave()
    watches.stop()
  }
})

inRust("a watch descriptor belongs to Rust on add, read and removal", async () => {
  const { watches, core } = pageStore()
  const leave = await watches.watch("/", listener)
  const make = spyOn(core!, "make")
  try {
    make.mockReturnValueOnce(undefined)
    await expect(watches.watch("/", listener)).rejects.toThrow(/watch/)
    make.mockReturnValueOnce(undefined)
    await expect(watches.flush()).rejects.toThrow(/watch/)
    make.mockReturnValueOnce(undefined)
    await expect(leave()).rejects.toThrow(/watch/)
  } finally {
    make.mockRestore()
    watches.stop()
  }
})

inRust("terminal creation cannot switch cores on a missing instance", async () => {
  const { page, core } = unavailable()
  const notices = new Notices(page.words)
  const terminals = new PageTerminals({
    core,
    kernel: page,
    slot: 0,
    notices,
    call: async (work) => work(),
  })
  try {
    await expect(terminals.openUnseen()).rejects.toThrow(/terminal/)
  } finally {
    notices.stop()
  }
})

inRust("the host installs no second open or stat for the console", () => {
  const { calls } = pageStore().beside.world
  expect(calls.kernel.core).toBeDefined()
  addConsole(calls)
  expect(calls.devices.has(CONSOLE)).toBe(false)
  expect(calls.deviceStats.has(CONSOLE)).toBe(false)
})

const actions = {
  type: (side: Side) => side.type(0, Uint8Array.of(1)),
  look: (side: Side) => side.look(0, new Uint8Array(1)),
  resize: (side: Side) => side.askSize(0, 10, 20),
  close: (side: Side) => side.askEnd(0),
  left: (side: Side) => side.isLeft(0),
  notes: (side: Side) => side.serveNotes(),
  open: (side: Side) => side.open(0, 0),
  drain: (side: Side) => side.drain(0, 0, [], () => {}),
}
type Side = PageInRust["terminals"]

for (const [name, act] of Object.entries(actions))
  inRust(`a missing terminal instance reports the operation on ${name}`, () => {
    const { core } = unavailable()
    const side = core.terminals
    expect(() => act(side)).toThrow(/terminal/)
  })

inRust("keys and notes use Rust even when the page has the lock", () => {
  const { core, page } = pageStore()
  const side = core!.terminals
  const terminal = side.make(24, 80, 0, false)
  const typed = spyOn(core!.ready!, "typeKeys")
  const served = spyOn(core!.ready!, "lookAfter")
  try {
    whileHeld(page, () => {
      expect(side.type(terminal, Uint8Array.of(65))).toBe(1)
      expect(page.mutex.held()).toBe(true)
      expect(served).not.toHaveBeenCalled()
    })
    expect(typed).toHaveBeenCalledTimes(1)
    expect(served).toHaveBeenCalled()
  } finally {
    typed.mockRestore()
    served.mockRestore()
    side.askEnd(terminal)
  }
})

inRust("a note waits for an instance without failing a committed update", () => {
  const { page } = unavailable()
  const before = page.words[G.Marks]!
  const pending = 1 << 1
  Atomics.or(page.words, G.Notes, pending)
  const answer = whileHeld(page, () => {
    page.words[G.Marks] = before + 1
    return "done"
  })
  expect(answer).toBe("done")
  expect(page.words[G.Marks]).toBe(before + 1)
  expect(page.words[G.Notes]).toBe(pending)
})

inRust("keys left during a failed start arrive when there is an instance again", () => {
  const { page, core } = pageStore()
  const worker = core!.ready!
  const slot = worker.createHost()
  const terminal = core!.terminals.make(24, 80, 0, false)
  const fd = core!.terminals.open(slot, terminal)
  let now = 0
  const later = new PageInRust(
    page,
    worker.modules,
    () => {},
    () => {
      if (!now) throw new Error("no memory for the module")
      return worker
    },
    () => now,
  )
  page.pageCore = later
  expect(later.ready).toBeUndefined()
  expect(whileHeld(page, () => worker.typeKeys(terminal, Uint8Array.of(65, 13)))).toBe(2)
  expect(page.words[G.Notes]).not.toBe(0)
  now = 60_000
  expect(later.ready).toBe(worker)
  whileHeld(page, () => {})
  const echo = new Uint8Array(8)
  const count = later.terminals.look(terminal, echo)
  expect(echo.slice(0, count)).toEqual(Uint8Array.of(65, 13, 10))
  expect(later.terminals.look(terminal, echo)).toBe(0)
  later.terminals.askEnd(terminal)
  worker.close(slot, fd)
})

inRust("the page still closes files of mounted folders after releasing the lock", () => {
  const { page, core } = pageStore()
  const closed: number[] = []
  const folder = pageFolder(page, {
    ...computer,
    close(file) {
      expect(page.mutex.held()).toBe(false)
      closed.push(file)
      return computer.close(file)
    },
  })
  const table = new Table(new SharedArrayBuffer(TABLE_BYTES))
  folder.share({ table, turn: new Turn(table.turnAt(PAGE_TURN)), thread: PAGE_TURN })
  const rust = core!.ready!
  page.pageCore = new PageInRust(
    page,
    rust.modules,
    () => {},
    () => rust,
  )
  const file = openSync(import.meta.path, "r")
  try {
    const seen = computer.look(file)
    if (typeof seen === "number") throw new Error(`cannot inspect file: ${seen}`)
    const ticket = folder.open(
      () => file,
      seen,
      (number) => number,
    )
    expect(ticket).toBeGreaterThan(0)
    whileHeld(page, () => {
      folder.closeLater(ticket)
      expect(closed).toEqual([])
    })
    expect(closed).toEqual([file])
    expect(table.enter(ticket)).toBe(NONE)
    whileHeld(page, () => {})
    expect(closed).toEqual([file])
  } finally {
    if (!closed.length) computer.close(file)
  }
})

test("a watch cannot ask the page to supply its own missing name", async () => {
  const { watches, beside } = pageStore()
  try {
    beside.root.awaitNames("/late")
    const row = beside.world.rowOf("/late")
    expect(new PathRows(beside.world).hasFlag(row, ModeFlag.NAMES_COME)).toBe(true)
    await expect(watches.watch("/late/x", listener)).rejects.toThrow(
      `cannot watch /late/x: ${-Errno.NOENT}`,
    )
  } finally {
    watches.stop()
  }
})

inRust("a file change hands the page's keys to Rust after dropping the lock", () => {
  const { core, files, page } = pageStore()
  const side = core!.terminals
  const terminal = side.make(24, 80, 0, false)
  expect(files.lock).toBe(page.mutex)
  expect(files.lock.tryTake()).toBe(true)
  try {
    expect(side.type(terminal, Uint8Array.of(65))).toBe(1)
    expect(page.words[G.Notes]).not.toBe(0)
  } finally {
    files.lock.drop()
  }
  expect(page.words[G.Notes]).toBe(0)
  side.askEnd(terminal)
})

for (const operation of ["watch", "terminal"] as const)
  inRust(`a ${operation} recovers a change whose undo was cut short`, async () => {
    const { core, page, watches } = pageStore()
    const before = page.words[G.Marks]!
    // The test deliberately leaves the lock across turns.
    page.mutex.onMisused = () => {}
    const lock = new LockKeeper(page, PAGE_OWNER)
    lock.take()
    lock.cutOff(G.Marks, before + 1)
    expect(page.words[G.Marks]).toBe(before + 1)
    try {
      if (operation === "watch") await watches.watch("/", listener)
      else {
        const number = await page.whenFree(() => core!.terminals.make(24, 80, 0, false))
        expect(number).toBeGreaterThanOrEqual(0)
        core!.terminals.askEnd(number!)
      }
      expect(page.words[G.Marks]).toBe(before)
      expect(holderOf(page)).toBe(0)
    } finally {
      watches.stop()
    }
  })
