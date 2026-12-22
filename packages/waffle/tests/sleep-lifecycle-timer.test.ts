import { afterEach, expect, test } from "bun:test"
import { controlLoad } from "../proc/control.ts"
import { RunState } from "../proc/directory/admission.ts"
import { OwnerPageType as Page } from "../proc/owner/message-types.ts"
import {
  encodeOwnerTimerCreate,
  encodeOwnerTimerSettime,
  TimerClock,
  TimerNotify,
} from "../proc/owner/timer-codec.ts"
import { Signal } from "../proc/types.ts"
import { eventually } from "./fixtures/relay-lanes.ts"
import { sleepOwner } from "./sleep-owner-fixture.ts"

const TIMER_PERIOD_NS = 5_000_000

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop()
})

test("SIGCONT from the sleeper's own timer resumes the wake its input latched while stopped", async () => {
  const f = await sleepOwner(cleanup)
  const { lane } = f.first
  const create = lane.publish(
    encodeOwnerTimerCreate(TimerClock.MONOTONIC, TimerNotify.SIGNAL, Signal.SIGCONT, 0, 0),
  )
  await eventually(() => lane.result(create) !== undefined, true)
  const arm = lane.publish(
    encodeOwnerTimerSettime(lane.result(create)!, 0, {
      intervalSec: 0n,
      intervalNsec: TIMER_PERIOD_NS,
      valueSec: 0n,
      valueNsec: TIMER_PERIOD_NS,
    }),
  )
  await eventually(() => lane.result(arm), 0)
  await f.sleep()
  f.signal(Signal.SIGSTOP)
  f.write()
  expect(f.messages(Page.WAKE_REQUEST)).toHaveLength(0)
  await eventually(() => controlLoad(f.row.runState), RunState.SLEEPING)
  expect(f.messages(Page.WAKE_REQUEST)).toHaveLength(1)
})
