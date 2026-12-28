import { afterEach, expect, test } from "bun:test"
import { shareTerminal } from "../../../../../../kernel/page/api/tabs.ts"
import {
  LeaderSays,
  ViewerSays,
} from "../../../../../../kernel/page/api/tabs/terminals/messages.ts"
import type {
  TerminalCheckpoint,
  TerminalCheckpointProvider,
  TerminalFrame,
  TerminalPosition,
} from "../../../../../../kernel/page/types/tabs.ts"
import { Errno } from "../../../../../../vfs/errno.ts"
import { PlayedSite, until } from "../played-site.ts"
import { bytesOf, grant, has, only, PlayedTerminal } from "./played-terminal.ts"
import { FORMAT } from "./screen.ts"

const MIB = 1024 * 1024
const GRID = { cols: 80, rows: 24, generation: 1 }
const state = (at = 0): TerminalCheckpoint => ({ ...GRID, at, state: bytesOf("saved") })
const sites: PlayedSite[] = []
afterEach(async () => {
  for (const site of sites.splice(0)) await site.end()
})

type Capture = TerminalCheckpointProvider["capture"]
async function setup(capture: Capture, terminalFormat = FORMAT, format = FORMAT) {
  const site = new PlayedSite()
  sites.push(site)
  const a = site.open("a")
  await a.leads()
  const terminal = new PlayedTerminal()
  const shared = shareTerminal(terminal, { checkpoint: { format, capture } })
  const { local } = shared
  const sizes: TerminalPosition[] = []
  local.onSize = (size) => void sizes.push(size)
  local.resize(GRID.cols, GRID.rows)
  const output = local.output.getReader()
  async function print(text: string) {
    terminal.print(text)
    const { value } = await output.read()
    expect(value?.length).toBe(bytesOf(text).length)
  }
  grant(a, true, shared)
  async function join(name: string) {
    const tab = site.open(name, { terminalFormat })
    await tab.follows(a)
    await has(tab, 1)
    return tab
  }
  const b = await join("b")
  const remote = only(b)
  const reader = remote.output.getReader()
  return { a, b, join, reader, remote, terminal, local, sizes, print, output, site }
}

async function next(reader: ReadableStreamDefaultReader<TerminalFrame>): Promise<TerminalFrame> {
  const { value } = await reader.read()
  if (!value) throw new Error("missing frame")
  expect(value.at).toBeGreaterThanOrEqual(0)
  expect(value.generation).toBeGreaterThanOrEqual(0)
  expect(value.cols).toBeGreaterThan(0)
  expect(value.rows).toBeGreaterThan(0)
  return value
}

function deferred() {
  const started = Promise.withResolvers<AbortSignal>()
  const answer = Promise.withResolvers<TerminalCheckpoint | undefined>()
  const capture: Capture = ({ signal }) => {
    started.resolve(signal)
    return answer.promise
  }
  return { capture, started: started.promise, finish: answer.resolve }
}

test.each([
  ["declines", (): undefined => undefined],
  [
    "throws",
    () => {
      throw new Error("pending write")
    },
  ],
  [
    "rejects",
    async () => {
      throw new Error("lost emulator")
    },
  ],
  ["exceeds the state limit", () => ({ ...state(), state: new Uint8Array(16 * MIB + 1) })],
  ["returns empty state", () => ({ ...state(), state: new Uint8Array() })],
  ["reports the wrong grid", () => ({ ...state(), rows: 1 })],
  ["reports a future generation", () => ({ ...state(), generation: 9 })],
  ["reports an unprinted byte", () => state(10)],
  ["reports a partial byte", () => state(0.5)],
] as const)("the view gets a cut when the provider %s", async (_, capture) => {
  let calls = 0
  const { print, reader } = await setup(() => {
    calls++
    return capture()
  })
  await print("kept")
  expect(await next(reader)).toEqual({
    ...GRID,
    at: 0,
    isCut: true,
    isCurrent: true,
    bytes: bytesOf("kept"),
  })
  expect(calls).toBe(1)
})

test("the empty format matches and admits a state exactly at the limit", async () => {
  const { reader } = await setup(
    ({ maxBytes }) => ({ ...state(), state: new Uint8Array(maxBytes) }),
    "",
    "",
  )
  const frame = await next(reader)
  expect(frame.format).toBe("")
  expect(frame.state?.byteLength).toBe(16 * MIB)
})

test("a different format skips capture", async () => {
  let calls = 0
  const { reader } = await setup(() => {
    calls++
    return state()
  }, "other")
  expect((await next(reader)).isCut).toBe(true)
  expect(calls).toBe(0)
})

test("a late capture loses to the view's cut and cannot answer its next read", async () => {
  const wait = deferred()
  const { reader, print } = await setup(wait.capture)
  const first = next(reader)
  const signal = await wait.started
  await print("initial")
  expect(await first).toMatchObject({ isCut: true, isCurrent: true, bytes: bytesOf("initial") })
  expect(signal.aborted).toBe(true)
  const second = next(reader)
  wait.finish(state())
  await print("fresh")
  expect(await second).toEqual({
    ...GRID,
    at: 7,
    isCut: false,
    isCurrent: true,
    bytes: bytesOf("fresh"),
  })
})

test("one capture serves two readers and sends only the declared state bytes", async () => {
  const wait = deferred()
  const limits: number[] = []
  const { join, b, reader } = await setup((options) => {
    limits.push(options.maxBytes)
    return wait.capture(options)
  })
  const c = await join("c")
  const other = only(c).output.getReader()
  const both = Promise.all([next(reader), next(other)])
  await until(
    () => [b, c].every((tab) => tab.heard.includes(LeaderSays.Capturing)),
    "both views are waiting",
  )
  wait.finish({ ...state(), state: bytesOf("!saved!").subarray(1, 6) })
  for (const frame of await both) {
    expect(frame.state).toEqual(bytesOf("saved"))
    expect(frame.state?.buffer.byteLength).toBe(5)
  }
  expect(limits).toEqual([16 * MIB])
})

test("output and resizes during capture are applied once at their byte, even at EOF", async () => {
  const wait = deferred()
  const { reader, print, local, remote, terminal, sizes, output } = await setup(wait.capture)
  await print("ab")
  const first = next(reader)
  await wait.started
  await print("c")
  remote.resize(90, 30)
  remote.write(bytesOf("x"))
  await until(() => terminal.typed === "x", "remote size applies")
  local.write(bytesOf("y"))
  await print("def")
  terminal.close()
  expect((await output.read()).done).toBe(true)
  wait.finish(state(1))
  expect(await first).toEqual({
    ...state(1),
    format: FORMAT,
    isCut: false,
    isCurrent: false,
    bytes: bytesOf("bc"),
  })
  const middle = { at: 3, cols: 90, rows: 30, generation: 2 }
  const last = { ...GRID, at: 3, generation: 3 }
  expect(sizes).toEqual([{ ...GRID, at: 0 }, middle, last])
  expect(await next(reader)).toEqual({
    ...middle,
    isCut: false,
    isCurrent: false,
    bytes: bytesOf(""),
  })
  expect(await next(reader)).toEqual({
    ...last,
    isCut: false,
    isCurrent: true,
    bytes: bytesOf("def"),
  })
  expect((await reader.read()).done).toBe(true)
})

test("EOF recovers a gap even without another pull", async () => {
  let at = 0
  const { reader, print, terminal, output, b } = await setup(() => state(at))
  await next(reader)
  at = MIB + 1
  await print("x".repeat(at))
  terminal.close()
  await output.read()
  await has(b, 0)
  expect(await next(reader)).toMatchObject({ ...state(at), isCurrent: true })
  expect((await reader.read()).done).toBe(true)
})

test("a second gap during capture retries at the new position", async () => {
  const wait = deferred()
  let calls = 0
  const { reader, print } = await setup((options) =>
    ++calls === 1 ? wait.capture(options) : state(MIB),
  )
  const first = next(reader)
  await wait.started
  await print("x".repeat(MIB) + "tail")
  wait.finish(state())
  expect(await first).toEqual({
    ...state(MIB),
    format: FORMAT,
    isCut: false,
    isCurrent: true,
    bytes: bytesOf("tail"),
  })
  expect(calls).toBe(2)
})

test.each(["cancel", "revoke", "leave"] as const)(
  "%s aborts an outstanding capture",
  async (action) => {
    const wait = deferred()
    const { reader, a, b, site } = await setup(wait.capture)
    const first = reader.read().catch((error: unknown) => error)
    const signal = await wait.started
    if (action === "cancel") await reader.cancel()
    if (action === "revoke") grant(a, false)
    if (action === "leave") await a.presence.leave()
    await until(() => signal.aborted, "capture aborted")
    wait.finish(state())
    if (action === "cancel") expect(await first).toMatchObject({ done: true })
    else
      expect(await first).toMatchObject({ errno: action === "leave" ? Errno.EPIPE : Errno.EACCES })
    expect(b.presence.view?.terminals ?? []).toEqual([])
    const sent = site.channels.traffic.map(({ message }) => (message as { kind: string }).kind)
    expect(sent).not.toContain(LeaderSays.Frames)
  },
)

test("a hidden view resumes at its generation and restores state after a gap", async () => {
  let at = 0
  let calls = 0
  const { reader, print, b, local } = await setup(() => {
    calls++
    return state(at)
  })
  await next(reader)
  b.hide()
  await print("x".repeat(MIB + 1))
  at = MIB + 1
  local.resize(100, 40)
  await print("after")
  b.show()
  expect(await next(reader)).toMatchObject({ ...state(at), isCurrent: false })
  expect(await next(reader)).toEqual({
    at,
    cols: 100,
    rows: 40,
    generation: 2,
    isCut: false,
    isCurrent: true,
    bytes: bytesOf("after"),
  })
  expect(calls).toBe(2)
})

test.each([
  ["UTF-8", "é"],
  ["escape", "\x1b[31m"],
] as const)("a checkpoint inside a %s sequence preserves every later byte", async (_, sequence) => {
  const { reader, print } = await setup(() => ({
    ...state(1),
    state: bytesOf(sequence).slice(0, 1),
  }))
  const all = bytesOf(sequence + "ok")
  await print(sequence + "ok")
  const frame = await next(reader)
  expect(frame.state).toEqual(all.slice(0, 1))
  expect(frame.bytes).toEqual(all.slice(1))
  await print("!")
  expect(await next(reader)).toEqual({
    ...GRID,
    at: all.length,
    bytes: bytesOf("!"),
    isCut: false,
    isCurrent: true,
  })
})

test.each([
  ["UTF-8", "é", "last"],
  ["escape", "\x1b[31m", "\x1b[0mend"],
] as const)("a cut inside a %s sequence skips the fragment", async (_, sequence, wanted) => {
  const { print, reader } = await setup(() => undefined)
  const end = wanted === "last" ? "\nlast" : wanted
  const suffix = sequence + ".".repeat(MIB + 1 - bytesOf(sequence + end).length) + end
  await print(suffix)
  expect(await next(reader)).toEqual({
    ...GRID,
    at: MIB + 1 - wanted.length,
    bytes: bytesOf(wanted),
    isCut: true,
    isCurrent: true,
  })
})

test("a size without output wakes an attached reader just once", async () => {
  const { a, reader, local, print } = await setup(() => state())
  await next(reader)
  const resize = next(reader)
  await until(
    () => a.heard.filter((kind) => kind === ViewerSays.Want).length === 2,
    "reader waits for size",
  )
  local.resize(92, 30)
  expect(await resize).toEqual({
    at: 0,
    cols: 92,
    rows: 30,
    generation: 2,
    isCut: false,
    isCurrent: true,
    bytes: bytesOf(""),
  })
  await print("x")
  expect((await next(reader)).bytes).toEqual(bytesOf("x"))
})

test("a final state crossing the deadline cannot displace the cut", async () => {
  const wait = deferred()
  const { reader, site, a, b, terminal, output, print, local } = await setup(wait.capture)
  await print("end")
  const first = next(reader)
  await until(() => b.heard.includes(LeaderSays.Capturing), "view starts its timer")
  site.channels.hold(a)
  local.resize(98, 30)
  terminal.close()
  await output.read()
  const wants = () =>
    site.channels.traffic.filter(
      ({ message }) => (message as { kind: string }).kind === ViewerSays.Want,
    )
  await until(() => wants().length === 2, "view requests a cut")
  wait.finish(state())
  await until(() => b.heard.includes(LeaderSays.Frames), "state crossed the cut request")
  site.channels.release(a)
  expect(await first).toMatchObject({ isCut: true, isCurrent: false, bytes: bytesOf("end") })
  expect(await next(reader)).toMatchObject({ cols: 98, isCurrent: true, bytes: bytesOf("") })
  expect((await reader.read()).done).toBe(true)
  await until(() => a.heard.includes(ViewerSays.Leave), "the winning answer is acknowledged")
  expect(a.heard.filter((kind) => kind === ViewerSays.Leave)).toHaveLength(1)
})

test("a grant revoked by the abort listener sends no cut", async () => {
  const wait = deferred()
  const { reader, site, a } = await setup(wait.capture)
  const first = reader.read()
  const signal = await wait.started
  signal.addEventListener("abort", () => grant(a, false))
  await expect(first).rejects.toMatchObject({ errno: Errno.EACCES })
  wait.finish(state())
  const sent = site.channels.traffic.map(({ message }) => (message as { kind: string }).kind)
  expect(sent).not.toContain(LeaderSays.Frames)
})

test.each(["", "x", "xyz"])(
  "a cut after resizing away all output from %p keeps the final position",
  async (initial) => {
    const { reader, local, print } = await setup(() => undefined)
    if (initial) await print(initial)
    else await next(reader)
    for (let step = 0; step < 4096; step++) local.resize(90 + (step % 2), 30)
    const position = { at: bytesOf(initial).length, cols: 91, rows: 30, generation: 4097 }
    expect(await next(reader)).toEqual({
      ...position,
      isCut: true,
      isCurrent: true,
      bytes: bytesOf(""),
    })
    await print("!")
    expect(await next(reader)).toEqual({
      ...position,
      isCut: false,
      isCurrent: true,
      bytes: bytesOf("!"),
    })
  },
)

test.each([
  ["cut", false, false],
  ["state", true, false],
  ["cut with modes", false, true],
  ["state with modes", true, true],
] as const)("the last frame marks the start boundary for %s", async (_, provide, tail) => {
  const { reader, local, print } = await setup(() => (provide ? state(6) : undefined))
  const modes = "\x1b[?1h\x1b[?2004h"
  await print("prompt")
  if (tail) {
    local.resize(91, 30)
    await print(modes)
  }
  const first = await next(reader)
  expect(first.isCurrent).toBe(!tail)
  expect(first.isCut).toBe(!provide)
  expect(first.bytes).toEqual(bytesOf(provide ? "" : "prompt"))
  if (provide) expect(first.state).toEqual(state().state)
  if (!tail) return
  expect(await next(reader)).toEqual({
    at: 6,
    cols: 91,
    rows: 30,
    generation: 2,
    bytes: bytesOf(modes),
    isCut: false,
    isCurrent: true,
  })
})

test("an idle EOF closes without adding a frame to the last answer", async () => {
  const { reader, output, terminal, b } = await setup(() => state())
  const first = await next(reader)
  terminal.close()
  await output.read()
  await has(b, 0)
  expect((await reader.read()).done).toBe(true)
  expect(first.isCurrent).toBe(true)
})

test("a new cut follows the queued end of the previous answer", async () => {
  const { reader, output, terminal, print, local, b } = await setup(() => undefined)
  await next(reader)
  await print("one")
  local.resize(90, 30)
  await print("two")
  const first = await next(reader)
  // While "two" waits in the stream, the ring wraps and EOF asks for the rest.
  await print("x".repeat(MIB) + "\nthree")
  local.resize(100, 40)
  await print("four")
  terminal.close()
  await output.read()
  await has(b, 0)
  const frames = [first, await next(reader), await next(reader), await next(reader)]
  expect(frames.map(({ bytes, isCut, isCurrent }) => [bytes, isCut, isCurrent])).toEqual([
    [bytesOf("one"), false, false],
    [bytesOf("two"), false, true],
    [bytesOf("three"), true, false],
    [bytesOf("four"), false, true],
  ])
  expect((await reader.read()).done).toBe(true)
})
