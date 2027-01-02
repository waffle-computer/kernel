//! Local TCP clients that found the accept queue full. The listener owns a second queue of reserved children.
//! A client keeps the same pipes and wait lists when it moves into the accept queue, even after its caller has left.
use super::connections::enqueue;
use super::peers;
use super::{connected, end};
use crate::pipes::{End, close_end};
use crate::signals::rows_in_use;
use crate::waits::wake_waiters;
use abi::layout::{Errno, SocketState};
use ground::ids::{SocketId, WatchId};
use ground::lock::Locked;
use ground::tables::events::Link;
use ground::tables::files::{WaitList, WaitSite};
use ground::tables::sockets::{Marks, Shut, Socket};

/// The child has no descriptor and cannot yet be accepted. It leaves on cancellation, refusal or admission.
#[inline(always)]
pub fn reserve(me: Locked, listener: SocketId, child: SocketId, client: &Socket) {
    let row = listener.row();
    let place = match row.pending_last().get() {
        Some(last) => last.row().next(),
        None => row.pending_first(),
    };
    me.set(place, Some(child));
    me.set(row.pending_last(), Some(child));
    me.set(client.pending_on(), Some(listener));
    me.set(client.state(), SocketState::Connecting);
}

/// One place opened by accept, or possibly several by listen. The caller wakes the listener.
#[inline(never)]
pub fn admit(me: Locked, listener: &Socket) -> Result<(), Errno> {
    for _ in 0..SocketId::MOST {
        let Some(child) = listener.pending_first().get() else {
            break;
        };
        if listener.queued().get() >= listener.backlog().get() {
            break;
        }
        let row = child.row();
        let client = peers::live(row).ok_or(Errno::ECONNABORTED)?;
        let next = row.next().get();
        me.set(listener.pending_first(), next);
        if next.is_none() {
            me.set(listener.pending_last(), None);
        }
        me.set(row.next(), None);
        enqueue(me, listener, child);
        me.set(client.pending_on(), None);
        connected(me, client);
    }
    Ok(())
}

/// Last reference or shutdown of the client. Remove its child from this listener before either socket can be reused.
#[inline(never)]
pub fn cancel(me: Locked, client: &Socket, listener: SocketId) {
    let row = listener.row();
    let mut link = row.pending_first();
    let mut previous = None;
    for _ in 0..SocketId::MOST {
        let Some(child) = link.get() else {
            return;
        };
        let there = child.row();
        if !client.peer().is(Some(child)) {
            link = there.next();
            previous = Some(child);
            continue;
        }
        me.set(link, there.next().get());
        if row.pending_last().is(Some(child)) {
            me.set(row.pending_last(), previous);
        }
        peers::leave(me, there);
        peers::leave(me, client);
        end(me, there, false);
        return;
    }
}

/// Last close or read shutdown of a listener. A later listener at this port cannot inherit these clients.
#[inline(never)]
pub fn refuse(me: Locked, row: &Socket) {
    let mut next = row.pending_first().get();
    me.set(row.pending_first(), None);
    me.set(row.pending_last(), None);
    for _ in 0..SocketId::MOST {
        let Some(child) = next else {
            return;
        };
        next = child.row().next().get();
        end(me, child.row(), true);
    }
}

/// The set of tagged wait sites is the attempt. Invalidate it before the socket
/// can start another one, or when the first waiter collects a failure. There is
/// no wrapping sequence number, and each thread belongs to at most one set.
#[inline(never)]
pub fn retire(me: Locked, socket: SocketId) {
    let calls = socket.row().connectors();
    if calls.is(0) {
        return;
    }
    for slot in rows_in_use(me.quiet()) {
        let site = slot.row().wait_list();
        if site.get().connecting() == Some(socket) {
            me.set(site, WaitSite::DISCONNECTED);
        }
    }
    me.set(calls, 0);
}

/// A reset may come even after a sibling has observed success. A clean FIN
/// leaves the send direction open. Reading SO_ERROR changes neither outcome.
#[inline(always)]
pub fn failed(row: &Socket) -> bool {
    row.state().is(SocketState::New)
        || row.state().is(SocketState::Refused)
        || peers::live(row).is_none() && row.shut().is(Shut::BOTH)
}

#[inline(never)]
pub fn take_failure(me: Locked, socket: SocketId) -> Errno {
    let row = socket.row();
    let error = row.error().get().unwrap_or(Errno::ECONNABORTED);
    retire(me, socket);
    me.set(row.error(), None);
    if !row.state().is(SocketState::New) {
        disconnect(me, row);
    }
    me.savepoint();
    error
}

/// Disconnect immediately. The failure still belongs to the current callers
/// until one takes it or another attempt supersedes it.
#[inline(always)]
pub fn shutdown(me: Locked, row: &Socket, listener: SocketId) {
    cancel(me, row, listener);
    me.set(row.pending_on(), None);
    me.set(row.error(), Some(Errno::ECONNRESET));
    disconnect(me, row);
}

#[inline(never)]
fn disconnect(me: Locked, row: &Socket) {
    let (from, to) = (row.incoming().get(), row.outgoing().get());
    let marks = row.marks().get();
    if marks.has(Marks::FRESH) {
        me.set(row.marks(), marks.without(Marks::FRESH));
    }
    me.set(row.shut(), Shut::NONE);
    me.set(row.incoming(), None);
    me.set(row.outgoing(), None);
    // The other side may have closed first. Its row must not outlast this attempt.
    peers::leave(me, row);
    me.set(row.peer_port(), 0);
    me.set(row.name_length(), 0);
    me.set(row.state(), SocketState::New);
    if let Some(pipe) = from {
        return_watches(me, pipe.row().read_wait(), row.wait());
        close_end(me, pipe, End::Read);
    }
    if let Some(pipe) = to {
        close_end(me, pipe, End::Write);
    }
    wake_waiters(me, row.wait());
}

/// The input pipe's entire read list belongs to this socket, including the
/// write-only watches. Transfer the chain intact and drop its optional write
/// links. At most three undo entries per watch, even when all 2048 are used.
#[inline(never)]
fn return_watches(me: Locked, from: &WaitList, to: &WaitList) {
    let mut next = from.watch.get();
    if next.is_none() {
        return;
    }
    me.set(&from.watch, None);
    me.set(&to.watch, next);
    for _ in 0..WatchId::MOST {
        let Some(watch) = next else {
            break;
        };
        let [read, write] = watch.row().links();
        next = read.after.get();
        me.set(read.list(), Link::name_of(&to.watch));
        if let Some(head) = write.first() {
            if head.is(Some(watch)) {
                me.set(head, None);
            }
            me.set(write.list(), 0);
        }
    }
}
