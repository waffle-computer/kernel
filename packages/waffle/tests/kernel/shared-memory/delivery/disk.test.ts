import { afterAll, expect, test } from "bun:test"
import { PartState } from "../../../../kernel/shared-memory/calls.ts"
import { DiskInbox, type FromDisk } from "../../../../kernel/shared-memory/delivery/disk.ts"
import type { FromPage } from "../../../../kernel/shared-memory/delivery/mail.ts"
import { workerBuffers } from "../../../../kernel/shared-memory/delivery/worker.ts"
import { DISK_OWNER, Errno } from "../../../../kernel/tables/layout.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import { Scene, SIZE } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)

function mount(inbox: DiskInbox, volume: string) {
  const scene = new Scene({ stored: true })
  const core = scene.forWorker(DISK_OWNER)
  const unmount = inbox.mount(volume, core)
  const local = workerBuffers(core)
  const target = {
    number: DISK_OWNER,
    worker: { postMessage: (bufferMail: FromPage) => inbox.receive({ volume, bufferMail }) },
  }
  scene.recipients.set(DISK_OWNER, target)
  const mapping = scene.begin()
  return { scene, local, target, mapping, unmount }
}

inRust("a reused disk Worker ignores both directions of a previous mount's delivery", async () => {
  const news: FromDisk[] = []
  const inbox = new DiskInbox((message) => news.push(message))
  const old = mount(inbox, "before")
  const a = old.mapping.part
  expect(await old.scene.page.request(a)).toBe(0)
  const buffer = old.local.get(a)!
  expect(buffer.byteLength).toBe(SIZE)
  old.unmount()
  expect(old.local.get(a)).toBeUndefined()
  old.local.leaving(a)
  expect(news).toEqual([])
  const stale = { volume: "before", bufferMail: { home: a, buffer } }
  inbox.receive(stale)
  const now = mount(inbox, "after")
  try {
    const part = now.mapping.part
    expect(part).toBe(a)
    inbox.receive(stale)
    expect(now.local.get(part)).toBeUndefined()
    const wanted = now.local.request(part)
    const ask = news.shift()!
    expect(ask.volume).toBe("after")
    now.scene.page.receive(now.target, ask.bufferNews)
    expect(await wanted).toBe(0)
    inbox.receive({ volume: "before", bufferMail: { forgetPart: a } })
    expect(now.local.get(part)).toBe(now.scene.page.get(part))
    expect(now.local.get(part)).not.toBe(buffer)
    now.scene.rollback(now.mapping)
    now.local.leaving(part)
    const release = news.shift()!
    expect(release.volume).toBe("after")
    now.scene.page.receive(now.target, release.bufferNews)
    await now.scene.freed(part)
    expect(now.local.get(part)).toBeUndefined()
  } finally {
    now.unmount()
    old.scene.page.leave()(true)
    now.scene.page.leave()(true)
  }
})

inRust("disk loss clears its in-flight bit without a drop from the lost Worker", async () => {
  const scene = new Scene({ stored: true })
  const target = scene.join(DISK_OWNER, () => {})
  const a = scene.begin()
  expect(await scene.page.request(a.part)).toBe(0)
  expect(scene.state(a.part)).toBe(PartState.Ready)
  expect(scene.reader.part().disk).toBe(2)
  scene.recipients.delete(DISK_OWNER)
  scene.world.store[Head.DISK_GONE] = 1
  const { lose_disk } = scene.agent.kernel
  if (typeof lose_disk !== "function") throw new Error("missing disk recovery")
  expect(lose_disk(scene.agent.caller(0))).toBe(0)
  expect(scene.state(a.part)).toBe(PartState.Ready)
  expect(scene.reader.part().disk).toBe(0)
  expect(await target.local.request(a.part)).toBe(Errno.AGAIN)
  scene.rollback(a)
  scene.page.leaving(a.part)
  await scene.freed(a.part)
})
