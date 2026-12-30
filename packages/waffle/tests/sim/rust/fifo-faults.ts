import { fault } from "../lock/changes.ts"
import { FifoProperty as Property } from "../parts/fifo/properties.ts"
import { Crate } from "./crates.ts"

const { FIFOS, MASKS, PIPES } = Crate

export const fifoFaults = [
  // A reader looks before it has the lock. A writer can come and go before the reader joins the list.
  fault(
    "fifo-asleep-after-a-visit",
    Property.WAITS,
    FIFOS,
    "begin(caller)",
    `{
        let (me, mut outside) = begin(caller);
        if let Some(file) = me.thread.uses().get() {
            let row = file.row();
            let flags = row.flags().get();
            if !flags.may_write() && !flags.is_nonblocking() && !has_met(row) {
                let list = row.fifo().get().row().want_writer();
                return lock::with(&mut outside, me.worker, |locked| {
                    Err::<u32, Stop>(Stop::NotYet(wait_on(locked, me.slot, list)))
                }).into();
            }
        }
        (me, outside)
    }`,
  ),
  fault(
    "fifo-open-counted-without-a-note",
    Property.EARLY,
    FIFOS,
    "        me.set(\n            fifo.reader_opens(),\n            fifo.reader_opens().get().wrapping_add(1),\n        );\n",
    "        fifo.reader_opens().without_lock().put(fifo.reader_opens().get().wrapping_add(1));\n",
  ),
  fault(
    "fifo-writer-tells-nobody",
    Property.WAITS,
    FIFOS,
    "        wake_waiters(me, fifo.want_writer());\n",
    "",
  ),
  fault(
    "fifo-writer-not-counted",
    Property.WAITS,
    FIFOS,
    "fifo.writer_opens().get().wrapping_add(1)",
    "fifo.writer_opens().get()",
  ),
  fault(
    "fifo-open-without-a-peer",
    Property.EARLY,
    FIFOS,
    "flags.is_nonblocking() || has_met(row)",
    "true",
  ),
  fault(
    "fifo-writer-gets-the-wrong-error",
    Property.TRY,
    FIFOS,
    "return Err(Errno::ENXIO);",
    "return Err(Errno::EINVAL);",
  ),
  fault(
    "fifo-with-the-old-name",
    Property.NAME,
    FIFOS,
    "fifo.row().inode().is(Some(inode))",
    "!fifo.row().inode().is(None)",
  ),
  fault(
    "fifo-signal-not-claimed",
    Property.SIGNAL,
    MASKS,
    "Ok::<_, Refusal>(claim(locked, me))",
    "Ok::<_, Refusal>(None::<Claimed>)",
  ),
  fault(
    "fifo-read-again-after-the-end",
    Property.READ,
    PIPES,
    "            if is_over {\n                return Ok(0);\n            }\n",
    "            if is_over {\n                return Err(Errno::EAGAIN.into());\n            }\n",
  ),
  fault(
    "fifo-write-lost-after-last-reader",
    Property.WRITE,
    PIPES,
    "        if row.readers().is(0) {\n            return Err(Errno::EPIPE.into());\n        }\n",
    "        if row.readers().is(0) {\n            return Ok(bytes);\n        }\n",
  ),
  fault(
    "fifo-row-left-behind",
    Property.LEFT,
    FIFOS,
    "        me.set(fifo.row().inode(), None);\n",
    "",
  ),
]
