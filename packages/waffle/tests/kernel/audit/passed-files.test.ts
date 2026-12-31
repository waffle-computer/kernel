/** Each rule on tables that a test has written by hand, first right and then with one thing wrong. No kernel runs here. */
import { expect, test } from "bun:test"
import { MAX_PASSED_FILES, PASSED_FILE_BASE } from "../../../kernel/tables/regions.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import {
  F,
  FILE_BASE,
  FileKind,
  I,
  MAX_FILES,
  PIPE_BASE,
  PROC_BASE,
} from "../../../kernel/tables/layout.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import {
  MAX_SOCKETS,
  Network,
  NETWORK_BASE,
  PassedFile,
  Socket,
  SOCKET_BASE,
} from "../../../kernel/tables/rows.ts"
import { Domain, SocketState, SocketType } from "../../../kernel/tables/sockets.ts"
import { Core } from "../core/builds.ts"
import { auditPassedFiles } from "./passed-files.ts"

const PIPES = 8
/** Two connected sockets, one that has closed and is still the peer of a third, and a free row. */
const [LEFT, RIGHT, CLOSED, LONELY, UNUSED] = [3, 5, 8, 9, 60]
/** Files of the two, and one that isn't a socket. */
const [LEFT_FILE, RIGHT_FILE, PLAIN] = [20, 21, 22]
/** Rows for passed files. The free one between them keeps what it held before. */
const [FIRST, SECOND, IDLE, THIRD] = [2, 7, 4, 1]
/** Just before the places in a pipe begin anew, and how many bytes it has. */
const TAIL = -4
const BYTES = 12

class Scene {
  readonly words = new Int32Array(PROC_BASE)
  /** What processes hold, and what the last check has counted with the messages. */
  readonly refs = new Int32Array(MAX_FILES)
  counted = this.refs

  constructor() {
    for (const [socket, peer, from, to] of [
      [LEFT, RIGHT, 1, 2],
      [RIGHT, LEFT, 2, 1],
    ] as const)
      this.connected(socket, peer, from, to)
    this.connected(LONELY, CLOSED, 3, 4)
    this.setSocket(CLOSED, Socket.State, SocketState.GONE)
    this.setSocket(CLOSED, Socket.Domain, Domain.UNIX)
    this.setSocket(CLOSED, Socket.Type, SocketType.STREAM)
    // Ends of pipes that it had stay in its row.
    this.setSocket(CLOSED, Socket.In, 4)
    this.setSocket(CLOSED, Socket.Peers, 1)

    this.open(LEFT_FILE, Kind.SOCKET, LEFT, 0)
    this.open(RIGHT_FILE, Kind.SOCKET, RIGHT, 1)
    this.open(PLAIN, FileKind.Regular, 1, 2)
    this.pipe(2, TAIL, TAIL + BYTES)
    // Two files with the first message, one with the second, and a byte without any between them.
    this.passed(FIRST, PLAIN, SECOND, TAIL, TAIL + 5)
    this.passed(SECOND, RIGHT_FILE, THIRD, TAIL, TAIL + 5)
    this.passed(THIRD, PLAIN, 0, TAIL + 6, TAIL + BYTES)
    this.passed(IDLE, -1, THIRD, TAIL, TAIL + 5)
    this.setSocket(RIGHT, Socket.FirstPassed, FIRST)
    this.setSocket(RIGHT, Socket.LastPassed, THIRD)
    this.setSocket(RIGHT, Socket.InFlight, 1)
    this.setNetwork(Network.Passed, 3)
    this.setNetwork(Network.SocketsPassed, 1)
  }
  private connected(socket: number, peer: number, from: number, to: number): void {
    this.setSocket(socket, Socket.State, SocketState.CONNECTED)
    this.setSocket(socket, Socket.Domain, Domain.UNIX)
    this.setSocket(socket, Socket.Type, SocketType.STREAM)
    this.setSocket(socket, Socket.Peer, peer + 1)
    this.setSocket(peer, Socket.Peers, 1)
    this.setSocket(socket, Socket.In, from)
    this.setSocket(socket, Socket.Out, to)
  }
  /** A process has it, and `passed` messages too. */
  private open(file: number, kind: number, target: number, passed: number): void {
    const row = FILE_BASE + file * F.WORDS
    this.words[row + F.Kind] = kind
    this.words[row + F.Target] = target
    this.words[row + F.Refs] = 1 + passed
    this.refs[file] = 1
  }
  private pipe(name: number, tail: number, head: number): void {
    const row = PIPE_BASE + (name - 1) * I.WORDS
    this.words[row + I.Tail] = tail
    this.words[row + I.Head] = head
  }
  /** `file` is -1 for a row that is free. */
  private passed(id: number, file: number, next: number, from: number, until: number): void {
    this.setPassed(id, PassedFile.File, file + 1)
    this.setPassed(id, PassedFile.Next, next)
    this.setPassed(id, PassedFile.From, from)
    this.setPassed(id, PassedFile.Until, until)
  }
  setPassed(id: number, field: PassedFile, value: number): void {
    this.words[PASSED_FILE_BASE + (id - 1) * PassedFile.WORDS + field] = value
  }
  setSocket(socket: number, field: Socket, value: number): void {
    this.words[SOCKET_BASE + socket * Socket.WORDS + field] = value
  }
  setNetwork(field: Network, value: number): void {
    this.words[NETWORK_BASE + field] = value
  }
  setFile(file: number, field: F, value: number): void {
    this.words[FILE_BASE + file * F.WORDS + field] = value
  }
  wrong(core: Core = Core.RUST): string[] {
    const wrong: string[] = []
    const at = { pipes: PIPES } as KernelLayout
    this.counted = this.refs.slice()
    auditPassedFiles({ words: this.words, at }, this.counted, wrong, core)
    return wrong
  }
}

test("tables that are right, with what free rows and closed sockets have kept", () => {
  const scene = new Scene()
  expect(scene.wrong()).toEqual([])
  expect(scene.counted[PLAIN]).toBe(3)
  expect(scene.counted[RIGHT_FILE]).toBe(2)
  expect(scene.counted[LEFT_FILE]).toBe(1)
})

test("each row counts, up to the last one", () => {
  const scene = new Scene()
  scene.setPassed(THIRD, PassedFile.File, 0)
  scene.setPassed(MAX_PASSED_FILES, PassedFile.File, PLAIN + 1)
  scene.setPassed(MAX_PASSED_FILES, PassedFile.From, TAIL + 6)
  scene.setPassed(MAX_PASSED_FILES, PassedFile.Until, TAIL + BYTES)
  scene.setPassed(SECOND, PassedFile.Next, MAX_PASSED_FILES)
  scene.setSocket(RIGHT, Socket.LastPassed, MAX_PASSED_FILES)
  expect(scene.wrong()).toEqual([])
  expect(scene.counted[PLAIN]).toBe(3)
})

type Fault = readonly [name: string, breaks: (scene: Scene) => void, ...says: string[]]
const queue = `the queue of socket ${RIGHT}`
const faults: readonly Fault[] = [
  // Counts.
  [
    "files in messages",
    (s) => s.setNetwork(Network.Passed, 2),
    "files in messages: 2 noted, 3 there",
  ],
  [
    "sockets in messages",
    (s) => s.setNetwork(Network.SocketsPassed, 2),
    "sockets in messages: 2 noted, 1 there",
  ],
  [
    "how often one socket is in messages",
    (s) => s.setSocket(RIGHT, Socket.InFlight, 0),
    `socket ${RIGHT} in messages: 0 noted, 1 there`,
  ],
  [
    "one that is in no message",
    (s) => s.setSocket(LEFT, Socket.InFlight, 1),
    `socket ${LEFT} in messages: 1 noted, 0 there`,
  ],
  [
    "a file that is free",
    (s) => s.setFile(PLAIN, F.Kind, FileKind.Free),
    `passed file ${THIRD} names file ${PLAIN}, which is free`,
    `passed file ${FIRST} names file ${PLAIN}, which is free`,
  ],
  [
    "a file that doesn't exist",
    (s) => s.setPassed(THIRD, PassedFile.File, 5000),
    `passed file ${THIRD} names file 5000`,
  ],
  // Sockets of open files.
  [
    "a process has a socket that is free",
    (s) => s.setFile(LEFT_FILE, F.Target, UNUSED),
    `file ${LEFT_FILE} names socket ${UNUSED}, which is free`,
  ],
  [
    "a process has a socket that is closed",
    (s) => s.setFile(LEFT_FILE, F.Target, CLOSED),
    `file ${LEFT_FILE} names socket ${CLOSED}, which is closed`,
  ],
  [
    "a socket that doesn't exist",
    (s) => s.setFile(LEFT_FILE, F.Target, MAX_SOCKETS),
    `file ${LEFT_FILE} names socket ${MAX_SOCKETS}, which doesn't exist`,
  ],
  [
    "only a message has a socket, which is free",
    (s) => onlyInMessage(s, UNUSED),
    `file ${PLAIN} names socket ${UNUSED}, which is free`,
  ],
  [
    "only a message has a socket, which is closed",
    (s) => {
      onlyInMessage(s, CLOSED)
      s.setSocket(CLOSED, Socket.InFlight, 2)
      s.setNetwork(Network.SocketsPassed, 3)
    },
    `file ${PLAIN} names socket ${CLOSED}, which is closed`,
  ],
  // Chains.
  [
    "a row that is used and in no queue",
    (s) => {
      s.setPassed(SECOND, PassedFile.Next, 0)
      s.setSocket(RIGHT, Socket.LastPassed, SECOND)
    },
    `passed file ${THIRD} is in no queue`,
  ],
  [
    "a free row in a queue",
    (s) => s.setPassed(THIRD, PassedFile.Next, IDLE),
    `${queue}: passed file ${IDLE} is free`,
  ],
  [
    "a queue that goes round",
    (s) => s.setPassed(THIRD, PassedFile.Next, FIRST),
    `${queue}: passed file ${FIRST} is in ${queue} already`,
  ],
  [
    "a row that doesn't exist",
    (s) => s.setPassed(THIRD, PassedFile.Next, MAX_PASSED_FILES + 1),
    `${queue}: passed file ${MAX_PASSED_FILES + 1} doesn't exist`,
  ],
  [
    "a last one that isn't the last",
    (s) => s.setSocket(RIGHT, Socket.LastPassed, SECOND),
    `${queue}, its last passed file: ${SECOND} noted, ${THIRD} there`,
  ],
  [
    "a last one without a first",
    (s) => s.setSocket(LEFT, Socket.LastPassed, THIRD),
    `the queue of socket ${LEFT}, its last passed file: ${THIRD} noted, 0 there`,
  ],
  [
    "files that are dropped and still open",
    (s) => {
      s.setPassed(SECOND, PassedFile.Next, 0)
      s.setSocket(RIGHT, Socket.LastPassed, SECOND)
      s.setNetwork(Network.FirstDropped, THIRD)
      s.setNetwork(Network.LastDropped, THIRD)
    },
    "1 dropped files are still open",
  ],
  [
    "a search that is still due",
    (s) => s.setNetwork(Network.SearchDue, 1),
    "nobody has looked for sockets that only messages hold",
  ],
  // Files that would be delivered twice.
  [
    "a row in two queues",
    (s) => {
      s.setSocket(LONELY, Socket.FirstPassed, THIRD)
      s.setSocket(LONELY, Socket.LastPassed, THIRD)
    },
    `the queue of socket ${LONELY}: passed file ${THIRD} is in ${queue} already`,
  ],
  [
    "files whose bytes somebody has read",
    (s) => (s.words[PIPE_BASE + I.WORDS + I.Tail] = TAIL + 5),
    `${queue}: passed file ${FIRST} is at -5 to 0, behind 0 of 7 bytes`,
    `${queue}: passed file ${SECOND} is at -5 to 0, behind 0 of 7 bytes`,
  ],
  [
    "files whose first byte somebody has read",
    (s) => (s.words[PIPE_BASE + I.WORDS + I.Tail] = TAIL + 1),
    `${queue}: passed file ${FIRST} is at -1 to 4, behind 0 of 11 bytes`,
  ],
  [
    "files for bytes that never came",
    (s) => s.setPassed(THIRD, PassedFile.Until, TAIL + BYTES + 1),
    `${queue}: passed file ${THIRD} is at 6 to 13, behind 5 of 12 bytes`,
  ],
  [
    "messages in one another",
    (s) => s.setPassed(THIRD, PassedFile.From, TAIL + 4),
    `${queue}: passed file ${THIRD} is at 4 to 12, behind 5 of 12 bytes`,
  ],
  [
    "files without a pipe",
    (s) => {
      s.setSocket(RIGHT, Socket.In, 0)
    },
    `${queue} has files and no pipe`,
  ],
  // Peers.
  [
    "too few peers",
    (s) => s.setSocket(LEFT, Socket.Peers, 0),
    `peers of socket ${LEFT}: 0 noted, 1 there`,
  ],
  [
    "too many peers",
    (s) => s.setSocket(CLOSED, Socket.Peers, 2),
    `peers of socket ${CLOSED}: 2 noted, 1 there`,
  ],
  [
    "a closed socket that nobody names",
    (s) => {
      s.setSocket(LONELY, Socket.Peer, 0)
      s.setSocket(CLOSED, Socket.Peers, 0)
    },
    `socket ${CLOSED} is closed and kept for nobody`,
  ],
  [
    "a peer whose row is free",
    (s) => s.setSocket(CLOSED, Socket.State, SocketState.FREE),
    `socket ${LONELY} has peer ${CLOSED}, which is free`,
  ],
  [
    "a peer whose row belongs to another connection by now",
    (s) => {
      s.setSocket(CLOSED, Socket.State, SocketState.CONNECTED)
      s.setSocket(CLOSED, Socket.Peer, LEFT + 1)
      s.setSocket(LEFT, Socket.Peers, 2)
    },
    `socket ${CLOSED} has peer ${LEFT}, which has another one`,
    `socket ${LONELY} has peer ${CLOSED}, which has another one`,
  ],
  [
    "two sides with different pipes",
    (s) => s.setSocket(LEFT, Socket.In, 5),
    `socket ${LEFT} has peer ${RIGHT}, and they have different pipes`,
    `socket ${RIGHT} has peer ${LEFT}, and they have different pipes`,
  ],
  [
    "a closed socket that has a peer itself",
    (s) => {
      s.setSocket(CLOSED, Socket.Peer, LONELY + 1)
      s.setSocket(LONELY, Socket.Peers, 1)
    },
    `socket ${CLOSED} has peer ${LONELY}, though it is closed itself`,
  ],
  [
    "a socket that is new again and has its old peer",
    (s) => s.setSocket(LONELY, Socket.State, SocketState.NEW),
    `socket ${LONELY} has peer ${CLOSED}, though it is new`,
  ],
  [
    "a listener with a peer",
    (s) => s.setSocket(LONELY, Socket.State, SocketState.LISTENING),
    `socket ${LONELY} has peer ${CLOSED}, though it listens`,
  ],
  [
    "a peer that doesn't exist",
    (s) => {
      s.setSocket(LONELY, Socket.Peer, 4000)
      s.setSocket(CLOSED, Socket.State, SocketState.FREE)
    },
    `socket ${LONELY} has peer 3999, which doesn't exist`,
  ],
  // Who can still get to them.
  [
    "a circle that nobody holds",
    (s) => (s.refs[RIGHT_FILE] = 0),
    `socket ${RIGHT} has files, and only messages hold it`,
  ],
  [
    "the same circle, and a count that says that no message has files",
    (s) => {
      s.refs[RIGHT_FILE] = 0
      s.setNetwork(Network.Passed, 0)
    },
    "files in messages: 0 noted, 3 there",
    `socket ${RIGHT} has files, and only messages hold it`,
  ],
]
/** No process has the file any more that is in two messages, and it is this socket. */
function onlyInMessage(scene: Scene, socket: number): void {
  scene.setFile(PLAIN, F.Kind, Kind.SOCKET)
  scene.setFile(PLAIN, F.Target, socket)
  scene.refs[PLAIN] = 0
}
for (const [name, breaks, ...says] of faults)
  test(`wrong: ${name}`, () => {
    const scene = new Scene()
    breaks(scene)
    expect(scene.wrong()).toEqual(says)
  })

test("TypeScript counts no peers, and everything else is checked there too", () => {
  const scene = new Scene()
  for (const socket of [LEFT, RIGHT, CLOSED]) scene.setSocket(socket, Socket.Peers, 0)
  expect(scene.wrong(Core.TYPESCRIPT)).toEqual([])
  scene.setSocket(LEFT, Socket.Peer, UNUSED + 1)
  expect(scene.wrong(Core.TYPESCRIPT)).toEqual([
    `socket ${LEFT} has peer ${UNUSED}, which is free`,
    `socket ${RIGHT} has peer ${LEFT}, which has another one`,
  ])
})

test("who takes tables of Rust for those of TypeScript hears of it", () => {
  expect(new Scene().wrong(Core.TYPESCRIPT)).toEqual(
    [LEFT, RIGHT, CLOSED].map(
      (socket) => `peers of socket ${socket}: 1 noted, and TypeScript notes none`,
    ),
  )
})

test("a peer stays until somebody has heard why the connection failed", () => {
  const scene = new Scene()
  scene.setSocket(LONELY, Socket.State, SocketState.NEW)
  scene.setSocket(LONELY, Socket.Error, 14)
  expect(scene.wrong()).toEqual([])
})

test("one side may have let go of its pipe", () => {
  const scene = new Scene()
  scene.setSocket(LEFT, Socket.Out, 0)
  expect(scene.wrong()).toEqual([])
})

test("a socket that waits to be accepted is held by its listener", () => {
  const [LISTENER, LISTENER_FILE] = [40, 41]
  const scene = new Scene()
  scene.refs[RIGHT_FILE] = 0
  scene.refs[LEFT_FILE] = 0
  scene.setSocket(LISTENER, Socket.State, SocketState.LISTENING)
  scene.setSocket(LISTENER, Socket.Domain, Domain.UNIX)
  scene.setSocket(LISTENER, Socket.Type, SocketType.STREAM)
  scene.setSocket(LISTENER, Socket.First, LEFT + 1)
  scene.setSocket(LEFT, Socket.Next, RIGHT + 1)
  scene.setFile(LISTENER_FILE, F.Kind, Kind.SOCKET)
  scene.setFile(LISTENER_FILE, F.Target, LISTENER)
  scene.refs[LISTENER_FILE] = 1
  expect(scene.wrong()).toEqual([])
  // One that has closed keeps the names of those that waited, and holds none of them.
  scene.setSocket(LISTENER, Socket.State, SocketState.GONE)
  expect(scene.wrong()).toContain(`socket ${RIGHT} has files, and only messages hold it`)
})
