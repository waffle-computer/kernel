//! One host promise can wait for room or input many times. Only the small synchronous step
//! below reenters Wasm after a wake. The guest stays asleep and owns the rest of its list.
use super::{Stream, kernel, publish, put_down};
use crate::messages;
use crate::program::{Pieces, Span};
use crate::waits::{Tries, late};
use crate::{host, turns};
use abi::layout::{kernel as limits, step};
use abi::{Reply, Seen, StopOf};

#[inline(always)]
fn waiting(reply: Reply) -> Option<Seen> {
    match reply.result() {
        Err(StopOf::NotYet(seen) | StopOf::Limited(seen) | StopOf::LimitedOnce(seen)) => Some(seen),
        _ => None,
    }
}

/// Only a call that has already moved data has a stable direction and ends at any handled signal.
/// A short suffix can usually finish at the first wake. Leave it on the ordinary wait path.
/// None means the caller should handle the reply. Otherwise say whether the whole call is over.
#[inline(always)]
pub(super) fn continue_in_host(
    tries: &mut Tries,
    stream: Stream,
    pieces: &mut Pieces,
    done: &mut u32,
    left: u32,
    reply: Reply,
) -> Option<bool> {
    if *done == 0 || left <= limits::BLOCK_BYTES as u32 {
        return None;
    }
    let seen = waiting(reply)?;
    let part = pieces.remaining(left);
    if part.bytes() <= limits::BLOCK_BYTES as u32 || !host::may_sleep() {
        return None;
    }
    tries.spend(*done);
    let (moved, interrupted) = tries.transfer(seen, reply, stream.fd, part, stream.is_socket);
    *done += moved;
    pieces.skip(moved);
    if moved < part.bytes() && tries.how() & step::ALL != 0 {
        // If another reader won during the copy, fall back to a consuming read.
        tries.over_the_stage();
    }
    Some(interrupted || moved == left)
}

/// The promise has woken. The address and length come from the saved span, never from a
/// fresh read of the guest's list. A negative result is the complement of the number
/// moved before the next sleep. Otherwise the outer call takes over at that offset.
#[unsafe(no_mangle)]
pub extern "C" fn resume_transfer(
    fd: i32,
    at: u32,
    bytes: u32,
    how: u32,
    socket: bool,
    until: f64,
    before: u32,
) -> i32 {
    let Some(part) = Span::of(at, bytes) else {
        return 0;
    };
    let mut pieces = Pieces::one(part);
    let mut brought = Span::NONE;
    let how = how | late(until);
    let reading = how & step::ALL != 0;
    let mut done = 0;
    while done < bytes {
        let left = bytes - done;
        let reply = if reading {
            messages::peek(turns::caller(), fd, left, how, 0)
        } else {
            // The last few bytes may fit on the stage but still need one last wake.
            kernel::take_block(turns::caller(), fd, left, how, socket)
        };
        if let Some(seen) = waiting(reply) {
            host::wait_again(seen, until);
            return !(done as i32);
        }
        let Ok(count) = reply.result() else { break };
        if count == 0 {
            break;
        }
        let moved = if reading {
            put_down(Some(fd), &mut pieces, &mut brought, count, how)
        } else {
            publish(fd, &mut pieces, count)
        };
        let Some(n) = moved else { break };
        turns::spend_between(before + done, before + done + n);
        done += n;
        if done < bytes && turns::is_used_up_by(0) && host::renew() {
            return !(done as i32);
        }
    }
    done as i32
}
