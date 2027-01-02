//! A peer's name outlives its pipes. Only the last socket naming it can give its row back.
use abi::layout::SocketState;
use ground::ids::SocketId;
use ground::lock::Locked;
use ground::tables::processes::Process;
use ground::tables::sockets::Socket;

#[inline(always)]
pub fn follow(me: Locked, row: &Socket, peer: SocketId) {
    me.set(row.peer(), Some(peer));
    me.add(peer.row().peers(), 1);
}

/// A retained name never gives access to the former peer's pipes.
#[inline(always)]
pub fn live(row: &Socket) -> Option<&'static Socket> {
    let other = row.peer().get()?.row();
    (!other.state().is(SocketState::Gone)).then_some(other)
}

#[inline(never)]
pub fn leave(me: Locked, row: &Socket) -> Option<&'static Socket> {
    let other = row.peer().get()?.row();
    me.set(row.peer(), None);
    me.add(other.peers(), -1);
    if !other.state().is(SocketState::Gone) {
        return Some(other);
    }
    if other.peers().is(0) {
        me.set(other.state(), SocketState::Free);
    }
    None
}

#[inline(always)]
pub fn retire(me: Locked, row: &Socket) {
    let state = if row.peers().is(0) {
        SocketState::Free
    } else {
        SocketState::Gone
    };
    me.set(row.state(), state);
}

/// SO_PEERCRED records the process at listen, connect or socketpair, even if it later exits.
#[inline(never)]
pub fn remember(me: Locked, row: &Socket, maker: &Process) {
    me.set(row.peer_pid(), maker.pid().get());
    me.set(row.peer_image(), maker.executed().get());
    me.set(row.peer_user(), maker.uid().get());
    me.set(row.peer_group(), maker.gid().get());
}

#[inline(always)]
pub fn from_listener(me: Locked, row: &Socket, listener: &Socket) {
    me.set(row.peer_pid(), listener.peer_pid().get());
    me.set(row.peer_image(), listener.peer_image().get());
    me.set(row.peer_user(), listener.peer_user().get());
    me.set(row.peer_group(), listener.peer_group().get());
}
