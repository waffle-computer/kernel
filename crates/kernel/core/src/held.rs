//! The open file of a call that needs several steps. Another thread of the process may close the descriptor between two of them,
//! and put another file there. So the thread keeps the file for the time of the call, as `fdget` does on Linux. TypeScript has
//! the same two words for it, and the end of a thread lets go of both.
use crate::calls::{AT_CWD, Caller, begin};
use crate::cuts;
use crate::ends::drop_use;
use crate::locks;
use crate::waits;
use abi::layout::kernel::NONE;
use abi::layout::{Errno, step};
use abi::{Answer, Refusal};
use ground::ids::FileId;
use ground::lock::{self, Locked};
use ground::tables::files::{Descriptor, WaitSite};
use ground::tables::processes::Process;
use ground::tables::terminals::AtTerminal;

/// Which try or step of a call this is, in the bits of `layout::step`.
#[derive(Clone, Copy)]
pub struct Step(pub u32);
/// Beside those bits, and never from outside: a write had too little room, so this step makes only the first part of it.
const IS_PART: u32 = 1 << 31;
const _: () = assert!(step::DISK < IS_PART);
impl Step {
    #[inline(always)]
    pub fn of_a_part(self) -> Step {
        Step(self.0 | IS_PART)
    }
    #[inline(always)]
    pub fn part_bit(self) -> u32 {
        self.0 & IS_PART
    }
    #[inline(always)]
    pub fn is_later(self) -> bool {
        self.0 & step::LATER != 0
    }
    /// The call has begun already, so the file that its thread keeps is its own.
    #[inline(always)]
    pub fn goes_on(self) -> bool {
        self.0 & (step::LATER | step::AGAIN) != 0
    }
    /// The call has waited before this step.
    #[inline(always)]
    pub fn is_again(self) -> bool {
        self.0 & step::AGAIN != 0
    }
    #[inline(always)]
    pub fn has_more(self) -> bool {
        self.0 & step::MORE != 0
    }
    /// The time of the call is over. When it cannot be done now, it says so and does not wait.
    #[inline(always)]
    pub fn is_late(self) -> bool {
        self.0 & step::LATE != 0
    }
    /// It takes a signal for a handler.
    #[inline(always)]
    pub fn handles(self) -> bool {
        self.0 & step::HANDLES != 0
    }
    /// The first piece of what it writes is as long as a number.
    #[inline(always)]
    pub fn has_number(self) -> bool {
        self.0 & step::SPLIT == 0
    }
    /// What it reads stays there for the next call.
    #[inline(always)]
    pub fn is_peek(self) -> bool {
        self.0 & step::PEEK != 0
    }
    /// It waits until it has everything, also when it has moved some already.
    #[inline(always)]
    pub fn wants_all(self) -> bool {
        self.0 & step::ALL != 0
    }
    /// The caller copies a long read by itself, see `pipes::show`.
    #[inline(always)]
    pub fn is_in_place(self) -> bool {
        self.0 & step::IN_PLACE != 0
    }
    /// Its bytes have to go out together.
    #[inline(always)]
    pub fn is_whole(self) -> bool {
        self.0 & step::WHOLE != 0
    }
}

/// What `fd` stands for, or for a call that goes on what it stood for when that began. A handler that ran meanwhile has let go of
/// the file, and then the descriptor counts again. `EBADF` when nothing is open there.
///
/// A call that begins has none yet. Each lets go of its file before it comes back, also when a handler jumps out of it, and a
/// program whose call broke down in any other way ends.
#[inline(always)]
pub fn opened(me: Caller, fd: i32, step: Step) -> Result<FileId, Refusal> {
    let kept = if step.goes_on() {
        me.thread.uses().get()
    } else {
        None
    };
    kept.or_else(|| me.descriptor(fd).map(Descriptor::file))
        .ok_or(Errno::EBADF.into())
}
/// A step that may not be the last keeps the file.
#[inline(always)]
pub fn keep(locked: Locked, me: Caller, file: FileId, step: Step) {
    if step.has_more() {
        hold(locked, me, file);
    }
}
/// The thread keeps the open file of its call until `let_go`, if there is anybody who could close it. Also when a step has moved less
/// than it was asked for and the call wants the rest: that is for the same file, however short the call is.
#[inline(always)]
pub fn hold(locked: Locked, me: Caller, file: FileId) {
    if me.has_threads() {
        hold_always(locked, me.thread, file);
    }
}
/// The same without other threads too. An `open` that may fail with its descriptor finds by this what it has put there, see
/// `undone_opens`. A function of its own, because every call that may wait or go on has it, and most are over in one step.
#[inline(never)]
pub fn hold_always(locked: Locked, thread: &Process, file: FileId) {
    if thread.uses().is(None) {
        locked.set_hot(thread.uses(), Some(file));
        locked.add_hot(file.row().refs(), 1);
    }
}

/// A call with paths has found that it has to wait for the disk or the page, and has changed nothing yet. The thread keeps the
/// directories where its two paths start, or the one, from now until `let_go`: it finds them at `start::KEPT` and
/// `start::KEPT_TOO` when it is made again. Meanwhile another thread may go to another directory, or put another file at a
/// descriptor. Without other threads it keeps no more than it does already. The answer is 0 when that is nothing.
#[unsafe(no_mangle)]
pub extern "C" fn keep_starts(caller: u32, from: i32, to: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let asked = [(me.thread.uses(), from), (me.thread.uses_too(), to)];
    if !me.has_threads() {
        // The other thread may have ended since this one began to wait, and may have gone elsewhere before. Something else may be in
        // the place that nobody has asked for.
        let has_kept = asked
            .iter()
            .all(|&(word, start)| start == NONE || !word.is(None));
        return Ok::<_, Refusal>(has_kept).into();
    }
    lock::with(&mut outside, me.worker, |locked| {
        for (word, start) in asked {
            // The numbers below that are no program's.
            let file = me.directory(start).filter(|_| start >= AT_CWD);
            if let Some(file) = file.filter(|_| word.is(None)) {
                locked.set(word, Some(file));
                locked.add_hot(file.row().refs(), 1);
            }
        }
        Ok::<_, Refusal>(true)
    })
    .into()
}
/// An `open` has something to keep for the rest of its call. Steps look for that in the first place, so what the call has kept there
/// until now goes to the second.
#[inline(always)]
pub fn make_way(locked: Locked, me: Caller) {
    if let Some(start) = me.thread.uses().get() {
        locked.set(me.thread.uses(), None);
        locked.set(me.thread.uses_too(), Some(start));
    }
}

/// The call is over, or a handler runs in the middle of it. It keeps up to two files, and one with pages
/// that a resize has charged. That of a `truncate` which has cut a part stays until that call is over.
#[unsafe(no_mangle)]
pub extern "C" fn let_go(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    if me.thread.cuts().get().charged().is_some()
        && let Err(refusal) = cuts::drop_charged(caller)
    {
        return Err::<(), _>(refusal).into();
    }
    let kept = [me.thread.uses(), me.thread.uses_too()];
    let is_used = kept.iter().any(|word| !word.is(None));
    let has_note = !me.slot.lock_wait().waiter().is(None);
    if !is_used
        && !has_note
        && me.thread.at_terminal().is(AtTerminal::Nothing)
        && me.thread.wait_list().is(WaitSite::NONE)
    {
        return Answer::DONE;
    }
    lock::with_hot(&mut outside, me.worker, |locked| {
        waits::end_call(locked, me.slot);
        if has_note {
            locks::stop_waiting(locked, me.slot);
        }
        for word in kept {
            drop_use(locked, me.thread, word);
        }
        Ok(())
    })
    .into()
}
