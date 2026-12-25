//! The open file of a call that needs several steps. Another thread of the process may close the descriptor between two of them,
//! and put another file there. So the thread keeps the file for the time of the call, as `fdget` does on Linux. TypeScript has
//! the same two words for it, and the end of a thread lets go of both.
use crate::calls::{Caller, begin};
use crate::ends::{can_drop, drop_use};
use crate::locks;
use abi::layout::step;
use abi::{Answer, Refusal};
use ground::ids::FileId;
use ground::lock::{self, Locked};
use ground::tables::files::Descriptor;

/// Which try or step of a call this is, in the bits of `layout::step`.
#[derive(Clone, Copy)]
pub struct Step(pub u32);
impl Step {
    #[inline(always)]
    pub fn is_later(self) -> bool {
        self.0 & step::LATER != 0
    }
    /// The call has begun already, so the file that its thread keeps is its own.
    #[inline(always)]
    pub fn goes_on(self) -> bool {
        self.0 & (step::LATER | step::AGAIN) != 0
    }
    #[inline(always)]
    fn has_more(self) -> bool {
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
/// the file, and then the descriptor counts again.
///
/// An exception or a handler that jumped away may have ended an earlier call of the thread, and then its file is still kept. A
/// call that begins must not take that for its own. So this answers `NotHere` to it, and the file is let go of. It is for every
/// kind of file, because a call that goes on looks at what is kept before it knows the kind.
#[inline(always)]
pub fn opened(me: Caller, fd: i32, step: Step) -> Result<FileId, Refusal> {
    let kept = me.thread.uses().get();
    if kept.is_some() && !step.goes_on() {
        return Err(Refusal::NotHere);
    }
    kept.or_else(|| me.descriptor(fd).map(Descriptor::file))
        .ok_or(Refusal::NotHere)
}
/// A step that may not be the last keeps the file.
#[inline(always)]
pub fn keep(locked: Locked, me: Caller, file: FileId, step: Step) {
    if step.has_more() {
        hold(locked, me, file);
    }
}
/// The thread keeps the open file of its call until `let_go`, if there is anybody who could close it. `opened` has looked that it
/// keeps none of another call.
#[inline(always)]
pub fn hold(locked: Locked, me: Caller, file: FileId) {
    if me.has_threads() && me.thread.uses().is(None) {
        locked.set_hot(me.thread.uses(), Some(file));
        locked.add_hot(file.row().refs(), 1);
    }
}

/// The call is over. Rust keeps one file for a call, and one that TypeScript makes may have a second. `NOT_HERE` when nobody else has
/// one of them any more and its end is for TypeScript.
#[unsafe(no_mangle)]
pub extern "C" fn let_go(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let kept = [me.thread.uses(), me.thread.uses_too()];
    let has_note = !me.slot.lock_wait().waiter().is(None);
    if !has_note && kept.iter().all(|word| word.is(None)) {
        return Answer::DONE;
    }
    lock::with_hot(&mut outside, me.worker, |locked| {
        if has_note {
            locks::stop_waiting(locked, me.slot);
            // This stays, whoever has to do the rest.
            locked.savepoint();
        }
        if !kept.iter().all(|word| can_drop(locked.quiet(), word.get())) {
            return Err(Refusal::NotHere);
        }
        for word in kept {
            drop_use(locked, me.thread, word);
        }
        Ok(())
    })
    .into()
}
