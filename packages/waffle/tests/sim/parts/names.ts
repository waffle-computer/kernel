/** What stands at a word of the kernel's memory, for traces that people read. */
import { BLOCK_BYTES, SMALL_PIPE_BYTES, WORD_BYTES } from "../../../kernel/tables/layout.ts"
import { KernelRows as K, ModuleRows as M } from "../../kernel/core.ts"
import { Y as TerminalRow } from "../../../kernel/tables/terminal.ts"
import { AT, nameOf as nameInStore } from "../lock/tables.ts"

type Fields = Readonly<Record<number, string>>
interface Table {
  readonly name: string
  readonly at: number
  readonly words: number
  readonly fields: Fields
}
const table = (name: string, at: number, words: number, fields: Fields = {}): Table => ({
  name,
  at,
  words,
  fields,
})
/** In the order in which they stand in memory. */
const TABLES: readonly Table[] = [
  table("file", K.FILE_BASE, K.F.WORDS, K.F),
  table("pipe", K.PIPE_BASE, K.I.WORDS, K.I),
  table("worker", K.WORKER_BASE, K.W.WORDS, K.W),
  table("block", K.BLOCK_BASE, 1),
  table("terminal", K.TERMINAL_BASE, K.T.WORDS, { ...K.T, ...TerminalRow }),
  table("memory", K.MEMORY_BASE, K.M.WORDS, K.M),
  table("queue", K.QUEUE_BASE, 1),
  table("known program", K.KNOWN_BASE, 1),
  table("command", K.COMMAND_BASE, K.COMMAND_WORDS),
  table("module word", K.MODULE_BASE, 1),
  table("socket", M.SOCKET_BASE, M.Socket.WORDS, M.Socket),
  table("fifo", M.FIFO_BASE, M.Fifo.WORDS, M.Fifo),
  // Of a feature without a part of its own here.
  table("module word", M.INOTIFY_BASE, 1),
  table("epoll", M.EPOLL_BASE, M.Epoll.WORDS, M.Epoll),
  table("watch", M.WATCH_BASE, M.Watch.WORDS, M.Watch),
  table("file lock", M.LOCK_BASE, M.Lock.WORDS, M.Lock),
  table("wait for a file lock", M.LOCK_WAIT_BASE, M.LockWait.WORDS, M.LockWait),
  table("process", K.PROC_BASE, K.P.WORDS, K.P),
].toSorted((a, b) => a.at - b.at)

function tableName(address: number): string {
  const { name, at, words, fields } = TABLES.findLast((one) => one.at <= address)!
  const field = (address - at) % words
  const row = `${name} ${Math.floor((address - at) / words)}`
  if (words === 1) return row
  const isDescriptor = name === "process" && field >= K.P.Fds
  return `${row} ${isDescriptor ? `Fd ${field - K.P.Fds}` : (fields[field] ?? field)}`
}
export function nameOf(address: number): string {
  if (address < K.G.WORDS || address >= AT.base) return nameInStore(address)
  const byte = address * WORD_BYTES
  if (byte >= AT.blockBytes) {
    const inBlocks = byte - AT.blockBytes
    return `block ${Math.floor(inBlocks / BLOCK_BYTES)} at ${inBlocks % BLOCK_BYTES}`
  }
  const inRings = byte - AT.ringBytes
  if (inRings < 0) return tableName(address)
  return `small ring ${Math.floor(inRings / SMALL_PIPE_BYTES)} at ${inRings % SMALL_PIPE_BYTES}`
}
