//! File calls on bytes that programs have mapped. Such bytes are in a buffer of their own, the home of a part of the file, and not in
//! the pages of the kernel. The kernel makes the call only while this Worker is the one that uses the part, and JavaScript then
//! copies between the stage and the home. So a call goes like this:
//!
//! 1. The kernel says `Needs`, and has changed nothing.
//! 2. JavaScript takes the part, if it can without waiting.
//! 3. The same call is made once more. It looks at the file anew, and says what to copy.
//! 4. JavaScript copies that and gives the part back, whatever the kernel has answered.
//!
//! Nothing waits between 2 and 4, and the program's memory is left alone there. When the part is in use the call waits as for the disk,
//! and is made again from its start.
use crate::host;
use crate::onward::Led;
use crate::program::Path;
use crate::turns::caller;
use abi::layout::{answer, step};
use abi::{Answer, Reply};
use core::cell::Cell;

/// What JavaScript copies for the call: from the home onto the stage, or from there into the home.
#[derive(Clone, Copy)]
pub enum Way {
    Out = 0,
    In = 1,
}
/// Parts have numbers from 1 on. `host::file_need` says this when the disk has to bring something.
pub const NO_PART: u32 = 0;
/// And this, when `mapping_resize` has to get the length of the file ready first. See `resizes`.
pub const GAP: u32 = u32::MAX;
/// Beside `Needs`, in the place of a part: the thread keeps the open file from now on, and the call is made again at once.
const KEEPS_FILE: u32 = GAP - 1;
/// What `host::file_take` says beside errnos.
pub const HELD: i32 = 0;
pub const IN_USE: i32 = -1;
pub const NEEDS: Answer = Answer::from_number(answer::NEEDS);

/// What a call that did not get its bytes has to do before it is made again.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Lack {
    /// The disk has to bring something.
    Disk,
    /// See [`KEEPS_FILE`].
    File,
    /// Somebody else uses this part, or its home isn't here yet.
    Part(u32),
}
impl Lack {
    /// Of a reply that says `Needs`.
    #[inline(always)]
    pub fn of(reply: Reply) -> Lack {
        match reply.words().1 {
            NO_PART => Lack::Disk,
            KEEPS_FILE => Lack::File,
            part => Lack::Part(part),
        }
    }
}
/// Whether the call is not over because it needs something. The first comparison is the one that every call makes afterwards, so one
/// that is over pays nothing for this.
#[inline(always)]
pub fn needs(answer: Answer) -> bool {
    answer.number() < answer::DONE && answer.number() == answer::NEEDS
}
/// Whether the call has to wait for a part.
#[inline(always)]
pub fn waits_for_part(reply: Reply) -> bool {
    needs(reply.words().0) && matches!(Lack::of(reply), Lack::Part(_))
}

/// Whether the write has a gap in front of it that [`resizes::write`](crate::resizes::write) has to get ready.
#[inline(always)]
pub fn has_gap(reply: Reply) -> bool {
    needs(reply.words().0) && reply.words().1 == GAP
}

/// Makes a step that reads. `how` is what it says about itself, also when it is made again: the thread keeps the open file by then.
/// The answer is for `Tries::after`, which waits when the part is in use.
#[inline(always)]
pub fn reading(how: u32, call: impl FnMut() -> Reply) -> Reply {
    through(Way::Out, how, call)
}
/// The same for one that changes the file.
#[inline(always)]
pub fn changing(how: u32, call: impl FnMut() -> Reply) -> Reply {
    through(Way::In, how, call)
}
/// `call` stands here once. Where a closure is called twice, the compiler makes a function of it, and what that borrows needs a stack.
#[inline(always)]
fn through(way: Way, how: u32, mut call: impl FnMut() -> Reply) -> Reply {
    let mut part = NO_PART;
    loop {
        let reply = call();
        if part != NO_PART {
            end(part, reply.words().0, way);
        }
        if !needs(reply.words().0) {
            return reply;
        }
        let turn = begin(how, part);
        if turn.words().0.number() != answer::DONE {
            return turn;
        }
        part = turn.words().1;
    }
}
/// The last try needs something. Done with the part that this Worker has now, or what the call has to wait for. `before` is the one
/// it had for that try.
///
/// A call that has not begun is made again first. By then its [`Tries`](crate::waits::Tries) know that the thread keeps the open file,
/// and let go of it in the end.
#[cold]
#[inline(never)]
fn begin(how: u32, before: u32) -> Reply {
    let part = needed();
    if part == NO_PART {
        return Reply::with(NEEDS, NO_PART);
    }
    if how & (step::AGAIN | step::LATER) == 0 {
        return Reply::with(NEEDS, KEEPS_FILE);
    }
    if part == GAP {
        return Reply::with(NEEDS, GAP);
    }
    match take(part, before) {
        HELD => Reply::with(Answer::DONE, part),
        IN_USE => Reply::with(NEEDS, part),
        errno => Reply::with(Answer::from_number(-errno), 0),
    }
}
/// The part that a path has come to behind a folder of the computer, see [`changing_at`]. For all rounds of `onward::through`.
pub struct Reached(Cell<u32>);
impl Reached {
    #[inline(always)]
    pub fn nothing() -> Reached {
        Reached(Cell::new(NO_PART))
    }
    /// Takes it, if nobody has to wait for that. Otherwise the call says once more that it needs it.
    #[inline(always)]
    fn take(&self) -> u32 {
        let part = self.0.get();
        if part != NO_PART && take(part, NO_PART) == HELD {
            part
        } else {
            NO_PART
        }
    }
}
/// Makes a call that changes a file which it finds by a path. When the part is in use the answer is still `Needs`, and
/// `Starts::find_to_change` waits. The path goes where the kernel looks for it before each try: a walk may have written over what was
/// left of it.
///
/// So a path that goes on behind a folder of the computer does that for one try only. The next one begins with the whole path, and
/// stops at the folder. `reached` tells the one after that, which goes on behind the folder again, which part it needs. Otherwise
/// each round would only find that out.
#[inline(always)]
pub fn changing_at(
    led: &mut Led,
    reached: &Reached,
    path: Path,
    call: impl Fn(Path) -> Answer,
) -> Answer {
    let is_led = led.leads_first();
    let mut sent = led.first(path);
    let mut part = if is_led { reached.take() } else { NO_PART };
    loop {
        let answer = call(sent);
        if part != NO_PART {
            end(part, answer, Way::In);
        }
        if !needs(answer) {
            return answer;
        }
        let before = part;
        part = needed();
        if part == NO_PART {
            return answer;
        }
        reached.0.set(part);
        // The program's memory is left alone once this has the part.
        sent = led.first(path);
        match take(part, before) {
            HELD => {}
            IN_USE => return NEEDS,
            errno => return Answer::from_number(-errno),
        }
    }
}
/// The part that the last call needs, [`GAP`] or [`NO_PART`].
#[inline(always)]
pub fn needed() -> u32 {
    host::file_need(caller())
}
/// Takes the part, if nobody has to wait for that. [`HELD`], [`IN_USE`] or an errno. `before` is the one that the last try had: a call
/// that needs it once more waits for its home.
#[inline(always)]
pub fn take(part: u32, before: u32) -> i32 {
    if part == before {
        IN_USE
    } else {
        host::file_take(caller(), part)
    }
}
/// Waits until the part may be free and its home is here. It takes nothing, and the call is made again. No signal ends it, as on Linux.
/// The errno, or 0.
#[inline(always)]
pub fn errno_of_waiting(part: u32) -> i32 {
    host::file_wait(caller(), part)
}
#[inline(always)]
pub fn end(part: u32, answer: Answer, way: Way) {
    host::file_finish(caller(), part, answer.number(), way as i32);
}
