import { expect } from "bun:test"
import { PARK_LANE_BYTES, ParkLaneWord } from "../../core/control/park-lane.js"
import { allocateOwnerRequestArea, OwnerRequestLane } from "../../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType } from "../../proc/owner/message-types.js"
import { encodeOwnerThreadSpawn } from "../../proc/owner/thread-codec.js"
import { reserveOwnerChild } from "../owner-harness.ts"
import { mountOwnerRoot } from "./owner-root.ts"
import { eventually } from "./relay-lanes.ts"

/** The key of the root `ownerWithThreads` mounts. */
export const ROOT_KEY = 1
/** The owner key of the session leader's image. */
export const LEADER_IMAGE = 1
/** The owner key of the child's main image. */
export const MAIN_IMAGE = 2
/** The owner key of the first secondary `ownerWithThread` admits; later ones count up. */
export const THREAD_IMAGE = 10
const CALLER = { contextKey: 1, uid: 0, gid: 0, umask: 0o022 }

export async function laneResult(lane: OwnerRequestLane, id: number) {
  await eventually(() => lane.result(id) !== undefined, true)
  return lane.result(id)
}

/**
 * A process owner with one child row whose main image has spawned and admitted `threads`
 * secondaries (local IDs 2, 3, ...). Each secondary's request lane and private park lane are
 * returned in order, beside the session leader's and the child's main image's lanes.
 */
export async function ownerWithThreads(cleanup: (() => void)[], threads = 1) {
  const owner = mountOwnerRoot({ key: ROOT_KEY, contextKey: CALLER.contextKey }, cleanup)
  const { doorbell, leader, pages, service } = owner
  const register = (key: number, process: typeof leader) => owner.register(key, process, CALLER)
  const leaderLane = register(LEADER_IMAGE, leader)
  const child = reserveOwnerChild(leader)
  const mainPark = new SharedArrayBuffer(PARK_LANE_BYTES)
  const main = owner.register(MAIN_IMAGE, child, CALLER, mainPark)
  const secondaries: { lane: OwnerRequestLane; parkLane: SharedArrayBuffer; key: number }[] = []
  for (let index = 0; index < threads; index++) {
    const launches = pages.filter((m) => m.type === OwnerPageType.THREAD_LAUNCH).length
    const spawn = main.publish(encodeOwnerThreadSpawn(0, true))
    await eventually(
      () => pages.filter((m) => m.type === OwnerPageType.THREAD_LAUNCH).length > launches,
      true,
    )
    const launch = pages.filter((m) => m.type === OwnerPageType.THREAD_LAUNCH)[launches]!
    const area = allocateOwnerRequestArea()
    const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
    const key = THREAD_IMAGE + index
    service.handle({
      type: OwnerControlType.ADMIT_THREAD,
      key,
      mainImage: MAIN_IMAGE,
      ticket: launch.payload.ticket,
      lane: area.lane,
      body: area.body,
      parkLane,
    })
    service.handle({ type: OwnerControlType.THREAD_READY, key })
    expect(await laneResult(main, spawn)).toBe(index + 2)
    secondaries.push({ lane: new OwnerRequestLane(area, doorbell), parkLane, key })
  }
  return { ...owner, leaderLane, child, main, mainPark, secondaries }
}

/** `ownerWithThreads` with one secondary, named as the `thread_id_of` tests use it. */
export async function ownerWithThread(cleanup: (() => void)[]) {
  const f = await ownerWithThreads(cleanup)
  const first = f.secondaries[0]!
  const task = Atomics.load(new Int32Array(first.parkLane), ParkLaneWord.SECONDARY_TASK)
  return {
    service: f.service,
    leader: f.leader,
    child: f.child,
    pages: f.pages,
    main: f.main,
    thread: first.lane,
    task,
    result: laneResult,
  }
}
