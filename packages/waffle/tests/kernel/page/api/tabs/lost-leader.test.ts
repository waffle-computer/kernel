/** A tab that leads a shared workspace and loses it, with an app that then ends its runtime, as the docs tell it to. */
import { afterAll, expect, onTestFinished, test } from "bun:test"
import type { PageView } from "../../../../../kernel/page/api/life/parking.ts"
import { runtimeAvailability } from "../../../../../kernel/page/api/life/page-owner.ts"
import { hearOfVolume } from "../../../../../kernel/page/api/life/volume-news.ts"
import { Presence } from "../../../../../kernel/page/api/tabs/presence.ts"
import type { Runtime } from "../../../../../runtime.ts"
import { type OwnerLoss, OwnerLossReason } from "../../../../../vfs/runtime-error.ts"
import { machineOf } from "../life/machine.ts"
import { startLater } from "../start-later.ts"
import { until } from "./played-site.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const view: PageView = {
  isHidden: () => false,
  isStoppedWhenHidden: () => false,
  listen: () => () => {},
}
const end = (runtime: Runtime): void => void runtime.dispose().catch(() => {})
const apps: Readonly<Record<string, (runtime: Runtime) => void>> = {
  "does nothing": () => {},
  "ends its runtime when the state is failed": (runtime) => {
    runtime.filesystem.onStateChange = ({ status }) => {
      if (status === "failed") end(runtime)
    }
  },
  "ends its runtime in onOwnershipLost": (runtime) => {
    runtime.filesystem.onOwnershipLost = () => end(runtime)
  },
}
async function afterLoss(app: (runtime: Runtime) => void, reason: OwnerLoss["reason"]) {
  let isTaken = false
  const made: ReturnType<typeof startLater>[] = []
  const start = async (): Promise<Runtime> => {
    const one = startLater({ filesystem: { storage: "opfs", name: "p" } }, view)
    made.push(one)
    app(one.runtime)
    one.resolve(machineOf())
    await one.runtime.filesystem.ready()
    return one.runtime
  }
  const presence = new Presence(
    { start },
    {
      lock: {
        isTaken: async () => isTaken,
        isWith: async () => false,
        whenLeft: () => new Promise(() => {}),
      },
      links: undefined as never,
      view: undefined,
      openChannel: () => ({ post: () => {}, close: () => {} }),
      runtimeAvailability,
      hearOfVolume,
      newId: () => "view",
      id: "me",
      revision: 1,
      answerMs: 1e6,
      silenceMs: 1e6,
    },
  )
  onTestFinished(async () => {
    await presence.leave()
    for (const { runtime } of made) await runtime.dispose().catch(() => {})
  })
  await until(() => presence.state.role === "leader", "this tab leads")
  isTaken = true
  made[0]!.life!.ownership.lose({ reason, message: "it is gone" })
  await until(() => presence.state.role !== "leader", "it has heard of the loss")
  return presence.state
}
for (const [name, app] of Object.entries(apps)) {
  test(`a tab whose app ${name} joins the one that took its workspace`, async () => {
    expect(await afterLoss(app, OwnerLossReason.Superseded)).toEqual({ role: "joining" })
  })
  test(`a tab whose app ${name} asks for a reload after a clear`, async () => {
    const state = await afterLoss(app, OwnerLossReason.StorageLost)
    expect(state).toMatchObject({ role: "ended", error: { code: "OWNER_LOST" } })
  })
}
