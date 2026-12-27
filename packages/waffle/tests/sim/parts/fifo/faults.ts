import { ThreadProperty } from "../../engine.ts"
import { fault, Source as LockSource } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { FifoProperty as Property } from "./properties.ts"

const { FIFOS, KERNEL } = Source

/** The page uses the same Undertaker on both cores. The process is gone, but its Worker number stays taken. */
export const stuckBurial = fault(
  "fifo-recovery-never-finishes",
  ThreadProperty.PROGRESS,
  LockSource.BURIAL,
  "    await kernel.revive(number, this.isPointless)\n",
  "    await new Promise(() => {})\n",
)

export const faults = [
  stuckBurial,
  fault(
    "fifo-asleep-after-a-visit",
    Property.WAITS,
    FIFOS,
    "      return kernel.waitOn(slot, row + (access === Access.Read ? Fifo.WantWriter : Fifo.WantReader))\n",
    "      kernel.commit()\n      kernel.lock()\n      return kernel.waitOn(slot, row + (access === Access.Read ? Fifo.WantWriter : Fifo.WantReader))\n",
  ),
  fault(
    "fifo-open-counted-without-a-note",
    Property.EARLY,
    FIFOS,
    "    this.put(fifo, opens, (this.get(fifo, opens) + 1) | 0)\n",
    "    this.kernel.words[rowOf(fifo) + opens] = (this.get(fifo, opens) + 1) | 0\n",
  ),
  fault(
    "fifo-writer-tells-nobody",
    Property.WAITS,
    FIFOS,
    "      if (access & Access.Write) kernel.wakeWaiters(row + Fifo.WantWriter)\n",
    "",
  ),
  fault(
    "fifo-writer-not-counted",
    Property.WAITS,
    FIFOS,
    "    this.put(fifo, opens, (this.get(fifo, opens) + 1) | 0)\n",
    "    if (opens !== Fifo.WriterOpens) this.put(fifo, opens, (this.get(fifo, opens) + 1) | 0)\n",
  ),
  fault(
    "fifo-open-without-a-peer",
    Property.EARLY,
    FIFOS,
    "|| this.hasMet(file)) return 0",
    "|| true) return 0",
  ),
  fault(
    "fifo-writer-gets-the-wrong-error",
    Property.TRY,
    FIFOS,
    "return -ENXIO",
    "return -Errno.INVAL",
  ),
  fault(
    "fifo-with-the-old-name",
    Property.NAME,
    FIFOS,
    "this.get(fifo, Fifo.Inode) === inode",
    "Boolean(this.get(fifo, Fifo.Inode)) === Boolean(inode)",
  ),
  fault(
    "fifo-signal-not-claimed",
    Property.SIGNAL,
    KERNEL,
    "    const due = own || words[home + P.Shared]! & open\n",
    "    const due = 0\n",
  ),
  fault(
    "fifo-read-again-after-the-end",
    Property.READ,
    KERNEL,
    "      if (words[row + I.Writers] === 0) return 0\n",
    "      if (words[row + I.Writers] === 0) return -Errno.AGAIN\n",
  ),
  fault(
    "fifo-write-lost-after-last-reader",
    Property.WRITE,
    KERNEL,
    "    if (words[row + I.Readers] === 0) return -Errno.PIPE\n",
    "    if (words[row + I.Readers] === 0) return length\n",
  ),
  fault(
    "fifo-row-left-behind",
    Property.LEFT,
    FIFOS,
    "    if (this.kernel.words[pipeRow(pipe) + I.State] === 0) this.put(fifo, Fifo.Inode, 0)\n",
    "",
  ),
]
