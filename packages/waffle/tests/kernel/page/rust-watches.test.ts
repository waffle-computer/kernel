/** A selected Rust core must never leave an inotify queue or terminal owned by the other core. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { PageInRust, PAGE_OWNER } from "../core.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"
import { addConsole } from "../../../kernel/devices/console.ts"
import { CONSOLE } from "../../../kernel/devices/number.ts"
import { PageWatches } from "../../../kernel/page/page-watch.ts"
import { Notices } from "../../../kernel/page/own/notices.ts"
import { PageTerminals } from "../../../kernel/page/own/terminals.ts"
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
    await expect(watches.watch("/", listener)).rejects.toThrow(/watch/)
  } finally {
    watches.stop()
  }
})

inRust("a page without a free process reports which watch failed", async () => {
  const { page, watches } = pageStore()
  while (page.createHost(PAGE_OWNER) >= 0);
  try {
    await expect(watches.watch("/", listener)).rejects.toThrow(/watch/)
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
  const { calls } = pageStore().beside.world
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
