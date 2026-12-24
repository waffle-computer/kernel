//! The calls that can wait. The kernel never does: it answers that a call cannot go on yet, and the call is made again when the
//! program was woken. [`Tries`] is all that a call has to know for that. It is on the program's own stack, which the engine puts
//! aside with everything else while the program waits.
//!
//! ```ignore
//! let tries = Tries::new(Handled::Restarts);
//! let heard = tries.until_over(|how| kernel::listen(caller(), fd, how))?;
//! ```
use crate::turns::{self, caller};
use crate::{Here, host, once_free};
use abi::layout::{Errno, step};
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
        pub safe fn left_at(caller: u32) -> f64;
        pub safe fn go_on_from(caller: u32, position: f64);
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

/// The tries of one call. When they go, the call lets go of what it has kept.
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
    /// So many bytes of those that it has moved are paid for, see `turns::spend`.
    paid: u32,
}
/// What a call may leave behind when it is over.
mod left {
    /// The open file that its thread keeps for it.
    pub const FILE: u32 = 1;
    /// Its question to the disk.
    pub const QUESTION: u32 = 2;
}
impl Drop for Tries {
    #[inline(always)]
    fn drop(&mut self) {
        self.let_go();
    }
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
            paid: 0,
        }
    }
    /// The call waits no longer than until then, on the clock of `host::now`.
    #[inline(always)]
    pub fn until(mut self, until: f64) -> Tries {
        self.how |= late(until);
        self.until = until;
        self
    }
    /// It waits for a child of the program, so its Worker begins nothing else before that ends.
    #[inline(always)]
    pub fn for_child(mut self) -> Tries {
        self.is_for_child = true;
        self
    }
    /// Every try also says this, in the bits of `layout::step`.
    #[inline(always)]
    pub fn saying(mut self, bits: u32) -> Tries {
        self.how |= bits;
        if bits & step::MORE != 0 {
            self.left |= left::FILE;
        }
        self
    }
    /// The call has moved so many bytes by now and goes on, and they are its answer when a handler has run. A read also ends with
    /// them where it would wait. A write waits until everything is out. When it is the turn of others they run first.
    #[inline(always)]
    pub fn has_done_a_part(&mut self, bytes: u32) {
        self.how |= step::LATER;
        self.handled = Handled::Ends;
        if turns::is_used_up_by(bytes - self.paid) {
            self.paid = bytes;
            give_way();
        }
    }
    /// The call has moved so many bytes in all, and doesn't move more here.
    #[inline(always)]
    pub fn spend(&mut self, bytes: u32) {
        turns::spend(bytes - self.paid);
        self.paid = bytes;
    }

    /// What the next try says about itself.
    #[inline(always)]
    pub fn how(&self) -> u32 {
        self.how
    }
    /// What the kernel has answered. When the call cannot go on, this waits until it may.
    #[inline(always)]
    pub fn after(&mut self, reply: Reply) -> Tried {
        let (seen, until) = match reply.result() {
            Ok(value) => return Tried::Done(value),
            Err(StopOf::Refused(RefusalOf::NotHere)) => return Tried::NotHere,
            Err(StopOf::Refused(RefusalOf::Errno(failure))) => return Tried::Failed(failure),
            // Everything below waits, for the lock too.
            Err(_) if self.ends_here() => return Tried::Failed(Errno::EINTR.into()),
            Err(StopOf::NotYet(seen)) => (seen, self.until),
            Err(StopOf::FromDisk(seen)) if self.may_load() => {
                return self.wait_for_disk(seen);
            }
            Err(StopOf::FromDisk(_)) => return Tried::NotHere,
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
        };
        self.wait(seen, until, self.handled)
    }
    /// The page may not sleep, and a wait there ends the call without an answer. One that has done a part answers that instead, or
    /// the page would do the part again.
    #[inline(always)]
    fn ends_here(&self) -> bool {
        self.how & step::LATER != 0 && !host::may_sleep()
    }
    #[inline(always)]
    fn wait(&mut self, seen: Seen, until: f64, handled: Handled) -> Tried {
        self.how |= step::AGAIN;
        self.left |= left::FILE;
        match host::wait(seen, until, self.is_for_child, handled) {
            Ok(()) => {
                self.how |= late(self.until);
                Tried::Again
            }
            Err(failure) => Tried::Failed(failure),
        }
    }
    #[inline(always)]
    fn wait_for_disk(&mut self, seen: Seen) -> Tried {
        with_position(|| self.wait(seen, self.until, Handled::GoesOn))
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
    pub fn until_over(mut self, mut make: impl FnMut(u32) -> Reply) -> Here<u32> {
        loop {
            match self.after(make(self.how())) {
                Tried::Done(value) => return Some(Ok(value)),
                Tried::Again => {}
                Tried::Failed(failure) => return Some(Err(failure)),
                Tried::NotHere => return None,
            }
        }
    }

    /// Lets go of the open file and of the question to the disk. Only a call that isn't over, but may never come back, says so
    /// itself.
    #[inline(always)]
    pub fn let_go(&mut self) {
        let left = core::mem::take(&mut self.left);
        if left != 0 {
            clear_up(left);
        }
    }
    /// The import that was there before goes on with a call that has moved so many bytes, in the open file of `fd` that this one
    /// has kept. A call that has not begun leaves nothing to it.
    #[inline(always)]
    pub fn hand_over(mut self, bytes: u32, fd: i32) {
        let has_begun = self.how & (step::LATER | step::AGAIN) != 0;
        if has_begun {
            self.left &= left::QUESTION;
        }
        self.let_go();
        if has_begun {
            host::progress(bytes, fd);
        }
    }
}

/// While others run between two steps of a call, their reads leave the position of another file where the next step looks for its
/// own.
#[inline(always)]
fn with_position<T>(run: impl FnOnce() -> T) -> T {
    let position = kernel::left_at(caller());
    let result = run();
    kernel::go_on_from(caller(), position);
    result
}

// Not inlined, because every call that can wait has all of the above in it.

/// Between two steps of a call.
#[inline(never)]
fn give_way() {
    with_position(turns::give_way);
}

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
    until.min(host::of_shared(kernel::look_at(caller())))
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
}
