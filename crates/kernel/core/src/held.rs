//! The open file of a call that needs several steps. Another thread of the process may close the descriptor between two of them,
//! and put another file there. So the thread keeps the file for the time of the call, as `fdget` does on Linux. TypeScript has
//! the same two words for it, and the end of a thread lets go of both.
use crate::calls::{Caller, begin};
use crate::ends::{can_drop, drop_use};
use crate::locks;
use abi::layout::kernel::NONE;
use abi::layout::step;
use abi::{Answer, Refusal};
use ground::ids::FileId;
use ground::lock::{self, Locked, Outside};
use ground::tables::files::Descriptor;
use ground::tables::processes::Process;
use ground::word::{OrZero, Word};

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
    fn goes_on(self) -> bool {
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
    /// Its bytes have to go out together.
    #[inline(always)]
    pub fn is_whole(self) -> bool {
        self.0 & step::WHOLE != 0
    }
}

/// What `fd` stands for, or for a call that goes on what it stood for when that began. A handler that ran meanwhile has let go of
/// the file, and then the descriptor counts again.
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
        .ok_or(Refusal::NotHere)
}
/// A step that may not be the last keeps the file.
#[inline(always)]
pub fn keep(locked: Locked, me: Caller, file: FileId, step: Step) {
    if step.has_more() {
        hold(locked, me, file);
    }
}
/// The thread keeps the open file of its call until `let_go`, if there is anybody who could close it.
#[inline(always)]
pub fn hold(locked: Locked, me: Caller, file: FileId) {
    if me.has_threads() && me.thread.uses().is(None) {
        locked.set_hot(me.thread.uses(), Some(file));
        locked.add_hot(file.row().refs(), 1);
    }
}

/// Where the thread keeps the directory in which a path begins, or the second path of the call. An `open` has one path and keeps in
/// the other word what it opens.
#[inline(always)]
fn start_of(thread: &Process, is_second: bool) -> &Word<OrZero<FileId>> {
    if is_second {
        thread.uses()
    } else {
        thread.uses_too()
    }
}
/// The directory in which a path of this call has begun, when it has waited since then. The thread that has left it meanwhile may
/// have ended too, so this doesn't ask whether there is another one.
#[inline(always)]
pub fn start(me: Caller, is_second: bool) -> Option<FileId> {
    start_of(me.thread, is_second).get()
}
/// The call is going to wait and begins once more after that, in the same directories. Until now it has changed nothing, so it is
/// as if it began here. Without another thread nobody leaves them meanwhile.
#[inline(always)]
pub fn keep_starts(
    outside: &mut Outside,
    me: Caller,
    first: i32,
    second: i32,
) -> Result<(), Refusal> {
    if !me.has_threads() {
        return Ok(());
    }
    lock::with(outside, me.worker, |locked| {
        keep_start(locked, me, start_of(me.thread, false), first);
        keep_start(locked, me, start_of(me.thread, true), second);
        Ok(())
    })
}
#[inline(always)]
fn keep_start(locked: Locked, me: Caller, kept: &Word<OrZero<FileId>>, directory: i32) {
    if kept.is(None)
        && let Some(file) = me.directory(directory)
    {
        locked.set(kept, Some(file));
        locked.add(file.row().refs(), 1);
    }
}
/// The call needs them no longer. `second` is where its second path begins, or `NONE`. `NOT_HERE` as in [`let_go`].
#[unsafe(no_mangle)]
pub extern "C" fn leave_starts(caller: u32, second: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let first = start_of(me.thread, false);
    let other = (second != NONE).then_some(start_of(me.thread, true));
    if first.is(None) && other.is_none_or(|other| other.is(None)) {
        return Answer::DONE;
    }
    lock::with(&mut outside, me.worker, |locked| {
        let kept = [Some(first), other];
        let is_possible = kept
            .iter()
            .flatten()
            .all(|word| can_drop(locked.quiet(), word.get()));
        if !is_possible {
            return Err(Refusal::NotHere);
        }
        for word in kept.into_iter().flatten() {
            drop_use(locked, me.thread, word);
        }
        Ok(())
    })
    .into()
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
