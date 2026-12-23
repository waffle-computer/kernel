//! The open file of a call that needs several steps. Another thread of the process may close the descriptor between two of them,
//! and put another file there. So the thread keeps the file for the time of the call, as `fdget` does on Linux. TypeScript has
//! the same two words for it, and the end of a thread lets go of both.
use crate::calls::Caller;
use crate::ends::{can_drop, drop_file};
use abi::Answer;
use abi::layout::{file, kernel, proc, step};
use ground::lock::{Held, Locked};
use ground::rows::*;
use ground::table::*;

/// An open file, and what it was opened for. A descriptor that is not open leads to a row that is of no kind.
#[derive(Clone, Copy)]
pub struct Opened {
    pub row: At,
    pub flags: i32,
    number: i32,
}
/// What `fd` stands for, or for a later step of a call what it stood for at the first.
#[inline(always)]
pub fn opened(me: Caller, fd: i32, how: u32) -> Opened {
    let kept = if how & step::LATER != 0 {
        get(me.thread + proc::USES)
    } else {
        0
    };
    let word = if kept != 0 { kept } else { me.descriptor(fd) };
    let number = (word & kernel::FD_FILE) - 1;
    if number < 0 {
        return Opened {
            row: 0,
            flags: kernel::FILE_PATH_ONLY,
            number,
        };
    }
    let row = file_row(number);
    Opened {
        row,
        flags: get(row + file::FLAGS),
        number,
    }
}
impl Opened {
    /// The first step of several keeps the file, if there is anybody who could close it. See `has_leftover` for one that is there.
    #[inline(always)]
    pub fn keep(self, locked: Locked, me: Caller, how: u32) {
        if !is_first(how) || !me.has_threads() {
            return;
        }
        locked.set(me.thread + proc::USES, self.number + 1);
        locked.add(self.row + file::REFS, 1);
    }
}

#[inline(always)]
fn is_first(how: u32) -> bool {
    how & (step::MORE | step::LATER) == step::MORE
}
/// Whether an earlier call of the thread has left a file behind, because an exception or a handler that jumped away ended it.
/// The first step of a call must not go on in that one. It answers `NOT_HERE`, and the call lets go of the file.
#[inline(always)]
pub fn has_leftover(me: Caller, how: u32) -> bool {
    is_first(how) && get(me.thread + proc::USES) != 0
}

/// The call is over. `NOT_HERE` when nobody else has the file any more and its end is for TypeScript.
#[unsafe(no_mangle)]
pub extern "C" fn let_go(caller: u32) -> Answer {
    let me = Caller::of(caller);
    let kept = get(me.thread + proc::USES);
    if kept == 0 {
        return Answer::DONE;
    }
    let Some(held) = Held::take(me.worker) else {
        return Answer::BUSY;
    };
    if !can_drop(kept) {
        held.give_up();
        return Answer::NOT_HERE;
    }
    held.changes().set(me.thread + proc::USES, 0);
    drop_file(held.changes(), kept - 1);
    held.finish();
    Answer::DONE
}
