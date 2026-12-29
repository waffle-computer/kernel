//! Local TCP clients that found the accept queue full. The listener owns a second queue of reserved children.
//! A client keeps the same pipes and wait lists when it moves into the accept queue, even after its caller has left.
use super::connections::enqueue;
use super::{connected, end};
use abi::layout::{Errno, SocketState};
use ground::ids::SocketId;
use ground::lock::Locked;
use ground::tables::sockets::Socket;

/// The child has no descriptor and cannot yet be accepted. Only the two closes and admission remove it.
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
        let client = row.peer().get().ok_or(Errno::ECONNABORTED)?;
        let next = row.next().get();
        me.set(listener.pending_first(), next);
        if next.is_none() {
            me.set(listener.pending_last(), None);
        }
        me.set(row.next(), None);
        enqueue(me, listener, child);
        let own = client.row();
        me.set(own.pending_on(), None);
        me.set(own.connector(), None);
        connected(me, own);
    }
    Ok(())
}

/// Last reference to the client. Remove its child from this listener before either socket can be reused.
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
        me.set(there.peer(), None);
        me.set(client.peer(), None);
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
