/** Refreshing the grants of a live view while its terminals change. */
import { afterEach, expect, test } from "bun:test"
import { shareTerminal } from "../../../../../../kernel/page/api/tabs.ts"
import {
  type FromLeader,
  LeaderSays,
  ViewerSays,
} from "../../../../../../kernel/page/api/tabs/terminals/messages.ts"
import { Serving } from "../../../../../../kernel/page/api/tabs/terminals/serving.ts"
import { Watching } from "../../../../../../kernel/page/api/tabs/terminals/watching.ts"
import type { RemoteTerminal, SharedTerminal } from "../../../../../../kernel/page/types/tabs.ts"
import { Errno } from "../../../../../../vfs/errno.ts"
import { PlayedSite, until } from "../played-site.ts"
import { bytesOf, grant, has, only, PlayedTerminal, twoTabs } from "./played-terminal.ts"
import { FORMAT } from "./screen.ts"

let site: PlayedSite
afterEach(async () => site.end())

function lists(): boolean[][] {
  const messages = site.channels.traffic.map(({ message }) => message as FromLeader)
  return messages
    .filter((message) => message.kind === LeaderSays.Terminals)
    .map(({ terminals }) => terminals.map(({ isWritable }) => isWritable))
}

test("an unchanged grant keeps the final bytes until the attached view leaves", async () => {
  site = new PlayedSite()
  const { a, b, shared, terminal } = await twoTabs(site)
  const reader = only(b).output.getReader()
  await reader.read()
  const local = shared.local.output.getReader()
  terminal.print("last")
  await local.read()
  terminal.close()
  expect((await local.read()).done).toBe(true)
  grant(a, true, shared)
  expect((await reader.read()).value?.bytes).toEqual(bytesOf("last"))
  expect((await reader.read()).done).toBe(true)
  await until(() => a.heard.includes(ViewerSays.Leave), "final acknowledgement")
  grant(a, true, shared)
  expect(lists()).toEqual([[true], [true], []])
})

async function capturing() {
  site = new PlayedSite()
  const a = site.open("a")
  await a.leads()
  const started = Promise.withResolvers<AbortSignal>()
  const ready = Promise.withResolvers<undefined>()
  const shared = shareTerminal(new PlayedTerminal(), {
    checkpoint: {
      format: FORMAT,
      capture({ signal }) {
        started.resolve(signal)
        return ready.promise
      },
    },
  })
  grant(a, true, shared)
  const b = site.open("b", { terminalFormat: FORMAT })
  await b.follows(a)
  await has(b, 1)
  const first = only(b)
    .output.getReader()
    .read()
    .catch((error: unknown) => error)
  const signal = await started.promise
  return { a, b, shared, first, signal, finish: () => ready.resolve(undefined) }
}

test("a grant refresh during final capture preserves only the existing copy", async () => {
  const { a, b, shared, first, finish } = await capturing()
  shared.local.close()
  grant(a, true, shared)
  const c = site.open("c")
  await c.follows(a)
  await until(() => c.heard.includes(LeaderSays.Terminals), "new view gets its list")
  expect(lists()).toEqual([[true], [true], []])
  finish()
  expect(await first).toMatchObject({ value: { isCut: true } })
  await has(b, 0)
})

test.each([true, false])(
  "an abort callback applies the next grant last, regrant %p",
  async (again) => {
    const { a, shared, signal, first, finish } = await capturing()
    const remove = () => grant(a, false)
    signal.addEventListener("abort", again ? () => grant(a, true, shared) : remove)
    if (again) remove()
    else grant(a, false, shared)
    finish()
    expect(await first).toMatchObject({ errno: Errno.EACCES })
    expect(lists()).toEqual(again ? [[true], [], [true]] : [[true], [false], []])
  },
)

test("changes made by a size listener apply in order across both views", async () => {
  site = new PlayedSite()
  const { a, b, shared, terminal } = await twoTabs(site)
  const c = site.open("c")
  await c.follows(a)
  await has(c, 1)
  shared.local.resize(80, 24)
  only(b).resize(90, 30)
  only(b).write(bytesOf("x"))
  await until(() => terminal.sizes.length === 2, "the view controls the size")
  shared.local.onSize = () => grant(a, true, shared)
  grant(a, false)
  expect(lists()).toEqual([[true], [true], [], [], [true], [true]])
})

test("ending a lease retires its views before abort callbacks run", async () => {
  const { a, signal, first, finish, shared } = await capturing()
  const lease = a.presence.lease!
  signal.addEventListener("abort", () =>
    lease.serve(() => ({ terminals: [{ terminal: shared, writable: true }] })),
  )
  await a.presence.leave()
  finish()
  expect(await first).toMatchObject({ errno: Errno.EPIPE })
  expect(lists()).toEqual([[true]])
})

test("a grant made inside the first grant waits until the first list is applied", async () => {
  site = new PlayedSite()
  const a = site.open("a")
  await a.leads()
  const shared = shareTerminal(new PlayedTerminal())
  a.presence.lease!.serve(() => {
    grant(a, false)
    return { terminals: [{ terminal: shared, writable: true }] }
  })
  const b = site.open("b")
  await b.follows(a)
  await until(() => lists().length === 2, "both lists")
  expect(lists()).toEqual([[true], []])
})

/** Count entries in collections owned by the view and its line, including any retired IDs.
 * Stop at functions so the channel callbacks and the test's own traffic log stay outside. */
function storedEntries(value: unknown, seen = new Set<object>()): number {
  if (!value || typeof value !== "object" || seen.has(value)) return 0
  seen.add(value)
  if (value instanceof Map || value instanceof Set) return value.size
  if (Array.isArray(value)) return value.length
  let count = 0
  for (const child of Object.values(value)) count += storedEntries(child, seen)
  return count
}

test("manual close and unread EOF retain no copies on a long-lived line", async () => {
  site = new PlayedSite()
  const a = site.open("a")
  await a.leads()
  const b = site.open("b")
  await b.follows(a)
  let granted: SharedTerminal | undefined
  let shown: readonly RemoteTerminal[] = []
  const grants = () => ({ terminals: granted ? [{ terminal: granted, writable: true }] : [] })
  const serving = new Serving(a.links(), grants, () => {})
  const watching = new Watching(
    b.links(),
    () => "line",
    (id) => serving.show(id),
    undefined,
    (list) => {
      shown = list
    },
  )
  try {
    watching.show()
    await until(() => b.heard.includes(LeaderSays.Terminals), "one line")
    const initial = storedEntries(watching)
    for (let index = 0; index < 32; index++) {
      granted = shareTerminal(new PlayedTerminal())
      serving.change(grants)
      await until(() => shown.length === 1, "a new terminal")
      if (index % 2 === 0) shown[0]!.close()
      granted.local.close()
      await until(
        () => a.heard.filter((kind) => kind === ViewerSays.Leave).length === index + 1,
        "one Leave",
      )
      await until(() => shown.length === 0, "the view removes the terminal")
      await granted.settled
    }
    serving.change(grants)
    expect(lists().at(-1)).toEqual([])
    expect(storedEntries(watching)).toBe(initial)
  } finally {
    watching.end()
    serving.end()
  }
})
