/** The check of the tables on an open connection, which counts the peers of a socket anew. */
import { afterAll, expect, test } from "bun:test"
import { Socket, SOCKET_BASE } from "../../../kernel/tables/rows.ts"
import { joinedSockets } from "../core/file-channel.ts"
import { chooseForFile } from "../scene.ts"
import { broken } from "../world.ts"

await chooseForFile(afterAll)

/** The word where a socket notes how many have it as their peer. */
const peersOf = (socket: number): number => SOCKET_BASE + socket * Socket.WORDS + Socket.Peers

test("an open connection is right", () => {
  const { world } = joinedSockets()
  expect(broken(world)).toEqual([])
})

test("a peer that is counted wrong is found", () => {
  const { world, sockets } = joinedSockets()
  const [socket] = sockets
  world.words[peersOf(socket!)] = 0
  expect(broken(world)).toEqual([`peers of socket ${socket}: 0 noted, 1 there`])
})
