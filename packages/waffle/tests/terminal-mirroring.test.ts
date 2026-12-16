import { afterEach, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { Errno } from "../vfs/errno.js"
import { connectRuntimeView } from "../vfs/public/view.js"
import { connectPortView } from "../vfs/ownership/view-client.js"
import {
  decodeLeaderMessage,
  MIRROR_INPUT_BYTES,
  TERMINAL_RESET,
  VIEW_REVISION,
  ViewMessageKind,
  type LeaderMessage,
} from "../vfs/ownership/view-protocol.js"
import { ViewRevokeReason } from "../vfs/ownership/view-revoke.js"
import { PortViews, ViewRegistry, type ViewGrants } from "../vfs/ownership/view-registry.js"
import {
  collect,
  isReset,
  leaderTerminal as sharedTerminal,
  only,
  portView as servedPortView,
  registryView,
  settle,
  type Cleanup,
} from "./fixtures/mirror-views.js"
import { until } from "./fixtures/presence-pages.js"

const enc = new TextEncoder()
const dec = new TextDecoder()
const cleanup: Cleanup = []

afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

const leaderTerminal = (scrollbackBytes?: number) => sharedTerminal(cleanup, scrollbackBytes)
const portView = (grants: ViewGrants, views?: PortViews) => servedPortView(cleanup, grants, views)

test("a view hears nothing before it says ready, then init and a reset of each terminal", async () => {
  const { terminal, shared, local } = leaderTerminal()
  terminal.emit("before\n")
  await until(() => local.text === "before\n", "the leader reads its output")
  const views = new PortViews()
  const channel = new MessageChannel()
  const heard: unknown[] = []
  channel.port2.onmessage = (event: MessageEvent) => heard.push(event.data)
  cleanup.push(() => channel.port2.close())
  views.servePort(
    channel.port1,
    { terminals: [{ terminal: shared, writable: true }] },
    Promise.resolve({}),
  )
  terminal.emit("still nobody\n")
  await settle()
  expect(heard).toEqual([])

  channel.port2.postMessage({ kind: ViewMessageKind.Ready, rev: VIEW_REVISION, viewerId: "port" })
  await until(() => heard.length >= 2, "the view is served")
  const [init, reset] = heard.map(decodeLeaderMessage)
  expect(init).toMatchObject({
    kind: ViewMessageKind.Init,
    terminals: [{ id: shared.id, gen: 1, title: "", writable: true }],
  })
  expect(reset).toMatchObject({ kind: ViewMessageKind.Reset, term: shared.id })
  expect(
    dec.decode((reset as Extract<LeaderMessage, { kind: typeof ViewMessageKind.Reset }>).snapshot),
  ).toBe("before\nstill nobody\n")
})

test("the live terminal list adds and removes terminals as grants and terminals change", async () => {
  const first = leaderTerminal()
  const second = leaderTerminal()
  const registry = new ViewRegistry()
  const lists: string[][] = []
  let grants: ViewGrants = { terminals: [{ terminal: first.shared, writable: true }] }
  const { view, client } = registryView(cleanup, registry, () => grants)
  view.onTerminalsChange = (terminals) => lists.push(terminals.map((terminal) => terminal.id))
  await client.init
  expect(lists.at(-1)).toEqual([first.shared.id])

  grants = {
    terminals: [
      { terminal: first.shared, writable: true },
      { terminal: second.shared, writable: false },
    ],
  }
  registry.update(() => grants)
  await until(() => view.terminals.length === 2, "the second terminal is added")
  expect(view.terminals.map(({ id, readOnly }) => [id, readOnly])).toEqual([
    [first.shared.id, false],
    [second.shared.id, true],
  ])

  const removed = view.terminals[0]!
  const output = collect(removed.output)
  first.terminal.close()
  await until(() => view.terminals.length === 1, "the closed terminal is removed")
  expect(view.terminals[0]!.id).toBe(second.shared.id)
  await until(() => output.done, "the removed terminal's output ends")

  registry.update(() => ({}))
  await until(() => view.terminals.length === 0, "an ungranted terminal is removed")
})

test("a stalled view gets exactly one reset after it drains, and the leader's reader never waits", async () => {
  const window = 1024
  const { terminal, shared, local } = leaderTerminal(window)
  const view = await portView({ terminals: [{ terminal: shared, writable: false }] })
  const remote = only(view)
  const viewer = collect(remote.output)
  viewer.pause()

  const lines = Array.from(
    { length: 40 },
    (_, index) => `line ${String(index).padStart(2, "0")} `.padEnd(99, ".") + "\n",
  )
  for (const line of lines) terminal.emit(line)
  const written = lines.join("")
  // The leader reads everything at once while the view reads nothing.
  await until(() => local.text === written, "the leader reads every line")

  viewer.resume()
  await until(() => viewer.chunks.filter(isReset).length === 2, "the stalled view is reset")
  terminal.emit("tail\n")
  await until(() => viewer.text.endsWith("tail\n"), "live output follows the reset")
  await settle()

  const resets = viewer.chunks.filter(isReset)
  expect(resets).toHaveLength(2)
  // The first is the attach; the stall's own reset carries the scrollback.
  const snapshot = dec.decode(resets[1]!.subarray(TERMINAL_RESET.length))
  expect(snapshot.length).toBeGreaterThan(0)
  expect(snapshot.length).toBeLessThanOrEqual(window)
  expect(written.endsWith(snapshot)).toBe(true)
  expect(written[written.length - snapshot.length - 1]).toBe("\n")
  // Between the resets the view got only whole chunks that fit its window.
  const between = viewer.chunks.slice(
    viewer.chunks.indexOf(resets[0]!) + 1,
    viewer.chunks.indexOf(resets[1]!),
  )
  expect(between.reduce((total, chunk) => total + chunk.length, 0)).toBeLessThanOrEqual(window)
})

test("input-ack bounds a view's input to its window", async () => {
  const { terminal, shared } = leaderTerminal()
  terminal.open(0)
  const view = await portView({ terminals: [{ terminal: shared, writable: true }] })
  const remote = only(view)
  const paste = enc.encode("x".repeat(MIRROR_INPUT_BYTES + 4096))

  expect(remote.write(paste)).toBe(MIRROR_INPUT_BYTES)
  expect(remote.write(enc.encode("y"))).toBe(0)
  let roomed = false
  const writable = remote.writable().then(() => (roomed = true))
  await settle()
  expect(roomed).toBe(false)
  expect(terminal.input).toEqual([])

  terminal.open()
  await writable
  expect(terminal.typed).toBe("x".repeat(MIRROR_INPUT_BYTES))
  expect(remote.write(paste.subarray(MIRROR_INPUT_BYTES))).toBe(4096)
  await until(() => terminal.typed.length === paste.length, "the rest of the paste arrives")
})

test("attaching never resizes, and the view that typed last decides the size", async () => {
  const { terminal, shared } = leaderTerminal()
  const views = new PortViews()
  shared.local.resize(100, 30)
  expect(terminal.resizes).toEqual([[100, 30]])

  const first = only(await portView({ terminals: [{ terminal: shared, writable: true }] }, views))
  first.resize(80, 24)
  const second = only(await portView({ terminals: [{ terminal: shared, writable: true }] }, views))
  second.resize(120, 40)
  await settle()
  expect(terminal.resizes).toEqual([[100, 30]])

  first.write(enc.encode("a"))
  await until(() => terminal.resizes.length === 2, "the first view's size applies")
  expect(terminal.resizes.at(-1)).toEqual([80, 24])

  shared.local.write(enc.encode("b"))
  expect(terminal.resizes.at(-1)).toEqual([100, 30])

  second.write(enc.encode("c"))
  await until(() => terminal.resizes.length === 4, "the second view's size applies")
  expect(terminal.resizes.at(-1)).toEqual([120, 40])
  second.resize(132, 43)
  await until(() => terminal.resizes.length === 5, "the active view's new size applies")
  expect(terminal.resizes.at(-1)).toEqual([132, 43])

  // The active view leaves: the leader, who typed before it, decides again.
  second.close()
  await until(() => terminal.resizes.length === 6, "the leader's size applies again")
  expect(terminal.resizes.at(-1)).toEqual([100, 30])
})

test("a read-only view cannot type, and a view that types anyway is revoked", async () => {
  const { terminal, shared } = leaderTerminal()
  const views = new PortViews()
  const channel = new MessageChannel()
  const heard: LeaderMessage[] = []
  channel.port2.onmessage = (event: MessageEvent) => heard.push(decodeLeaderMessage(event.data)!)
  cleanup.push(() => channel.port2.close())
  views.servePort(
    channel.port1,
    { terminals: [{ terminal: shared, writable: false }] },
    Promise.resolve({}),
  )
  channel.port2.postMessage({ kind: ViewMessageKind.Ready, rev: VIEW_REVISION, viewerId: "port" })
  await until(() => heard.length >= 2, "the view is served")
  channel.port2.postMessage({
    kind: ViewMessageKind.Input,
    term: shared.id,
    gen: 1,
    bytes: enc.encode("rm -rf\n"),
  })
  await until(() => heard.at(-1)?.kind === ViewMessageKind.Revoked, "the view is revoked")
  expect(heard.at(-1)).toMatchObject({ reason: ViewRevokeReason.Protocol })
  expect(terminal.input).toEqual([])

  const view = await portView({ terminals: [{ terminal: shared, writable: false }] }, views)
  const remote = only(view)
  expect(remote.readOnly).toBe(true)
  expect(remote.write(enc.encode("x"))).toBe(0)
  expect(await remote.writable().catch((error: unknown) => error)).toBeInstanceOf(Error)
})

test("a runtime's view port carries its terminals and ends with the runtime", async () => {
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  })
  cleanup.push(() => fs.dispose())
  await fs.writeFile("/note.txt", "hello")
  const root = await fs.root("/")
  // The runtime's disposal below closes the root.
  cleanup.push(() => root.close().catch(() => {}))
  const { terminal, shared } = leaderTerminal()
  terminal.emit("$ ")
  const view = await connectRuntimeView(
    fs.createViewPort({
      filesystem: { root, writable: false },
      terminals: [{ terminal: shared, writable: true }],
      surfaces: [{ id: "canvas" }],
    }),
  )
  expect(view.surfaces).toEqual([{ id: "canvas" }])
  expect(dec.decode((await view.filesystem!.readFile("note.txt")).bytes)).toBe("hello")
  const remote = only(view)
  const output = collect(remote.output)
  await until(() => output.text.endsWith("$ "), "the view sees the prompt")
  remote.write(enc.encode("ls\n"))
  await until(() => terminal.typed === "ls\n", "the leader's terminal gets the input")

  const lists: number[] = []
  view.onTerminalsChange = (terminals) => lists.push(terminals.length)
  await fs.dispose()
  await until(() => output.done, "the view's terminal ends with the runtime")
  expect(lists).toEqual([0])
  expect(view.terminals).toEqual([])
})

test("a refused grant rejects the connection with EACCES", async () => {
  const views = new PortViews()
  const channel = new MessageChannel()
  views.servePort(
    channel.port1,
    { terminals: [{ terminal: {} as never, writable: true }] },
    Promise.resolve({}),
  )
  const refused = await connectPortView(channel.port2, () => {
    throw new Error("No filesystem was granted")
  }).catch((error: unknown) => error)
  expect(refused).toMatchObject({ errno: Errno.EACCES })
})

/** A port view driven by hand: it says `ready`, and `heard` collects what the leader sends. */
async function rawPortView(grants: ViewGrants) {
  const channel = new MessageChannel()
  const heard: LeaderMessage[] = []
  const ended = { released: false }
  channel.port2.onmessage = (event: MessageEvent) => heard.push(decodeLeaderMessage(event.data)!)
  cleanup.push(() => channel.port2.close())
  const release = () => {
    ended.released = true
  }
  new PortViews().servePort(channel.port1, grants, Promise.resolve({ release }))
  channel.port2.postMessage({ kind: ViewMessageKind.Ready, rev: VIEW_REVISION, viewerId: "port" })
  const served = 1 + (grants.terminals?.length ?? 0)
  await until(() => heard.length >= served, "the view is served")
  const revoked = async () => {
    await until(() => heard.at(-1)?.kind === ViewMessageKind.Revoked, "the view is revoked")
    return heard.at(-1)
  }
  return { viewer: channel.port2, heard, revoked, ended }
}

test("a caught-up view gets a reset for one chunk larger than its window, then live output", async () => {
  const window = 1024
  const { terminal, shared } = leaderTerminal(window)
  const view = await portView({ terminals: [{ terminal: shared, writable: false }] })
  const viewer = collect(only(view).output)
  await until(() => viewer.chunks.length === 1, "the view gets its attach reset")

  // A PTY read hands over up to 16 KiB at once, more than this window.
  const burst = Array.from({ length: 30 }, (_, index) => `${index}`.padEnd(99, "#") + "\n").join("")
  terminal.emit(burst)
  terminal.emit("after\n")
  await until(() => viewer.text.endsWith("after\n"), "live output follows the oversized chunk")
  const resets = viewer.chunks.filter(isReset)
  expect(resets).toHaveLength(2)
  const snapshot = dec.decode(resets[1]!.subarray(TERMINAL_RESET.length))
  expect(snapshot.length).toBeLessThanOrEqual(window)
  expect(burst.endsWith(snapshot)).toBe(true)
})

test("a view that returns more output credit than it was sent is revoked", async () => {
  const { terminal, shared } = leaderTerminal()
  terminal.emit("some output\n")
  const { viewer, revoked } = await rawPortView({
    terminals: [{ terminal: shared, writable: false }],
  })
  viewer.postMessage({ kind: ViewMessageKind.Credit, term: shared.id, gen: 1, bytes: 1_000_000 })
  expect(await revoked()).toMatchObject({ reason: ViewRevokeReason.Protocol })
})

test("a view that sends more input than its window is revoked, and nothing is typed", async () => {
  const { terminal, shared } = leaderTerminal()
  const { viewer, revoked } = await rawPortView({
    terminals: [{ terminal: shared, writable: true }],
  })
  viewer.postMessage({
    kind: ViewMessageKind.Input,
    term: shared.id,
    gen: 1,
    bytes: new Uint8Array(MIRROR_INPUT_BYTES + 1),
  })
  expect(await revoked()).toMatchObject({ reason: ViewRevokeReason.Protocol })
  await settle()
  expect(terminal.input).toEqual([])
})

test("chunks larger than the window with no line feed to start from reset a view once", async () => {
  const { terminal, shared } = leaderTerminal(1024)
  terminal.emit("prompt\n")
  const view = await portView({ terminals: [{ terminal: shared, writable: false }] })
  const viewer = collect(only(view).output)
  await until(() => viewer.chunks.length === 1, "the view gets its attach reset")
  viewer.pause()

  for (let chunk = 0; chunk < 50; chunk++) terminal.emit("#".repeat(2000))
  terminal.emit("\nafter\n")
  viewer.resume()
  await until(() => viewer.text.endsWith("after\n"), "live output follows")
  // The attach reset, then one empty reset: the scrollback holds no line feed to start from.
  expect(viewer.chunks.filter(isReset).map((chunk) => chunk.length)).toEqual([
    TERMINAL_RESET.length + "prompt\n".length,
    TERMINAL_RESET.length,
  ])
}, 20_000)

test("a view that names a copy of a terminal it was never sent is revoked", async () => {
  const { shared } = leaderTerminal()
  const { viewer, revoked } = await rawPortView({
    terminals: [{ terminal: shared, writable: false }],
  })
  viewer.postMessage({ kind: ViewMessageKind.Credit, term: shared.id, gen: 9, bytes: 0 })
  expect(await revoked()).toMatchObject({ reason: ViewRevokeReason.Protocol })
})

test("a view that names a terminal it was never sent, or a copy before the first, is revoked", async () => {
  const { shared } = leaderTerminal()
  for (const target of [
    { term: "never-sent", gen: 9 },
    { term: shared.id, gen: 0 },
  ]) {
    const { viewer, revoked } = await rawPortView({
      terminals: [{ terminal: shared, writable: false }],
    })
    viewer.postMessage({ kind: ViewMessageKind.Credit, ...target, bytes: 0 })
    expect(await revoked()).toMatchObject({ reason: ViewRevokeReason.Protocol })
  }
})

test("a message in flight for a terminal that ended is dropped, and the view lives", async () => {
  const kept = leaderTerminal()
  const ending = leaderTerminal()
  const { viewer, heard } = await rawPortView({
    terminals: [
      { terminal: kept.shared, writable: true },
      { terminal: ending.shared, writable: false },
    ],
  })
  ending.terminal.close()
  await until(
    () => heard.some((message) => message.kind === ViewMessageKind.TerminalRemoved),
    "the view hears the terminal ended",
  )
  viewer.postMessage({ kind: ViewMessageKind.Credit, term: ending.shared.id, gen: 2, bytes: 0 })
  viewer.postMessage({
    kind: ViewMessageKind.Input,
    term: kept.shared.id,
    gen: 1,
    bytes: enc.encode("x"),
  })
  await until(() => kept.terminal.typed === "x", "the view still types")
  expect(heard.map((message) => message.kind)).not.toContain(ViewMessageKind.Revoked)
})

test("a view that detaches with its terminal fields left undefined ends", async () => {
  const { shared } = leaderTerminal()
  const { viewer, ended } = await rawPortView({
    terminals: [{ terminal: shared, writable: false }],
  })
  viewer.postMessage({ kind: ViewMessageKind.Detach, term: undefined, gen: undefined })
  await until(() => ended.released, "the view ends")
})

test("a port view that says ready in another revision is refused, and its grants are released", async () => {
  const channel = new MessageChannel()
  const heard: LeaderMessage[] = []
  channel.port2.onmessage = (event: MessageEvent) => heard.push(decodeLeaderMessage(event.data)!)
  cleanup.push(() => channel.port2.close())
  let released = 0
  new PortViews().servePort(
    channel.port1,
    {},
    Promise.resolve({
      release: () => {
        released++
      },
    }),
  )
  channel.port2.postMessage({
    kind: ViewMessageKind.Ready,
    rev: VIEW_REVISION + 1,
    viewerId: "port",
  })
  await until(() => heard.length === 1 && released === 1, "the view is refused")
  expect(heard).toEqual([
    {
      kind: ViewMessageKind.Revoked,
      reason: ViewRevokeReason.Protocol,
      message: expect.stringContaining(`revision ${VIEW_REVISION + 1}`),
    },
  ])
})
