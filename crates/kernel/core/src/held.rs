//! The open file of a call that needs several steps. Another thread of the process may close the descriptor between two of them,
//! and put another file there. So the thread keeps the file for the time of the call, as `fdget` does on Linux. TypeScript has
//! the same two words for it, and the end of a thread lets go of both.
use crate::calls::{Caller, begin};
use crate::ends::{can_drop, drop_file};
use abi::layout::step;
use abi::{Answer, Refusal};
use ground::ids::FileId;
use ground::lock::{self, Locked};
use ground::tables::files::Descriptor;

/// Which step of a call this is, in the bits of `layout::step`.
#[derive(Clone, Copy)]
pub struct Step(pub u32);
impl Step {
    #[inline(always)]
    pub fn is_later(self) -> bool {
        self.0 & step::LATER != 0
    }
    #[inline(always)]
    pub fn is_of_several(self) -> bool {
        self.0 & (step::MORE | step::LATER) != 0
    }
    #[inline(always)]
    fn is_first_of_several(self) -> bool {
        self.0 & (step::MORE | step::LATER) == step::MORE
    }
    /// Its bytes have to go out together.
    #[inline(always)]
    pub fn is_whole(self) -> bool {
        self.0 & step::WHOLE != 0
    }
}

/// What `fd` stands for, or for a later step of a call what it stood for at the first.
///
/// An exception or a handler that jumped away may have ended an earlier call of the thread, and then its file is still kept. The
/// first step of several must not go on in that one. So this answers `NotHere` to it, and the bridge lets go of the file. It is
/// for every kind of file, because the later steps look at what is kept before they know the kind.
#[inline(always)]
pub fn opened(me: Caller, fd: i32, step: Step) -> Result<FileId, Refusal> {
    let kept = me.thread.uses().get();
    if step.is_first_of_several() && kept.is_some() {
        return Err(Refusal::NotHere);
    }
    kept.filter(|_| step.is_later())
        .or_else(|| me.descriptor(fd).map(Descriptor::file))
        .ok_or(Refusal::NotHere)
}
/// The first step of several keeps the file, if there is anybody who could close it. `opened` has looked that none is kept yet.
#[inline(always)]
pub fn keep(locked: Locked, me: Caller, file: FileId, step: Step) {
    if step.is_first_of_several() && me.has_threads() {
        locked.set(me.thread.uses(), Some(file));
        locked.add(file.row().refs(), 1);
    }
}

/// The call is over. `NOT_HERE` when nobody else has the file any more and its end is for TypeScript.
#[unsafe(no_mangle)]
pub extern "C" fn let_go(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let Some(kept) = me.thread.uses().get() else {
        return Answer::DONE;
    };
    lock::with(&mut outside, me.worker, |locked| {
        if !can_drop(locked.quiet(), Some(kept)) {
            return Err(Refusal::NotHere);
        }
        locked.set(me.thread.uses(), None);
        drop_file(locked, kept);
        Ok(())
    })
    .into()
}
