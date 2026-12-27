//! What became of a child, as `waitid`, `signalfd` and `sigtimedwait` tell it.
use crate::layout::{ChildCode, child_status, signal};

/// What a status says about a child, and the signal or the number that goes with it.
#[inline(always)]
pub fn became(status: i32) -> (ChildCode, i32) {
    const SIGNAL: i32 = 127;
    let value = status >> 8 & 0xff;
    match (status, status & SIGNAL) {
        (child_status::CONTINUED, _) => (ChildCode::Continued, signal::CONT),
        (child_status::SENT, _) => (ChildCode::Sent, 0),
        (_, child_status::STOPPED) => (ChildCode::Stopped, value),
        (_, 0) => (ChildCode::Exited, value),
        (_, signal) => (ChildCode::Killed, signal),
    }
}
