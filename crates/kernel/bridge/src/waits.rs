//! The calls that can wait. The kernel never does: it answers that a call cannot go on yet, and the call is made again when the
//! program was woken. [`Tries`] is all that a call has to know for that. It is on the program's own stack, which the engine puts
//! aside with everything else while the program waits.
//!
//! ```ignore
//! let mut tries = Tries::new(Handled::Restarts);
//! let heard = tries.until_over(|how| kernel::listen(caller(), fd, how));
//! // What the program is told goes into its memory here.
//! tries.over();
//! ```
use crate::turns::caller;
use crate::{Here, host, once_free};
use abi::layout::step;
pub use abi::times::Handled;
use abi::{Failure, RefusalOf, Reply, Seen, StopOf};

mod kernel {
    use abi::Answer;
    use abi::times::{Milliseconds, Moment};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn let_go(caller: u32) -> Answer;
        pub safe fn file_over(caller: u32);
        pub safe fn look_at(caller: u32) -> Moment;
        pub safe fn limit(caller: u32) -> Milliseconds;
    }
}

/// What a try came to.
pub enum Tried {
    Done(u32),
    /// Nothing yet, and what kept it is over by now. The same try has to be made again.
    Again,
    Failed(Failure),
    /// The import that was there before has to make this call.
    NotHere,
}

/// The tries of one call.
#[derive(Clone, Copy)]
pub struct Tries {
    /// What the next one says about itself, in the bits of `layout::step`.
    how: u32,
    handled: Handled,
    is_for_child: bool,
    /// When the call stops waiting, on the clock of `host::now`.
    until: f64,
    /// Whether the kernel has told a limit, which is in `until` since then.
    is_limited: bool,
    /// How often it has waited for the disk.
    loads: u32,
    /// What there is to do when the call is over, in the bits of `left`.
    left: u32,
}
/// What a call may leave behind when it is over.
mod left {
    /// The open file that its thread keeps for it.
    pub const FILE: u32 = 1;
    /// Its question to the disk.
    pub const QUESTION: u32 = 2;
    /// A signal handler is due, or the program has to stop or to leave.
    pub const CALLED: u32 = 4;
}
impl Tries {
    #[inline(always)]
    pub fn new(handled: Handled) -> Tries {
        Tries {
            how: 0,
            handled,
            is_for_child: false,
            until: f64::INFINITY,
            is_limited: false,
            loads: 0,
            left: 0,
        }
    }
    /// The call waits no longer than until then, on the clock of `host::now`.
    #[inline(always)]
    pub fn until(self, until: f64) -> Tries {
        Tries {
            how: self.how | late(until),
            until,
            ..self
        }
    }
    /// It waits for a child of the program, so its Worker begins nothing else before that ends.
    #[inline(always)]
    pub fn for_child(self) -> Tries {
        Tries {
            is_for_child: true,
            ..self
        }
    }
    /// Every try also says this, in the bits of `layout::step`.
    #[inline(always)]
    pub fn saying(self, bits: u32) -> Tries {
        let keeps = if bits & step::MORE != 0 {
            left::FILE
        } else {
            0
        };
        Tries {
            how: self.how | bits,
            left: self.left | keeps,
            ..self
        }
    }
    /// The call has done a part. It ends with that now instead of waiting, and when a handler has run.
    #[inline(always)]
    pub fn has_done_a_part(&mut self) {
        self.how |= step::LATER;
        self.handled = Handled::Ends;
    }

    /// What the next try says about itself.
    #[inline(always)]
    pub fn how(&self) -> u32 {
        self.how
    }
    /// What the kernel has answered. When the call cannot go on, this waits until it may.
    #[inline(always)]
    pub fn after(&mut self, reply: Reply) -> Tried {
        let called = if reply.is_called() { left::CALLED } else { 0 };
        self.left = self.left & !left::CALLED | called;
        let (seen, until) = match reply.result() {
            Ok(value) => return Tried::Done(value),
            Err(StopOf::NotYet(seen)) => (seen, self.until),
            Err(StopOf::FromDisk(seen)) => {
                if !self.may_load() {
                    return Tried::NotHere;
                }
                (seen, self.until)
            }
            Err(StopOf::LookAt(seen)) => (seen, sooner(self.until)),
            Err(stop @ (StopOf::Limited(seen) | StopOf::LimitedOnce(seen))) => {
                if let StopOf::LimitedOnce(_) = stop {
                    self.handled = Handled::Ends;
                }
                (seen, self.limited())
            }
            Err(StopOf::Refused(RefusalOf::Busy)) => {
                host::wait_for_lock();
                return Tried::Again;
            }
            Err(StopOf::Refused(RefusalOf::NotHere)) => return Tried::NotHere,
            Err(StopOf::Refused(RefusalOf::Errno(failure))) => return Tried::Failed(failure),
        };
        self.wait(seen, until)
    }
    #[inline(always)]
    fn wait(&mut self, seen: Seen, until: f64) -> Tried {
        self.how |= step::AGAIN;
        self.left |= left::FILE;
        match host::wait(seen, until, self.is_for_child, self.handled) {
            Ok(()) => {
                self.how |= late(self.until);
                Tried::Again
            }
            Err(failure) => Tried::Failed(failure),
        }
    }
    /// Whether the call may wait for the disk once more.
    #[inline(always)]
    fn may_load(&mut self) -> bool {
        /// A call asks the disk this often. More means that its pages push each other out of memory.
        const MOST_LOADS: u32 = 32;
        if self.loads == MOST_LOADS {
            return false;
        }
        self.loads += 1;
        self.left |= left::QUESTION;
        true
    }
    /// When a call with a limit gives up. The limit begins with its first wait, and later ones find it here.
    #[inline(always)]
    fn limited(&mut self) -> f64 {
        self.until = end_of_limit(self.until, self.is_limited);
        self.is_limited = true;
        self.until
    }
    /// Makes a call of one step until it is over. When it is not for here after all, the import that was there before begins anew.
    #[inline(always)]
    pub fn until_over(&mut self, mut make: impl FnMut(u32) -> Reply) -> Here<u32> {
        loop {
            match self.after(make(self.how())) {
                Tried::Done(value) => return Some(Ok(value)),
                Tried::Again => {}
                Tried::Failed(failure) => return Some(Err(failure)),
                Tried::NotHere => {
                    self.let_go();
                    return None;
                }
            }
        }
    }

    /// The call is over, and everything that the program is told is in its memory. This lets go of what the call kept, and then
    /// runs the signal handlers that are due. It does not return to a program that has to leave.
    #[inline(always)]
    pub fn over(self) {
        if self.left != 0 {
            clear_up(self.left);
        }
    }
    /// The open file, and the question to the disk.
    #[inline(always)]
    pub fn let_go(self) {
        clear_up(self.left & !left::CALLED);
    }
    /// The import that was there before goes on with a call that has moved so many bytes, in the open file of `fd` that this one
    /// has kept. A call that has not begun leaves nothing to it.
    #[inline(always)]
    pub fn hand_over(self, bytes: u32, fd: i32) {
        if self.how & (step::LATER | step::AGAIN) == 0 {
            return self.let_go();
        }
        clear_up(self.left & left::QUESTION);
        host::progress(bytes, fd);
    }
}

// Not inlined, because every call that can wait has all of the above in it.

/// Whether a call that waits until then is late by now, in the bits of `layout::step`. Time goes by while a call waits, so it asks
/// after that, and not before every try.
#[inline(never)]
fn late(until: f64) -> u32 {
    // Without an end nobody has to look at the clock.
    if until < f64::INFINITY && host::now() >= until {
        step::LATE
    } else {
        0
    }
}

/// The moment when the kernel wants to look again, on the clock of `host::now`, or `until` if that is sooner.
#[inline(never)]
fn sooner(until: f64) -> f64 {
    until.min(kernel::look_at(caller()).0 - host::origin())
}
/// When a limit is over that begins now, on the same clock.
#[inline(never)]
fn end_of_limit(until: f64, is_limited: bool) -> f64 {
    if is_limited {
        return until;
    }
    until.min(host::now() + kernel::limit(caller()).0)
}
#[inline(never)]
fn clear_up(what: u32) {
    if what & left::QUESTION != 0 {
        kernel::file_over(caller());
    }
    if what & left::FILE != 0 && once_free(|| kernel::let_go(caller())).is_none() {
        host::let_go();
    }
    if what & left::CALLED != 0 {
        host::run_handlers();
    }
}
