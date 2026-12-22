import { expect, test } from "bun:test"
import {
  NET_DOMAIN_UNIX,
  NET_PROTO_DEFAULT,
  NET_TYPE_STREAM,
} from "../browser/net/socket-lane-layout.js"
import { SUCCESS } from "../core/control/errno.js"
import { createNetHarness } from "./fixtures/n1-socket-harness.js"

const IMAGE_KEY = 733

test("a lane is idle again once its socket calls have returned and its sockets are closed", async () => {
  const h = await createNetHarness()
  try {
    const worker = await h.spawnWorker({ imageKey: IMAGE_KEY })
    const { fds } = await worker.call<{ fds: [number, number] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: NET_PROTO_DEFAULT,
    })
    const data = new Uint8Array([1, 2, 3])
    expect(await worker.call({ op: "send", fd: fds[0], data, flags: 0 })).toMatchObject({
      errno: SUCCESS,
      written: data.length,
    })
    expect(await worker.call({ op: "recv", fd: fds[1], len: data.length, flags: 0 })).toMatchObject(
      { errno: SUCCESS },
    )
    for (const fd of fds)
      expect(await worker.call({ op: "close", fd })).toMatchObject({ errno: SUCCESS })
    expect(h.router.canSleep(IMAGE_KEY)).toBe(true)
  } finally {
    await h.dispose()
  }
})
