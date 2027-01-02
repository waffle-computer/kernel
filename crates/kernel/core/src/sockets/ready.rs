//! What a socket says when `poll` or `epoll` asks, see `ready.rs` of this crate.
use super::peers;
use crate::pipes::{has_bytes, has_room, is_over, wait_for_room};
use crate::ready::Lists;
use abi::layout::{Domain, SocketState, SocketType};
use abi::questions::{Ready, Want};
use ground::ids::{PipeId, SocketId};
use ground::lock::Locked;
use ground::tables::sockets::{Shut, Socket};

/// What it is ready for, of what somebody wants.
#[inline(never)]
pub fn readiness(me: Locked, socket: SocketId, want: Want) -> Ready {
    let row = socket.row();
    let reads = Ready::READ.only_if(want.reads());
    let writes = Ready::WRITE.only_if(want.writes());
    let state = row.state().get();
    let shut = row.shut().get();
    let ends = Ready::END.only_if(want.ends());
    if state == Some(SocketState::Listening) {
        let is_deaf = shut.has(Shut::READ);
        return reads
            .only_if(is_deaf || row.first().get().is_some())
            .and(ends.only_if(is_deaf))
            .and(Ready::HANGUP.only_if(is_deaf && shut.has(Shut::WRITE)));
    }
    let error = Ready::ERROR.only_if(row.error().get().is_some());
    let has_come = row.incoming().get().is_some_and(has_bytes);
    if row.kind().is(SocketType::Dgram) {
        return error.and(writes).and(reads.only_if(has_come));
    }
    match state {
        Some(SocketState::New) => return error.and(writes).and(Ready::HANGUP),
        Some(SocketState::Connecting) => return Ready::NOTHING,
        _ => {}
    }
    let is_mute = shut.has(Shut::WRITE);
    let has_ended = shut.has(Shut::READ) || row.incoming().get().is_none_or(is_over);
    error
        .and(writes.only_if(want.writes() && takes_more(me, row, is_mute)))
        .and(reads.only_if(has_ended || has_come))
        .and(ends.only_if(has_ended))
        .and(Ready::HANGUP.only_if(has_ended && is_mute))
}
/// Unix sockets tell of room only as long as there is some, and others also when a write would fail at once.
#[inline(always)]
fn takes_more(me: Locked, row: &Socket, is_mute: bool) -> bool {
    if is_mute && !row.domain().is(Domain::Unix) {
        return true;
    }
    way_out(row).is_none_or(|pipe| has_room(me, pipe))
}
/// The pipe that the other side reads from. One that has shut down still hears of room in it.
#[inline(always)]
fn way_out(row: &Socket) -> Option<PipeId> {
    peers::live(row)?.incoming().get()
}
/// The lists that are woken when that may have changed. One without a pipe has a list of its own.
#[inline(always)]
pub fn lists_of(me: Locked, socket: SocketId, want: Want) -> Lists {
    let row = socket.row();
    let Some(from) = row.incoming().get() else {
        return [Some(row.wait()), None];
    };
    let to = way_out(row).filter(|_| want.writes());
    [
        Some(from.row().read_wait()),
        to.map(|pipe| wait_for_room(me, pipe)),
    ]
}
