/** A selected Rust core must never leave an inotify queue or terminal owned by the other core. */
import { tryCreateHost } from "../processes.ts"
import { afterAll, expect, spyOn, test } from "bun:test"
import { PathRows } from "../core/path-rows.ts"
import { CombinedCalls, PageInRust } from "../core.ts"
import { Errno, G, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { ModeFlag } from "../../../kernel/tables/store.ts"
import { idle } from "../world.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"
import { addConsole } from "../../../kernel/devices/console.ts"
import { CONSOLE } from "../../../kernel/devices/number.ts"
import { folderOf, folderOnPage } from "../../../kernel/node/folder/install.ts"
import { PageWatches } from "../../../kernel/page/page-watch.ts"
import { Notices } from "../../../kernel/page/own/notices.ts"
import { PageTerminals } from "../../../kernel/page/own/terminals.ts"
import { Errno as Vfs } from "../../../vfs/errno.ts"
import { pageStore } from "./page-store.ts"

const selected = await chooseForFile(afterAll)
const inRust = test.skipIf(selected === Core.TYPESCRIPT)
const listener = { onBatch() {} }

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
  const { watches, page, lock, beside } = pageStore()
  const names: (string | null)[] = []
  const leave = await watches.watch("/", {
    onBatch: ({ events }) => names.push(...events.map(({ name }) => name)),
  })
  const fallback = spyOn(page, "tryUpdate")
  try {
    expect(beside.system.mkdir("/one")).toBe(0)
    lock.take()
    const flush = watches.flush()
    lock.drop()
    await flush
    expect(names).toEqual(["one"])
    expect(fallback).not.toHaveBeenCalled()
  } finally {
    fallback.mockRestore()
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
  // As in a host, select the core before the constructor installs any registered features.
  const { kernel, files, image } = pageStore().beside.world.calls
  const calls = new CombinedCalls(kernel, files, image, idle)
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
    page.update(() => {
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
  const answer = page.update(() => {
    page.set(G.Marks, before + 1)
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
  expect(page.update(() => worker.typeKeys(terminal, Uint8Array.of(65, 13)))).toBe(2)
  expect(page.words[G.Notes]).not.toBe(0)
  now = 60_000
  expect(later.ready).toBe(worker)
  page.update(() => {})
  const echo = new Uint8Array(8)
  const count = later.terminals.look(terminal, echo)
  expect(echo.slice(0, count)).toEqual(Uint8Array.of(65, 13, 10))
  expect(later.terminals.look(terminal, echo)).toBe(0)
  later.terminals.askEnd(terminal)
  worker.close(slot, fd)
})

inRust("the page still closes files of mounted folders after releasing the lock", () => {
  const { page, core } = pageStore()
  folderOnPage.tables!(page)
  const rust = core!.ready!
  page.pageCore = new PageInRust(
    page,
    rust.modules,
    () => {},
    () => rust,
  )
  const closes = spyOn(folderOf(page), "closeNow")
  try {
    page.update(() => {})
    expect(closes).toHaveBeenCalledTimes(1)
  } finally {
    closes.mockRestore()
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
  files.begin()
  try {
    expect(side.type(terminal, Uint8Array.of(65))).toBe(1)
    expect(page.words[G.Notes]).not.toBe(0)
  } finally {
    files.end()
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
    page.mutex.take()
    page.set(G.Marks, before + 1)
    try {
      if (operation === "watch") await watches.watch("/", listener)
      else {
        const number = await page.whenFree(() => core!.terminals.make(24, 80, 0, false))
        expect(number).toBeGreaterThanOrEqual(0)
        core!.terminals.askEnd(number!)
      }
      expect(page.words[G.Marks]).toBe(before)
      expect(page.mutex.held()).toBe(false)
    } finally {
      watches.stop()
    }
  })
