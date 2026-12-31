/** Which words of passed files and of closed sockets count when two systems are compared, and which mean nothing. */
import { afterAll, expect, test } from "bun:test"
import { PASSED_FILE_BASE, UNUSED_BASE } from "../../kernel/tables/regions.ts"
import { Network, NETWORK_BASE, PassedFile, Socket, SOCKET_BASE } from "../../kernel/tables/rows.ts"
import { SocketState } from "../../kernel/tables/sockets.ts"
import { copyOf, differences, tablesOf } from "./compared-tables.ts"
import { chooseForFile } from "./scene.ts"
import { makeWorld } from "./world.ts"

await chooseForFile(afterAll)

const system = copyOf(tablesOf(makeWorld()))
const ROW = 6
const passed = PASSED_FILE_BASE + ROW * PassedFile.WORDS
const socket = SOCKET_BASE + ROW * Socket.WORDS

/** What differs, also after an undo, when `common` is in both systems and one word is something else in the second. */
function differ(common: Readonly<Record<number, number>>, word: number): readonly string[] {
  const one = copyOf(system)
  for (const [at, value] of Object.entries(common)) one.kernel[Number(at)] = value
  const two = copyOf(one)
  two.kernel[word]! += 1
  expect(differences(one, two)).toHaveLength(1)
  return differences(one, two, true)
}

test("every word of a passed file counts", () => {
  for (let field = 0; field < PassedFile.WORDS; field++)
    expect(differ({ [passed + PassedFile.File]: 9 }, passed + field)).toEqual([
      `passed file ${ROW}, word ${field}: ${field === 0 ? "9 and 10" : "0 and 1"}`,
    ])
})

test("of a free row only that it is free counts", () => {
  for (const field of [PassedFile.Next, PassedFile.From, PassedFile.Until])
    expect(differ({}, passed + field)).toEqual([])
  expect(differ({}, passed + PassedFile.File)).toHaveLength(1)
})

/** The six that came for passed files, and what `getpeername` tells of a closed peer. */
const KEPT = [
  Socket.FirstPassed,
  Socket.LastPassed,
  Socket.InFlight,
  Socket.Peers,
  Socket.PeerUser,
  Socket.PeerGroup,
  Socket.NameLength,
  Socket.Peer,
]
test("a closed socket that is still a peer counts like an open one", () => {
  for (const state of [SocketState.GONE, SocketState.CONNECTED])
    for (const field of KEPT)
      expect(differ({ [socket + Socket.State]: state }, socket + field)).toHaveLength(1)
})
test("nothing in a free socket counts", () => {
  for (const field of KEPT) expect(differ({}, socket + field)).toEqual([])
  expect(differ({}, socket + Socket.State)).toHaveLength(1)
})
test("its name counts up to its end", () => {
  const closed = { [socket + Socket.State]: SocketState.GONE, [socket + Socket.NameLength]: 6 }
  expect(differ(closed, socket + Socket.Name + 1)).toHaveLength(1)
  expect(differ(closed, socket + Socket.Name + 2)).toEqual([])
})

test("the counts of all messages count, and so do the words that nobody has yet", () => {
  for (let field = 0; field < Network.WORDS; field++)
    expect(differ({}, NETWORK_BASE + field)).toHaveLength(1)
  for (const word of [PASSED_FILE_BASE - 1, UNUSED_BASE]) expect(differ({}, word)).toHaveLength(1)
})
