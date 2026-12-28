/** What a reader sees when a shared terminal leaves the list. */
import { afterEach, expect, test } from "bun:test"
import { ViewerSays } from "../../../../../../kernel/page/api/tabs/terminals/messages.ts"
import { Errno, VfsErrnoError } from "../../../../../../vfs/errno.ts"
import { PlayedSite, until } from "../played-site.ts"
import { bytesOf, grant, only, twoTabs, type Bench } from "./played-terminal.ts"

let site: PlayedSite
afterEach(async () => site.end())

async function watching() {
  site = new PlayedSite()
  const bench = await twoTabs(site)
  const { b, terminal, shared } = bench
  const view = b.presence.view!
  const remote = only(b)
  const reader = remote.output.getReader()
  await reader.read()
  const local = shared.local.output.getReader()
  const print = async (text: string) => {
    terminal.print(text)
    await local.read()
  }
  const twoFrames = async () => {
    await print("one")
    shared.local.resize(90, 30)
    await print("two")
  }
  const end = async () => {
    terminal.close()
    expect((await local.read()).done).toBe(true)
  }
  const settled: unknown[] = []
  void reader.closed.then(
    () => settled.push("closed"),
    (error: unknown) => settled.push(error),
  )
  // The reaction to an already settled closed promise runs before this microtask.
  const removed = Promise.withResolvers<unknown[]>()
  view.onTerminalsChange = (list) => {
    if (!list.includes(remote)) queueMicrotask(() => removed.resolve(settled.slice()))
  }
  const stopped = async () => {
    const seen = await removed.promise
    expect(remote.write(bytesOf("x"))).toBe(0)
    await expect(remote.writable()).rejects.toMatchObject({ errno: Errno.EPIPE })
    return seen
  }
  return { ...bench, print, twoFrames, end, stopped, reader, view }
}

test.each([false, true])(
  "ordinary EOF preserves two final frames, waiting read %p",
  async (waiting) => {
    const { a, reader, twoFrames, end, stopped } = await watching()
    site.channels.hold(a)
    const first = waiting ? reader.read() : undefined
    await twoFrames()
    await end()
    site.channels.release(a)
    expect(await stopped()).toEqual([])
    const one = await (first ?? reader.read())
    expect(one.value).toMatchObject({ bytes: bytesOf("one"), isCurrent: false })
    expect((await reader.read()).value).toMatchObject({ bytes: bytesOf("two"), isCurrent: true })
    expect((await reader.read()).done).toBe(true)
    await reader.closed
  },
)

const endings = [
  ["revocation", Errno.EACCES, ({ a }: Bench) => grant(a, false)],
  ["changed rights", Errno.EACCES, ({ a, shared }: Bench) => grant(a, false, shared)],
  ["leader departure", Errno.EPIPE, ({ a }: Bench) => a.presence.leave()],
  ["leader loss", Errno.EPIPE, ({ a }: Bench) => a.close()],
  ["local close", undefined, ({ b }: Bench) => only(b).close()],
  ["local disconnect", undefined, ({ b }: Bench) => b.presence.view!.disconnect()],
  ["local departure", undefined, ({ b }: Bench) => b.presence.leave()],
] as const

test.each(endings)("%s settles a waiting read before reporting removal", async (_, errno, stop) => {
  const bench = await watching()
  const { a, reader, stopped } = bench
  const pending = reader.read().catch((error: unknown) => error)
  await until(() => a.heard.filter((kind) => kind === ViewerSays.Want).length === 2, "pending read")
  await stop(bench)
  const seen = await stopped()
  if (errno === undefined) {
    expect(seen).toEqual(["closed"])
    expect(await pending).toMatchObject({ done: true })
    return
  }
  expect(seen[0]).toBeInstanceOf(VfsErrnoError)
  expect(seen[0]).toMatchObject({ errno })
  expect(await pending).toBe(seen[0])
})

test.each(endings)(
  "%s handles two queued frames before reporting removal",
  async (_, errno, stop) => {
    const bench = await watching()
    const { reader, print, shared, twoFrames, stopped } = bench
    await print("working")
    shared.local.resize(88, 28)
    await twoFrames()
    expect((await reader.read()).value?.bytes).toEqual(bytesOf("working"))
    await stop(bench)
    const seen = await stopped()
    if (errno === undefined) {
      expect(seen).toEqual([])
      expect((await reader.read()).value?.bytes).toEqual(bytesOf("one"))
      expect((await reader.read()).value?.bytes).toEqual(bytesOf("two"))
      await reader.closed
      return
    }
    expect(seen[0]).toBeInstanceOf(VfsErrnoError)
    expect(seen[0]).toMatchObject({ errno })
    await expect(reader.read()).rejects.toBe(seen[0])
  },
)

test("omitting a draining terminal before the final answer revokes it", async () => {
  const { a, reader, twoFrames, end, stopped } = await watching()
  site.channels.hold(a)
  await twoFrames()
  await end()
  grant(a, false)
  site.channels.release(a)
  expect(await stopped()).toMatchObject([{ errno: Errno.EACCES }])
  await expect(reader.read()).rejects.toMatchObject({ errno: Errno.EACCES })
})
