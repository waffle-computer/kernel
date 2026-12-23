import { expect, test } from "bun:test"
import { PRESENCE_REVISION } from "../vfs/ownership/presence-protocol.js"
import type { ViewHost } from "../vfs/ownership/presence-views.js"
import { LazyFollowerView, LazyLeaderViews } from "../vfs/ownership/view-loader.js"
import { viewChannelName, ViewMessageKind } from "../vfs/ownership/view-protocol.js"
import { ViewRevokeReason } from "../vfs/ownership/view-revoke.js"
import { settle } from "./fixtures/mirror-views.js"
import { until } from "./fixtures/presence-pages.js"

/** A page that records every lock it asks for and every message it posts, and hears nothing. */
function recordingHost() {
  const requests: string[] = []
  const posts: { readonly channel: string; readonly message: unknown }[] = []
  const host: ViewHost = {
    workspace: "ws",
    revision: PRESENCE_REVISION,
    locks: {
      request: ((name: string) => {
        requests.push(name)
        return new Promise(() => {})
      }) as LockManager["request"],
    },
    channel: (channel) => ({
      post: (message) => posts.push({ channel, message }),
      close: () => {},
    }),
    newId: () => "id",
  }
  return { host, requests, posts }
}

test("a lease that ends while its views load serves nothing, and tells its waiting followers", async () => {
  const { host, requests, posts } = recordingHost()
  const views = new LazyLeaderViews(host)
  let asked = 0
  const grants = () => {
    asked++
    return {}
  }
  views.ready("follower")
  views.serve(grants)
  views.publish({ windows: 1 })
  views.end(ViewRevokeReason.Parked, "The leader parked")
  // A lease that ended takes nothing more.
  views.serve(grants)
  views.ready("late")

  await until(() => posts.length > 0, "the waiting follower hears")
  await settle()
  expect(posts).toEqual([
    {
      channel: viewChannelName(PRESENCE_REVISION, "ws", "follower"),
      message: {
        kind: ViewMessageKind.Revoked,
        reason: ViewRevokeReason.Parked,
        message: "The leader parked",
      },
    },
  ])
  expect(asked).toBe(0)
  expect(requests).toEqual([])
}, 20_000)

test("a lease's views load with its first follower and serve it", async () => {
  const { host, requests, posts } = recordingHost()
  const views = new LazyLeaderViews(host)
  views.serve(() => ({}))
  views.ready("follower")
  await until(() => posts.length > 0, "the follower is served")
  expect(posts[0]).toMatchObject({
    channel: viewChannelName(PRESENCE_REVISION, "ws", "follower"),
    message: { kind: ViewMessageKind.Init, terminals: [] },
  })
  expect(requests).toHaveLength(1)
  views.end(ViewRevokeReason.Shutdown, "done")
  expect(posts.at(-1)?.message).toMatchObject({ kind: ViewMessageKind.Revoked })
}, 20_000)

test("views that fail to load once load again for the next follower", async () => {
  const { host, posts } = recordingHost()
  let loads = 0
  const load = async () => {
    if (++loads === 1) throw new TypeError("fetch failed")
    return import("../vfs/ownership/presence-views.js")
  }
  const views = new LazyLeaderViews(host, load)
  views.serve(() => ({}))
  await settle()
  expect(loads).toBe(1)
  views.ready("follower")
  await until(() => posts.length > 0, "the follower is served")
  expect(posts[0]!.message).toMatchObject({ kind: ViewMessageKind.Init })
  expect(loads).toBe(2)
  views.end(ViewRevokeReason.Shutdown, "done")
}, 20_000)

test("a follower's view that fails to load once loads again when it attaches again", async () => {
  const { host, requests } = recordingHost()
  let loads = 0
  const load = async () => {
    if (++loads === 1) throw new TypeError("fetch failed")
    return import("../vfs/ownership/presence-views.js")
  }
  const view = new LazyFollowerView(host, () => {}, load)
  view.attach()
  await settle()
  expect(requests).toEqual([])
  view.attach()
  await until(() => requests.length > 0, "the follower attaches")
  expect(loads).toBe(2)
  view.dispose()
}, 20_000)
