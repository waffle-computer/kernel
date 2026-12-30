/** The check of the tables on an open connection, with whichever core this is. Only the one in Rust counts the peers of a socket. */
import { afterAll, expect, test } from "bun:test"
import { Socket, SOCKET_BASE } from "../../../kernel/tables/rows.ts"
import { auditKernel } from "../audit/kernel.ts"
import { Core } from "../core/builds.ts"
import { joinedSockets } from "../core/file-channel.ts"
import { chooseForFile } from "../scene.ts"
import { broken } from "../world.ts"

const isInRust = (await chooseForFile(afterAll)) !== Core.TYPESCRIPT

/** The word where a socket notes how many have it as their peer. */
const peersOf = (socket: number): number => SOCKET_BASE + socket * Socket.WORDS + Socket.Peers

test("an open connection is right with each core", () => {
  const { world } = joinedSockets()
  expect(broken(world)).toEqual([])
})

test("a peer that is counted wrong is found with each core", () => {
  const { world, sockets } = joinedSockets()
  const [socket] = sockets
  world.words[peersOf(socket!)] = isInRust ? 0 : 1
  const says = isInRust ? "0 noted, 1 there" : "1 noted, and TypeScript notes none"
  expect(broken(world)).toEqual([`peers of socket ${socket}: ${says}`])
})

test("whoever says the wrong core hears of it, and so does somebody who says none for TypeScript", () => {
  const { world, sockets } = joinedSockets()
  const core = isInRust ? Core.TYPESCRIPT : Core.RUST
  const says = isInRust ? "1 noted, and TypeScript notes none" : "0 noted, 1 there"
  const wrong = sockets.map((socket) => `peers of socket ${socket}: ${says}`)
  expect(auditKernel(world.kernel, { core })).toEqual(wrong)
  expect(auditKernel(world.kernel)).toEqual(isInRust ? [] : wrong)
})
