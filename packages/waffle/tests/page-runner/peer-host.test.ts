import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { bounded } from "../../testing/page-runner/driver.js"
import { runPageSuite, type SuiteAdapter } from "../../testing/page-runner/suite-host.js"
import type { Budgets, HostCase } from "../../testing/page-runner/protocol.js"
import { PeerDriverFixture, type PeerFault } from "./peer-driver-fixture.js"
import { RUNNER_TMPDIR_LAYOUT, scratchTemplate } from "../../testing/browser-tmpdir.js"
import { restoreHeldClocks } from "./held-clock.js"
import {
  expectPassed,
  expireOperation,
  FAILED_TEARDOWN_MS,
  hangCaps,
  limitOperation,
} from "./suite-limits.js"

restoreHeldClocks(afterEach)

type FixtureOptions = { cleanupTimeoutMs?: number; budgets?: Budgets }

async function fixture(
  driver: PeerDriverFixture,
  callback: (host: HostCase) => Promise<unknown>,
  inspect?: (result: Awaited<ReturnType<typeof runPageSuite>>) => void,
  { cleanupTimeoutMs = 2000, budgets = hangCaps }: FixtureOptions = {},
): Promise<void> {
  const root = await mkdtemp(scratchTemplate("peer-unit-", { layout: RUNNER_TMPDIR_LAYOUT }))
  const adapter: SuiteAdapter<null> = {
    suite: "peer-unit",
    inventory: () => [{ id: "peer", label: "peer", request: () => null, drive: callback }],
    assets: async () => ({}),
    policy: { listIds: () => ["peer"], check() {} },
    budgets: () => budgets,
  }
  try {
    const result = await runPageSuite(adapter, () => driver, {
      scratchRoot: root,
      resultPath: join(root, "result.json"),
      cleanupTimeoutMs,
    })
    inspect?.(result)
  } finally {
    driver.release.resolve()
    await driver.stop()
    await rm(root, { recursive: true, force: true })
  }
}
for (const action of ["create", "close", "reload"] as const) {
  test(`actual transition acknowledgement precedes fake ${action} dispatch`, async () => {
    const driver = new PeerDriverFixture()
    let waiting: Promise<unknown> | undefined
    await fixture(
      driver,
      async (host) => {
        if (action === "create") {
          driver.holdAcknowledgement = true
          waiting = host.openPeer()
        } else {
          const peer = await host.openPeer()
          driver.prepared = Promise.withResolvers<void>()
          driver.holdAcknowledgement = true
          waiting = action === "close" ? peer.close() : peer.reload()
        }
        await bounded(driver.prepared.promise, hangCaps.operation, "prepared source")
        await Bun.sleep(15)
        expect(driver.actions.filter((item) => item === action)).toHaveLength(0)
        driver.release.resolve()
        await waiting
        return true
      },
      expectPassed,
    )
  })
}
test("every guarded peer command carries its owning deadline through create, reload and close", async () => {
  const driver = new PeerDriverFixture()
  const unbounded: string[] = []
  let probeDeadlines = 0
  const script = driver.script.bind(driver)
  driver.script = (source: string, _signal?: AbortSignal, until?: number) => {
    if (!source.startsWith("const identity = ")) return script(source)
    // Document probes and retirement polls keep the driver's short probe bound.
    if (
      source.includes("return window.__pageRunner || null") ||
      source.includes("r.retired = true")
    ) {
      if (until !== undefined) probeDeadlines++
      return script(source)
    }
    // Any other guarded command without its owning deadline falls back to the short probe bound.
    if (!Number.isFinite(until))
      unbounded.push(source.includes("t=h.transition") ? "transition guard" : "command guard")
    return script(source)
  }
  await fixture(
    driver,
    async (host) => {
      const peer = await host.openPeer()
      const successor = await peer.reload()
      await successor.close()
      return true
    },
    expectPassed,
  )
  expect(unbounded).toEqual([])
  expect(probeDeadlines).toBe(0)
})
for (const fault of [
  "close-present",
  "close-wrong",
  "reload-old",
  "reload-handle",
  "create-existing",
] satisfies PeerFault[]) {
  test(`unconfirmed physical transition ${fault} cannot finish or delete storage`, async () => {
    const driver = new PeerDriverFixture(fault)
    await fixture(
      driver,
      async (host) => {
        const peer = await host.openPeer()
        if (!fault.startsWith("reload")) {
          await peer.close()
          return true
        }
        const reloading = peer.reload()
        if (fault === "reload-old") {
          await driver.reloadDispatched.promise
          // One turn later the host waits for a successor that only the deadline can end.
          await Bun.sleep(0)
          expireOperation()
        }
        await reloading
        return true
      },
      (result) => {
        expect(result.exit).toBe(2)
        expect(result.runComplete).toBe(false)
        expect(driver.navigations).toBeLessThanOrEqual(
          fault.startsWith("reload") && fault !== "reload-old" ? 4 : 3,
        )
      },
    )
  })
}
test("close completion is memoized and old reload capability cannot repeat the action", async () => {
  const driver = new PeerDriverFixture()
  await fixture(
    driver,
    async (host) => {
      const old = await host.openPeer()
      const next = await old.reload()
      expect(() => old.reload()).toThrow("superseded")
      const closing = next.close()
      expect(next.close()).toBe(closing)
      await closing
      await next.close()
      return true
    },
    (result) => {
      expectPassed(result)
      expect(driver.actions).toEqual(["create", "reload", "close"])
    },
  )
})
test("concurrent root and peer script calls remain bound through one writer", async () => {
  const driver = new PeerDriverFixture()
  await fixture(
    driver,
    async (host) => {
      const first = await host.openPeer(),
        second = await host.openPeer()
      await Promise.all([
        host.script("window.label='root';"),
        first.script("window.label='first';"),
        second.script("window.label='second';"),
      ])
      expect(
        await Promise.all([
          second.script("return window.label;"),
          host.script("return window.label;"),
          first.script("return window.label;"),
        ]),
      ).toEqual(["second", "root", "first"])
      return true
    },
    expectPassed,
  )
})

test("an ACK held beyond the operation deadline dispatches no action or successor", async () => {
  const driver = new PeerDriverFixture()
  driver.holdAcknowledgement = true
  void driver.prepared.promise.then(expireOperation)
  await fixture(
    driver,
    async (host) => {
      // The late acknowledgement arrives while the case is still being torn down.
      await host.openPeer().finally(driver.release.resolve)
      return true
    },
    (result) => {
      expect(result.exit).toBe(2)
      expect(JSON.stringify(result.results)).toContain("Host operation timed out")
      expect(driver.actions).toEqual([])
      expect(result.documents.some((state) => state.peer !== null)).toBe(false)
      expect(result.runComplete).toBe(false)
    },
    { budgets: { ...hangCaps, teardown: FAILED_TEARDOWN_MS } },
  )
})
test("uncertain create remains owned after its waiter aborts and cannot navigate a late answer", async () => {
  const driver = new PeerDriverFixture("create-hang")
  const budgets: Budgets = { ...hangCaps, teardown: FAILED_TEARDOWN_MS }
  await fixture(
    driver,
    async (host) => {
      limitOperation(budgets)
      await host.openPeer()
      return true
    },
    (result) => {
      expect(result.exit).toBe(2)
      expect(result.runComplete).toBe(false)
      expect(result.cleanup.scratch.status).toBe("unconfirmed")
      expect(result.failures.some((item) => item.detail.includes("settlement unconfirmed"))).toBe(
        true,
      )
      expect(driver.navigations).toBe(2)
    },
    // The hung create holds cleanup open, so this short bound is what ends the join.
    { cleanupTimeoutMs: 40, budgets },
  )
  await Bun.sleep(0)
  expect(driver.navigations).toBe(2)
})

test("peer admission observes receipt before ACK without granting user commands early", async () => {
  const driver = new PeerDriverFixture()
  driver.holdPeerReadyAcknowledgement = true
  await fixture(
    driver,
    async (host) => {
      let admitted = false
      const opening = host.openPeer()
      void opening
        .then(() => {
          admitted = true
        })
        .catch(() => {})
      const observed = await bounded(
        driver.peerAdmissionObserved.promise,
        hangCaps.operation,
        "peer admission observation",
      )
      expect(observed).toEqual({ phase: "admitting", pending: 1 })
      expect(admitted).toBe(false)
      expect(driver.actions).toEqual(["create"])
      expect(driver.effects).toEqual([])
      driver.peerReadyRelease.resolve()
      const peer = await opening
      await peer.script("window.effects.push(1);")
      return true
    },
    (result) => {
      expectPassed(result)
      expect(result.runComplete).toBe(true)
      expect(driver.effects).toEqual([1])
    },
  )
})

test("an unacknowledged peer readiness keeps the original operation bound and no capability", async () => {
  const driver = new PeerDriverFixture()
  driver.holdPeerReadyAcknowledgement = true
  // The first probe has to return in time: a later one must still be bound by the same deadline.
  void driver.peerAdmissionObserved.promise.then(() => Bun.sleep(0)).then(expireOperation)
  await fixture(
    driver,
    async (host) => {
      const peer = await host.openPeer()
      await peer.script("window.effects.push(1);")
      return true
    },
    (result) => {
      expect(result.exit).toBe(2)
      expect(result.runComplete).toBe(false)
      expect(driver.effects).toEqual([])
      expect(driver.actions).toEqual(["create"])
      expect(
        result.transitions
          .filter((transition) => transition.action === "create")
          .map((transition) => transition.progress),
      ).toEqual(["executing"])
      expect(JSON.stringify(result.results)).toContain("Host operation timed out")
      expect(result.failures.some((failure) => failure.category === "page-task-unconfirmed")).toBe(
        true,
      )
    },
    { budgets: { ...hangCaps, teardown: FAILED_TEARDOWN_MS } },
  )
})
