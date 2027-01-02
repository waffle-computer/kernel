//! A message can be the only holder of its own receiver. Start at files with a holder outside
//! the queues. A listener also owns each connection that has yet to be accepted.
use super::passing::{discard, unix_socket};
use abi::layout::{Place, SocketState, area};
use ground::Cut;
use ground::ids::{FileId, SocketId};
use ground::lock::Locked;
use ground::tables::area::Area;
use ground::tables::passing::PassedId;
use ground::tables::sockets::Network;

// Each bit in 'groups' says which word of the pending set has work. Removing a socket
// before following its links makes it safe to add more work to that very word.
const _: () = assert!(area::SOCKET_MASK_WORDS == u32::BITS);
const _: () = assert!(SocketId::MOST == area::SOCKET_MASK_WORDS * u32::BITS);

#[inline(always)]
fn bit(id: SocketId) -> u32 {
    1 << (id.index() % u32::BITS)
}

#[inline(always)]
fn reach(area: &Area, id: SocketId) -> u32 {
    let group = id.index() / u32::BITS;
    let reached = area.reached().at(group);
    if reached.get() & bit(id) != 0 {
        return 0;
    }
    reached.put(reached.get() | bit(id));
    let pending = area.pending().at(group);
    pending.put(pending.get() | bit(id));
    1 << group
}

/// Both sets begin empty here, whatever is in them: a search that was cut off leaves its own behind, and nobody clears those of a
/// Worker that is lost.
fn roots(area: &Area) -> u32 {
    for word in area.reached() {
        word.put(0);
    }
    for word in area.pending() {
        word.put(0);
    }
    let mut groups = 0;
    for file in FileId::first(FileId::MOST) {
        let Some(socket) = unix_socket(file) else {
            continue;
        };
        if file.row().refs().get() > socket.row().in_flight().get() {
            groups |= reach(area, socket);
        }
    }
    groups
}

fn follow(area: &Area, socket: SocketId) -> u32 {
    let row = socket.row();
    let mut groups = 0;
    let mut waiting = row.first().get();
    for _ in 0..SocketId::MOST {
        let Some(child) = waiting else { break };
        groups |= reach(area, child);
        waiting = child.row().next().get();
    }
    let mut next = row.first_passed().get();
    for _ in 0..PassedId::MOST {
        let Some(id) = next else { break };
        if let Some(other) = unix_socket(id.file(Place::QueuedRowWithoutFile)) {
            groups |= reach(area, other);
        }
        next = id.row().next().get();
    }
    groups
}

/// Until the sweep only this Worker's scratch has changed. A cut during the sweep
/// restores SearchDue and all queues together.
#[inline(never)]
pub fn collect(me: Locked) {
    let area = me.worker().area();
    let mut groups = roots(area);
    for _ in 0..SocketId::MOST {
        if groups == 0 {
            break;
        }
        let group = groups.trailing_zeros();
        let pending = area.pending().at(group);
        let bits = pending.get();
        let id = SocketId::at(group * u32::BITS + bits.trailing_zeros());
        pending.put(bits & (bits - 1));
        if pending.get() == 0 {
            groups &= groups - 1;
        }
        groups |= follow(area, id);
    }
    for socket in SocketId::first(SocketId::MOST) {
        let reached = area.reached().at(socket.index() / u32::BITS);
        if reached.get() & bit(socket) == 0 && !socket.row().state().is(SocketState::Free) {
            discard(me, socket.row());
        }
    }
    me.set(Network::search_due(), false);
    me.savepoint();
}
