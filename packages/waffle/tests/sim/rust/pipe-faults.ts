/** Faults in the pipes of the core in Rust. */
import { ThreadProperty } from "../engine.ts"
import { fault } from "../lock/changes.ts"
import { PipeProperty } from "../parts/pipe/rules.ts"
import { PartProperty } from "../parts/rules.ts"
import { Crate } from "./crates.ts"

const { CALLS, ENDS, LENT, LOCK, PIPES, READS, WRITES } = Crate
const { ANSWERS, BLOCKS, END, LEFT, ORDER, ROOM, TRIES, UNREAD, WAITS, WHOLE } = PipeProperty

export const pipeFaults = [
  fault(
    "block-taken-back-with-bytes-in-it",
    ORDER,
    PIPES,
    "row.block().get().filter(|_| held(row) == 0)",
    "row.block().get()",
  ),
  fault(
    "moved-to-a-block-only-up-to-the-end-of-the-ring",
    ORDER,
    PIPES,
    "        position = position.wrapping_add(count);\n",
    "        position = head;\n",
  ),
  fault(
    "block-taken-without-a-note",
    ROOM,
    PIPES,
    "    me.set(row.block(), Some(block));\n",
    "    row.block().without_lock().put(Some(block));\n",
  ),
  fault(
    "more-room-without-a-note",
    ROOM,
    PIPES,
    "    me.set(row.bytes(), BlockId::BYTES);\n",
    "    row.bytes().without_lock().put(BlockId::BYTES);\n",
  ),
  fault(
    "block-given-back-and-still-used",
    PartProperty.TABLES,
    PIPES,
    "        me.add(global::blocks(), -1);\n        me.set(row.block(), None);\n        me.set(row.bytes(), SMALL_BYTES);\n",
    "        me.add(global::blocks(), -1);\n",
  ),
  fault(
    "no-block-taken-back-from-an-empty-pipe",
    BLOCKS,
    PIPES,
    "        if take_back(me) {\n            free_run(me.quiet(), count, is_for_page)\n        } else {\n            None\n        }\n",
    "            None\n",
  ),
  fault("small-write-goes-in-where-it-fits", WHOLE, PIPES, "if whole { bytes } else { 1 }", "1"),
  fault(
    "reader-called-only-when-there-is-much",
    WAITS,
    PIPES,
    "    me.add_hot(row.head(), count as i32);\n    wake_for(me, row.read_wait(), Ready::READ);\n",
    "    me.add_hot(row.head(), count as i32);\n    let now = held(row);\n    if now >= PIPE_BUF || row.bytes().get() - now < PIPE_BUF {\n        wake_for(me, row.read_wait(), Ready::READ);\n    }\n",
  ),
  fault(
    "writer-called-only-when-all-is-read",
    WAITS,
    PIPES,
    "need != 0 && room < need && room + count >= need",
    "need != 0 && there == count",
  ),
  fault(
    "writers-called-only-when-the-largest-fits",
    WAITS,
    PIPES,
    "need == 0 || least < need",
    "need == 0 || least > need",
  ),
  {
    ...fault(
      "writer-not-called-when-blocks-come-back",
      WAITS,
      PIPES,
      "        told = wake_also(me, row.write_wait(), Ready::WRITE, told);\n",
      "",
    ),
    expectedCause: "a writer sleeps although there is room",
  },
  // The same only where a long write gives back the block that it had on loan in vain.
  {
    ...fault(
      "writer-not-called-after-a-long-write-in-vain",
      WAITS,
      LENT,
      "            free_block(locked, block);\n",
      `            locked.set(block.owner(), None);
            locked.add(ground::tables::global::blocks(), -1);
            if let Some(pipe) = to {
                locked.set(pipe.row().need(), 0);
            }
`,
    ),
    expectedCause: "a writer sleeps although there is room",
  },
  // In the second step of a long read. The first one never waits with bytes in hand.
  fault(
    "reader-waits-until-all-is-there",
    WAITS,
    PIPES,
    "            if is_over {\n                return Ok(0);\n            }\n",
    "            if is_over && row.writers().is(0) {\n                return Ok(0);\n            }\n",
  ),
  fault(
    "write-says-that-all-went-in",
    ANSWERS,
    WRITES,
    "pipes::write(outside, me, fd, staged, step)",
    "pipes::write(outside, me, fd, staged, step).map(|_| staged)",
  ),
  fault(
    "written-although-nobody-reads",
    UNREAD,
    PIPES,
    "        if row.readers().is(0) {\n            return Err(Errno::EPIPE.into());\n        }\n",
    "",
  ),
  fault(
    "nobody-reads-told-while-one-does",
    UNREAD,
    PIPES,
    "        if row.readers().is(0) {\n            return Err(Errno::EPIPE.into());\n        }\n",
    "        if row.readers().get() <= 1 && row.head().get() > 0 {\n            return Err(Errno::EPIPE.into());\n        }\n",
  ),
  fault(
    "writers-not-called-by-the-last-reader",
    WAITS,
    PIPES,
    "    wake_waiters(me, others);\n",
    "    if end == End::Write {\n        wake_waiters(me, others);\n    }\n",
  ),
  fault(
    "end-told-while-bytes-are-left",
    END,
    PIPES,
    "there.min(bytes)",
    "if row.writers().is(0) { 0 } else { there.min(bytes) }",
  ),
  fault(
    "end-told-when-nothing-is-left",
    END,
    PIPES,
    "row.writers().is(0) || step.is_later()",
    "row.writers().is(0) || step.is_later() || !row.tail().is(0)",
  ),
  fault(
    "closed-with-its-block",
    LEFT,
    PIPES,
    "    if let Some(block) = row.block().get() {\n        free_block(me, block);\n    }\n",
    "",
  ),
  fault(
    "wait-noted-after-letting-others-in",
    ThreadProperty.PROGRESS,
    READS,
    "pipes::read(outside, me, fd, bytes, step)",
    "pipes::read(outside, me, fd, bytes, step).map_err(|stop| match stop { Stop::NotYet(_) => Stop::NotYet(crate::waits::wait_alone(me.slot)), other => other })",
  ),
  fault(
    "worker-called-before-its-process",
    ThreadProperty.PROGRESS,
    LOCK,
    `    row.wake().add_one();
    match row.worker().load() {
        Lives::Nowhere => {}
        Lives::Elsewhere(_) => row.wake().notify(u32::MAX),
        Lives::In(worker) if Owner::from(worker) == own => host::woken(slot),
        Lives::In(worker) => {
            let there = worker.row();
            there
                .woken()
                .at(slot.index() / u32::BITS)
                .set_bits(bit_of(slot));
            wake_worker(worker);
        }
    }
`,
    `    match row.worker().load() {
        Lives::In(worker) if Owner::from(worker) != own => wake_worker(worker),
        _ => {}
    }
    row.wake().add_one();
`,
  ),
  // The next six are about calls that do not want to wait.
  fault(
    "reader-that-tries-sleeps",
    TRIES,
    PIPES,
    "wait_if_it_may(locked, me, file, row.read_wait())?",
    "crate::waits::wait_in(locked, me, file, row.read_wait())",
  ),
  fault(
    "writer-that-tries-sleeps",
    TRIES,
    PIPES,
    "wait_if_it_may(locked, me, file, row.write_wait())?",
    "crate::waits::wait_in(locked, me, file, row.write_wait())",
  ),
  fault(
    "long-write-turned-away-where-a-part-fits",
    TRIES,
    PIPES,
    "if whole { bytes } else { 1 }",
    "bytes.min(PIPE_BUF)",
  ),
  fault(
    "last-piece-of-a-long-write-goes-in-as-a-whole",
    TRIES,
    PIPES,
    "room < least",
    "room < least || (bytes <= PIPE_BUF && room < bytes)",
  ),
  fault(
    "reader-that-tries-never-hears-of-the-end",
    TRIES,
    PIPES,
    "row.writers().is(0) || step.is_later()",
    "(row.writers().is(0) && !flags.is_nonblocking()) || step.is_later()",
  ),
  fault(
    "small-write-that-tries-goes-in-where-it-fits",
    WHOLE,
    PIPES,
    "step.is_whole()",
    "step.is_whole() && !file.row().flags().get().is_nonblocking()",
  ),
  // Only this core shows where the bytes are.
  fault(
    "long-read-that-does-not-look-again",
    ORDER,
    PIPES,
    "is_untouched && count <= there",
    "count <= there",
  ),
  fault(
    "long-read-with-its-rest-from-the-wrong-place",
    ORDER,
    PIPES,
    "    stage.put_word(shown::REST, rest.place());\n",
    "    stage.put_word(shown::REST, first.place());\n",
  ),
  // Only this core lends a block to a long write.
  fault(
    "block-given-without-a-second-look",
    ORDER,
    LENT,
    "bytes > 0 && held(pipe.row()) == 0",
    "bytes > 0",
  ),
  fault(
    "block-kept-after-a-write-in-vain",
    LEFT,
    LENT,
    "            free_block(locked, block);\n",
    "",
  ),
  fault("block-given-and-the-old-one-kept", LEFT, LENT, "        free_block(me, old);\n", ""),
  fault(
    "block-given-without-a-note",
    ROOM,
    LENT,
    "    me.set(row.block(), Some(block));\n",
    "    row.block().without_lock().put(Some(block));\n",
  ),
  fault(
    "block-given-and-no-reader-called",
    WAITS,
    LENT,
    "    wake_for(me, row.read_wait(), Ready::READ);\n",
    "",
  ),
  fault(
    "waits-for-an-empty-pipe-and-asks-for-no-room",
    WAITS,
    LENT,
    "            ask_for_room(locked, pipe.row(), PIPE_BUF);\n",
    "",
  ),
  // Only this core moves an empty pipe on to where its ring begins.
  fault(
    "begins-anew-with-bytes-in-it",
    ORDER,
    PIPES,
    "was_empty && count == STAGE_BYTES",
    "count == STAGE_BYTES",
  ),
  fault("begins-anew-with-one-end", ORDER, PIPES, "    me.set(row.head(), start);\n", ""),
  fault(
    "begins-anew-without-a-note",
    ORDER,
    PIPES,
    "    me.set(row.tail(), start);\n",
    "    row.tail().without_lock().put(start);\n",
  ),
  // Only the look at each answer finds these three.
  fault(
    "end-left-to-typescript",
    ThreadProperty.NO_ERROR,
    ENDS,
    "        leave(locked, me.slot, Status::from_number(status), now);\n",
    "        return Err(Refusal::NotHere);\n",
  ),
  fault(
    "close-left-to-typescript",
    ThreadProperty.NO_ERROR,
    CALLS,
    "files::close(&mut outside, me, fd)",
    "Err::<bool, _>(Refusal::NotHere)",
  ),
  // The page would have to say the name first.
  fault(
    "close-waits-for-a-name-of-the-page",
    ThreadProperty.NO_ERROR,
    CALLS,
    "files::close(&mut outside, me, fd)",
    "Err::<bool, _>(Refusal::FromPage)",
  ),
  // The part beside a program would go on as if the pipe had places.
  fault(
    "pipe-taken-for-a-file",
    ThreadProperty.NO_ERROR,
    READS,
    "        me.area().rest().put(NO_FILE);\n",
    "",
  ),
]
