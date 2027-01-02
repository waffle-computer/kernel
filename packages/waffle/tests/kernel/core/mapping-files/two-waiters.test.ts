import { afterAll, expect, test } from "bun:test"
import { EIO } from "../../../../core/control/errno.ts"
import { BLOCK } from "../../../../kernel/abi/calls.ts"
import { newSeat } from "../../../../kernel/abi/placement.ts"
import { fileWait } from "../../../../kernel/core/waits.ts"
import type { Task } from "../../../../kernel/worker/task/task.ts"
import { FileImports } from "../../../../kernel/shared-memory/files/imports.ts"
import { chooseForFile } from "../../scene.ts"
import { coldFile, Program, tick } from "./shared.ts"

await chooseForFile(afterAll)
const ROUNDS = 200

/** All threads ask for the same mapped part before the disk answers any of them. */
async function looks(threads: number, bridges: number, isBad: boolean) {
  const { file, volume } = coldFile()
  const p = new Program(file)
  const { world } = file.h
  if (isBad)
    volume.file.read = () => {
      throw new Error("this place cannot be read")
    }
  const made = Array.from({ length: bridges }, () => {
    const seat = newSeat<Task>(undefined!)
    return { seat, wait: fileWait(seat, new FileImports(p.parts)) }
  })
  const tasks = world.tasks.slice(0, threads)
  const answers = new Map<number, number>()
  for (let round = 0; round < ROUNDS && answers.size < threads; round++) {
    for (const [i, task] of tasks.entries()) {
      if (answers.has(i)) continue
      const { seat, wait } = made[i % bridges]!
      seat.proc = task
      const answer = wait.call(p.core.caller(task.slot), file.part, 0, 0, 0)
      if (answer !== BLOCK) answers.set(i, answer)
    }
    volume.disk.serveLoads()
    await tick()
  }
  file.free()
  return Array.from(answers.values())
}

for (const [who, threads, bridges] of [
  ["one thread", 1, 1],
  ["two threads with separate bridges", 2, 2],
  ["two threads sharing a bridge", 2, 1],
] as const) {
  test(`a disk error on a mapped part reaches ${who}`, async () => {
    expect(await looks(threads, bridges, true)).toEqual(Array<number>(threads).fill(EIO))
  })
  test(`${who} can read a mapped part once the disk has answered`, async () => {
    expect(await looks(threads, bridges, false)).toEqual(Array<number>(threads).fill(0))
  })
}
