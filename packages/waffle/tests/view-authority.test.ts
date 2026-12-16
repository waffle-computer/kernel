import { afterEach, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { Errno } from "../vfs/errno.js"
import { RuntimeViewClient } from "../vfs/ownership/runtime-view.js"
import { connectPortView } from "../vfs/ownership/view-client.js"
import { ViewMessageKind } from "../vfs/ownership/view-protocol.js"
import { ViewRevokeReason } from "../vfs/ownership/view-revoke.js"
import { ViewRegistry } from "../vfs/ownership/view-registry.js"
import type { RootedFilesystem, RuntimeViewGrants } from "../vfs/public/types.js"
import { connectRuntimeView } from "../vfs/public/view.js"
import {
  collect,
  leaderTerminal,
  only,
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

test("a terminal granted read-only after it was writable stops taking the view's input", async () => {
  const { terminal, shared } = leaderTerminal(cleanup)
  const registry = new ViewRegistry()
  let writable = true
  const { view, client, viewer } = registryView(cleanup, registry, () => ({
    terminals: [{ terminal: shared, writable }],
  }))
  await client.init
  only(view).write(enc.encode("before\n"))
  await until(() => terminal.typed === "before\n", "the writable view types")

  writable = false
  registry.update(() => ({ terminals: [{ terminal: shared, writable }] }))
  await until(() => view.terminals[0]?.readOnly === true, "the view sees the terminal read-only")
  expect(only(view).write(enc.encode("after\n"))).toBe(0)
  // A viewer that types anyway breaks the protocol and loses the view.
  const revoked = new Promise<unknown>((resolve) => {
    viewer.addEventListener("message", (event) => resolve(event.data))
  })
  // The read-only copy is the view's second copy of this terminal.
  viewer.postMessage({
    kind: ViewMessageKind.Input,
    term: shared.id,
    gen: 2,
    bytes: enc.encode("x\n"),
  })
  await until(() => client.ended, "the view is revoked")
  expect(await revoked).toMatchObject({ reason: ViewRevokeReason.Protocol })
  expect(terminal.typed).toBe("before\n")
}, 20_000)

test("a terminal granted writable after it was read-only takes the view's input", async () => {
  const { terminal, shared } = leaderTerminal(cleanup)
  const registry = new ViewRegistry()
  const { view, client } = registryView(cleanup, registry, () => ({
    terminals: [{ terminal: shared, writable: false }],
  }))
  await client.init
  expect(only(view).readOnly).toBe(true)

  registry.update(() => ({ terminals: [{ terminal: shared, writable: true }] }))
  await until(() => view.terminals[0]?.readOnly === false, "the view sees the terminal writable")
  only(view).write(enc.encode("now\n"))
  await until(() => terminal.typed === "now\n", "the upgraded view types")
}, 20_000)

test("input in flight when a terminal turns read-only is dropped, and the view lives", async () => {
  const { terminal, shared } = leaderTerminal(cleanup)
  const registry = new ViewRegistry()
  let writable = true
  const { view, client, hold, deliver } = registryView(cleanup, registry, () => ({
    terminals: [{ terminal: shared, writable }],
  }))
  await client.init
  hold()
  expect(only(view).write(enc.encode("typed before the downgrade\n"))).toBe(27)

  writable = false
  registry.update(() => ({ terminals: [{ terminal: shared, writable }] }))
  await until(() => view.terminals[0]?.readOnly === true, "the view sees the terminal read-only")
  deliver()
  await settle()
  terminal.emit("still served\n")
  const output = collect(only(view).output)
  await until(() => output.text.endsWith("still served\n"), "the view keeps its terminal")
  expect(client.ended).toBe(false)
  expect(terminal.typed).toBe("")
}, 20_000)

test("credit in flight when a terminal turns writable is dropped, and the view lives", async () => {
  const { terminal, shared } = leaderTerminal(cleanup, 1024)
  // The scrollback drops bytes and keeps no line feed: every reset of it is empty.
  terminal.emit("#".repeat(1500))
  const registry = new ViewRegistry()
  let writable = false
  const { view, client, hold, deliver } = registryView(cleanup, registry, () => ({
    terminals: [{ terminal: shared, writable }],
  }))
  await client.init
  const before = collect(only(view).output)
  hold()
  terminal.emit("x".repeat(501))
  await until(() => before.text.endsWith("x".repeat(501)), "the view reads the output")

  writable = true
  registry.update(() => ({ terminals: [{ terminal: shared, writable }] }))
  await until(() => view.terminals[0]?.readOnly === false, "the view sees the terminal writable")
  // The 501 bytes of credit for the old terminal arrive after the new one was sent nothing.
  deliver()
  await settle()
  const after = collect(only(view).output)
  terminal.emit("\nstill served\n")
  await until(() => after.text.endsWith("still served\n"), "the view keeps its terminal")
  expect(client.ended).toBe(false)
  only(view).write(enc.encode("ok\n"))
  await until(() => terminal.typed === "ok\n", "the upgraded view types")
}, 20_000)

test("a grant that names one terminal twice is refused", async () => {
  const { terminal, shared } = leaderTerminal(cleanup)
  const registry = new ViewRegistry()
  const { client } = registryView(cleanup, registry, () => ({
    terminals: [
      { terminal: shared, writable: false },
      { terminal: shared, writable: true },
    ],
  }))
  expect(await client.init.catch((error: unknown) => error)).toMatchObject({
    errno: Errno.EACCES,
  })
  expect(registry.size).toBe(0)
  // An update that names one twice revokes a view that was served.
  const { client: served } = registryView(cleanup, registry, () => ({}), "served")
  await served.init
  registry.update(() => ({
    terminals: [
      { terminal: shared, writable: false },
      { terminal: shared, writable: false },
    ],
  }))
  await until(() => served.ended, "the doubly granted view is revoked")
  terminal.emit("nobody\n")
  await settle()
  expect(registry.size).toBe(0)
}, 20_000)

test("a registry hears a view it refused at attach", async () => {
  const forgotten: string[] = []
  const registry = new ViewRegistry((id) => forgotten.push(id))
  const { client } = registryView(cleanup, registry, () => {
    throw new Error("no grants for you")
  })
  await client.init.catch(() => {})
  expect(forgotten).toEqual(["viewer"])
  registry.revokeAll(ViewRevokeReason.Shutdown, "done")
  registryView(cleanup, registry, () => ({}), "late")
  expect(forgotten).toEqual(["viewer", "late"])
}, 20_000)

/** Input a port view's first copy of read-only terminal `term` must not take. */
const typeIntoReadOnly = (term: string) => ({
  kind: ViewMessageKind.Input,
  term,
  gen: 1,
  bytes: enc.encode("x"),
})

/** A runtime with a note, a root of it, and a terminal to grant beside it. */
async function runtimeWithNote() {
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  })
  cleanup.push(() => fs.dispose())
  await fs.writeFile("/note.txt", "secret")
  const root = await fs.root("/")
  cleanup.push(() => root.close().catch(() => {}))
  const { shared } = leaderTerminal(cleanup)
  const grants: RuntimeViewGrants = {
    filesystem: { root, writable: true },
    terminals: [{ terminal: shared, writable: false }],
  }
  return { fs, shared, grants }
}

/**
 * Connect `port` as a viewer that keeps its filesystem port open whatever happens, so only the
 * runtime can take the filesystem away.
 */
async function stubbornView(port: MessagePort) {
  let kept: RuntimeViewClient | undefined
  const view = await connectPortView(port, (fsPort) => {
    kept = new RuntimeViewClient(fsPort)
    return { root: {} as RootedFilesystem, close: () => {} }
  })
  cleanup.push(() => kept?.close())
  return { view, filesystem: kept! }
}

const readNote = async (filesystem: RuntimeViewClient) =>
  dec.decode((await filesystem.readFile("note.txt")).bytes)

/** Wait until the runtime refuses `filesystem`, which it does a message after the view ends. */
async function untilRefused(filesystem: RuntimeViewClient): Promise<unknown> {
  const deadline = performance.now() + 10_000
  for (;;) {
    const error = await filesystem.readFile("note.txt").then(
      () => undefined,
      (refused: unknown) => refused,
    )
    if (error !== undefined) return error
    if (performance.now() > deadline) throw new Error("The view's filesystem still answers")
    await Bun.sleep(2)
  }
}

test("a port view revoked for a protocol error loses its filesystem in the runtime", async () => {
  const { fs, shared, grants } = await runtimeWithNote()
  const port = fs.createViewPort(grants)
  const { view, filesystem } = await stubbornView(port)
  expect(await readNote(filesystem)).toBe("secret")

  port.postMessage(typeIntoReadOnly(shared.id))
  await until(() => view.terminals.length === 0, "the view is revoked")
  expect(await untilRefused(filesystem)).toBeInstanceOf(Error)
  expect(await filesystem.mkdir("after-revoke").catch((error: unknown) => error)).toBeInstanceOf(
    Error,
  )
  expect(await fs.stat("/after-revoke")).toBeUndefined()
}, 20_000)

test("a port view that disconnects loses its filesystem in the runtime", async () => {
  const { fs, grants } = await runtimeWithNote()
  const { view, filesystem } = await stubbornView(fs.createViewPort(grants))
  expect(await readNote(filesystem)).toBe("secret")

  view.disconnect()
  expect(await untilRefused(filesystem)).toBeInstanceOf(Error)
}, 20_000)

test("a revoked view's own filesystem closes", async () => {
  const { fs, shared, grants } = await runtimeWithNote()
  const port = fs.createViewPort(grants)
  const view = await connectRuntimeView(port)
  expect(dec.decode((await view.filesystem!.readFile("note.txt")).bytes)).toBe("secret")
  port.postMessage(typeIntoReadOnly(shared.id))
  await until(() => view.terminals.length === 0, "the view is revoked")
  expect(
    await view.filesystem!.readFile("note.txt").catch((error: unknown) => error),
  ).toBeInstanceOf(Error)
}, 20_000)
