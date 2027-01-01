/** Faults in the sockets of the core in Rust. */
import type { SuiteMutant } from "../engine.ts"
import { fault } from "../lock/changes.ts"
import { SocketProperty } from "../parts/socket/properties.ts"
import { Crate } from "./crates.ts"

const { BURIAL, CONNECTIONS, FILES, LENT, PENDING, PIPES, SOCKETS, STREAMS } = Crate
const { ACCEPTED, ANSWERS, BYTES, LEFT, OPEN, WAITS } = SocketProperty

export const socketFaults: readonly SuiteMutant[] = [
  // Nobody calls those who wait.
  fault(
    "accepted-and-nobody-told-of-the-room",
    WAITS,
    CONNECTIONS,
    "        if was_full {\n            wake_waiters(locked, row.wait());\n        }\n",
    "",
  ),
  fault(
    "connected-and-nobody-told",
    WAITS,
    CONNECTIONS,
    "        wake_for(me, there.wait(), Ready::READ);\n",
    "",
  ),
  fault(
    "queue-is-longer-and-nobody-told",
    WAITS,
    CONNECTIONS,
    "        if was_full {\n            wake_waiters(me, row.wait());\n        }\n",
    "",
  ),
  fault(
    "listener-closed-and-nobody-told",
    WAITS,
    SOCKETS,
    "    wake_waiters(me, row.wait());\n    end(me, row, false);\n",
    "    end(me, row, false);\n",
  ),
  fault(
    "listener-at-a-name-shut-down-and-nobody-told",
    WAITS,
    SOCKETS,
    "        me.set(row.shut(), row.shut().get().and(how));\n        wake_waiters(me, row.wait());\n",
    "        me.set(row.shut(), row.shut().get().and(how));\n",
  ),
  fault(
    "listener-at-a-port-shut-down-and-nobody-told",
    WAITS,
    SOCKETS,
    "        tell_listeners(me, row);\n        wake_waiters(me, row.wait());\n",
    "        tell_listeners(me, row);\n",
  ),
  fault(
    "nobody-reads-any-more-and-the-writer-not-told",
    WAITS,
    SOCKETS,
    "    if let Some(pipe) = row.outgoing().get() {\n        wake_waiters(me, pipe.row().write_wait());\n    }\n",
    "",
  ),
  // The pipe is right then, and only its reader sleeps on.
  fault(
    "sends-no-more-and-the-reader-not-told",
    WAITS,
    SOCKETS,
    "        me.set(row.outgoing(), None);\n        close_end(me, pipe, End::Write);\n",
    "        me.set(row.outgoing(), None);\n        if pipe.row().readers().is(0) {\n            close_end(me, pipe, End::Write);\n        } else {\n            me.add(pipe.row().writers(), -1);\n        }\n",
  ),
  // A socket with `O_NONBLOCK` waits all the same.
  fault(
    "waits-although-it-may-not",
    WAITS,
    SOCKETS,
    "wait_if_it_may(me, caller, file, list)",
    "Ok::<abi::Seen, Errno>(crate::waits::wait_in(me, caller, file, list))",
  ),
  // The queue of a listener.
  fault(
    "one-less-finds-room-than-on-linux",
    WAITS,
    CONNECTIONS,
    "(backlog as u32).min(SocketId::MOST) + 1",
    "(backlog as u32).min(SocketId::MOST).max(1)",
  ),
  fault(
    "accepted-twice",
    ACCEPTED,
    CONNECTIONS,
    "        let next = first.row().next().get();\n",
    "        let next = first.row().next().get().or(Some(first));\n",
  ),
  fault(
    "third-one-forgets-the-second",
    ACCEPTED,
    CONNECTIONS,
    "    me.set(listener.last(), Some(child));\n",
    "    if listener.last().is(None) {\n        me.set(listener.last(), Some(child));\n    }\n",
  ),
  fault(
    "longer-queue-admits-nobody",
    WAITS,
    CONNECTIONS,
    "            pending::admit(me, row)?;\n",
    "",
  ),
  fault(
    "reserved-without-a-note",
    ANSWERS,
    PENDING,
    "    me.set(place, Some(child));\n",
    "    place.without_lock().put(Some(child));\n",
  ),
  fault(
    "admitted-without-a-note",
    WAITS,
    PENDING,
    "        me.set(listener.pending_first(), next);\n",
    "        listener.pending_first().without_lock().put(next);\n",
  ),
  fault(
    "queued-without-a-note",
    WAITS,
    CONNECTIONS,
    "    me.add(listener.queued(), 1);\n",
    "    listener.queued().without_lock().put(listener.queued().get() + 1);\n",
  ),
  fault(
    "out-of-the-queue-without-a-note",
    WAITS,
    CONNECTIONS,
    "        locked.set(row.first(), next);\n",
    "        row.first().without_lock().put(next);\n",
  ),
  // What becomes of those that nobody has accepted.
  fault(
    "connections-stay-when-their-listener-is-closed",
    LEFT,
    SOCKETS,
    "0..SocketId::MOST",
    "0..0",
  ),
  fault(
    "never-accepted-and-not-reset",
    ANSWERS,
    SOCKETS,
    "end(me, connection.row(), true)",
    "end(me, connection.row(), false)",
  ),
  fault(
    "connected-to-a-listener-that-was-shut-down",
    ACCEPTED,
    CONNECTIONS,
    "row.state().is(SocketState::Listening) && !row.shut().get().has(Shut::READ)",
    "row.shut().get().has(Shut::READ) || row.state().is(SocketState::Listening)",
  ),
  fault(
    "refused-and-not-as-new",
    ANSWERS,
    PENDING,
    "    me.set(row.state(), SocketState::New);\n",
    "",
  ),
  // Errors.
  fault("error-told-twice", ANSWERS, SOCKETS, "    me.set(socket.error(), None);\n", ""),
  fault(
    "error-told-before-the-bytes",
    ANSWERS,
    STREAMS,
    "        let there = held(pipe.row());\n",
    "        let there = held(pipe.row()) * u32::from(socket.error().get().is_none());\n",
  ),
  fault(
    "closed-with-unread-bytes-and-not-reset",
    ANSWERS,
    SOCKETS,
    "held(pipe.row()) > 0",
    "held(pipe.row()) == u32::MAX",
  ),
  fault(
    "writes-on-to-nobody",
    ANSWERS,
    STREAMS,
    "    me.set(socket.shut(), Shut::BOTH);\n    me.set(socket.error(), Some(Errno::EPIPE));\n",
    "",
  ),
  // Here both sides have ended, or one only reads no more.
  fault(
    "shut-down-although-both-sides-have-ended",
    ANSWERS,
    SOCKETS,
    "row.state().is(SocketState::Connected) && !is_over(row)",
    "row.state().is(SocketState::Connected)",
  ),
  fault(
    "bytes-lost-because-nobody-reads-now",
    ANSWERS,
    STREAMS,
    "to.is_some_and(|pipe| pipe.row().readers().is(0))",
    "to.is_some_and(|pipe| pipe.row().readers().is(0) || !is_unix && socket.peer().get().is_some_and(|peer| peer.row().shut().get().has(Shut::READ)))",
  ),
  // Bytes, files and rows.
  fault(
    "reads-what-it-has-sent-itself",
    BYTES,
    STREAMS,
    "    let pipe = socket.incoming().get();\n",
    "    let pipe = socket.outgoing().get();\n",
  ),
  fault(
    "closed-and-the-descriptor-stays",
    OPEN,
    FILES,
    "            dropped.go(change.notes()).put(place, None);\n",
    "            dropped.go(change.notes());\n",
  ),
  // It is the listener, or nobody else would have it.
  fault(
    "close-refused-while-somebody-else-has-it",
    OPEN,
    FILES,
    "place.get().ok_or(Errno::EBADF)?.file()",
    "place.get().filter(|it| it.file().row().refs().get() <= 1).ok_or(Errno::EBADF)?.file()",
  ),
  fault(
    "last-close-of-a-listener-does-nothing",
    OPEN,
    FILES,
    "        put_descriptor(locked, process, descriptor(place), next);\n",
    "        let is_listener = descriptor(place).get().is_some_and(|it| {\n            let row = it.file().row();\n            row.kind().is(abi::layout::FileKind::Socket) && row.socket().get().row().state().is(abi::layout::SocketState::Listening)\n        });\n        if !is_listener {\n            put_descriptor(locked, process, descriptor(place), next);\n        }\n",
  ),
  // Nothing is lost here, but whoever reads or writes hears a smaller number than on Linux.
  fault(
    "leaves-the-last-byte-behind",
    BYTES,
    STREAMS,
    "take_out(locked, me, pipe, there, bytes, step)",
    "take_out(locked, me, pipe, there, bytes.min(there.max(2) - 1), step)",
  ),
  fault(
    "reads-half-of-a-step-at-most",
    BYTES,
    STREAMS,
    "read_within(locked, me, fd, bytes, step, from)",
    "read_within(locked, me, fd, bytes.min(PIPE_BUF), step, from)",
  ),
  fault(
    "writes-half-of-a-step-at-most",
    BYTES,
    STREAMS,
    "bytes.min(STAGE_BYTES)",
    "bytes.min(PIPE_BUF)",
  ),
  // A long write through a block of its own.
  fault(
    "long-write-through-a-block-in-halves",
    BYTES,
    LENT,
    "    bytes.min(BlockId::BYTES)\n",
    "    bytes.min(PIPE_BUF)\n",
  ),
  fault(
    "long-write-to-somebody-who-reads-no-more",
    BYTES,
    STREAMS,
    "socket.outgoing().get().filter(|_| may_send)",
    "socket.outgoing().get()",
  ),
  fault(
    "long-write-to-nobody",
    BYTES,
    LENT,
    "pipe.filter(|pipe| !pipe.row().readers().is(0))",
    "pipe",
  ),
  // The bytes then go over the stage, so nothing is lost but the shorter way.
  fault(
    "block-refused-that-is-not-full",
    BYTES,
    LENT,
    "bytes > 0 && held(pipe.row()) == 0",
    "bytes >= BlockId::BYTES && held(pipe.row()) == 0",
  ),
  fault(
    "given-block-stays-with-its-writer",
    LEFT,
    LENT,
    "    me.set(block.owner(), Some(pipe.into()));\n",
    "",
  ),
  fault(
    "waits-for-an-empty-connection-and-asks-for-no-room",
    WAITS,
    LENT,
    "wait_for_room(locked, me, file, step, pipe, PIPE_BUF)",
    "wait_for_room(locked, me, file, step, pipe, 0)",
  ),
  fault(
    "block-of-a-lost-writer-stays",
    LEFT,
    BURIAL,
    "hand_over(locked, BlockOwner::from(gone), None, 0, 0)",
    "()",
  ),
  fault("used-pipe-with-the-bytes-of-others", BYTES, PIPES, "    new.clear(notes.quiet());\n", ""),
  // What is written down for the undo is then that somebody had it already.
  fault(
    "pipe-taken-before-that-is-noted",
    LEFT,
    PIPES,
    "    new.clear(notes.quiet());\n",
    "    new.clear(notes.quiet());\n    pipe.row().is_used().without_lock().put(true);\n",
  ),
  fault(
    "both-ways-through-one-pipe",
    BYTES,
    CONNECTIONS,
    "        connect_to(me, child, socket, forth, back, Some(self.me.process));\n",
    "        connect_to(me, child, socket, back, back, Some(self.me.process));\n",
  ),
  fault(
    "queue-forgotten-without-a-note",
    WAITS,
    SOCKETS,
    "        me.set(row.first(), None);\n",
    "        row.first().without_lock().put(None);\n",
  ),
  fault(
    "bytes-gone-without-a-note",
    BYTES,
    PIPES,
    "    me.add_hot(row.tail(), count as i32);\n",
    "    row.tail().without_lock().put(row.tail().get().wrapping_add(count));\n",
  ),
  fault(
    "connect-that-fails-keeps-its-socket",
    LEFT,
    CONNECTIONS,
    "        let forth = new_pipe_within(me).ok_or(Errno::ENFILE)?;\n",
    "        let forth = Some(me.savepoint()).and_then(|()| new_pipe_within(me)).ok_or(Errno::ENFILE)?;\n",
  ),
  fault(
    "row-stays-after-the-close",
    LEFT,
    SOCKETS,
    "    me.set(row.state(), SocketState::Free);\n",
    "",
  ),
  fault(
    "closed-and-the-other-side-hears-no-end",
    WAITS,
    SOCKETS,
    "    if let Some(pipe) = row.outgoing().get() {\n        close_end(me, pipe, End::Write);\n    }\n",
    "",
  ),
]
