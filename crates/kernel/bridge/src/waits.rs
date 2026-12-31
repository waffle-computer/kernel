//! The calls that can wait. The kernel never does: it answers that a call cannot go on yet, and the call is made again when the
//! program was woken. [`Tries`] is all that a call has to know for that. It is on the program's own stack, which the engine puts
//! aside with everything else while the program waits.
//!
//! ```ignore
//! let tries = Tries::new(Handled::Restarts);
//! let heard = tries.until_over(|how| kernel::listen(caller(), fd, how))?;
//! ```
use crate::homes::{self, Lack};
use crate::names::reap;
use crate::turns::{self, caller};
use crate::{Here, again, disk, host, once_free};
use abi::layout::{Errno, answer, step};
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

/// A program reads milliseconds since 1970, where a double steps by 1/4096 ms today.
/// Allow for rounding at both ends of a timed wait. A zero duration still only polls.
#[inline(always)]
pub fn deadline(until: f64, time: f64) -> f64 {
    const CLOCK_ROUNDING_MS: f64 = 1.0 / 2048.0;
    if time > 0.0 {
        until + CLOCK_ROUNDING_MS
    } else {
        until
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
    /// What the next one says about itself, in the bits of `layout::step`, and the bits of `state` above those.
    state: u32,
    /// When the call stops waiting, on the clock of `host::now`.
    until: f64,
    /// So many bytes of those that it has moved are paid for, see `turns::spend`.
    paid: u32,
}
/// What there is to know about a call between two tries. In one register, because [`go_on`] takes it and gives it back.
mod state {
    use abi::layout::step;

    /// The bits of `layout::step`.
    pub const HOW: u32 = FILE - 1;
    /// Release the open file and discard the disk reply when the call ends.
    pub const FILE: u32 = 1 << 11;
    pub const LEFT: u32 = FILE | step::DISK;
    /// Every handler ends it, and not only one without `SA_RESTART`.
    pub const ENDS: u32 = 1 << 12;
    pub const IS_FOR_CHILD: u32 = 1 << 13;
    /// The call has begun to wait. Its limit counts as it was then, and is in `until` since.
    pub const HAS_WAITED: u32 = 1 << 14;
    /// No handler ends it, unless it says [`ENDS`] later.
    pub const GOES_ON: u32 = 1 << 15;
    /// From here on is how often it has asked the disk for pages since it has moved something. To need names or room, or both ends of
    /// a write at once, counts for eight of them, as [`ONE_NEED`]. No call may do that more than 4096 times, so there is room for it.
    pub const ONE_LOAD: u32 = 1 << 16;
    pub const ONE_NEED: u32 = ONE_LOAD << 3;
}
// The highest bit of `layout::step`.
const _: () = assert!(step::DISK <= state::HOW);
// Only beside one step. In `Tries::state` these bits mean something else.
const _: () = assert!((step::CLOEXEC | step::REPORT_FILES) & state::HOW == 0);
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
            state: match handled {
                Handled::Ends => state::ENDS,
                Handled::Restarts => 0,
                Handled::GoesOn => state::GOES_ON,
            },
            until: f64::INFINITY,
            paid: 0,
        }
    }
    /// The call waits no longer than until then, on the clock of `host::now`.
    #[inline(always)]
    pub fn until(mut self, until: f64) -> Tries {
        self.state |= late(until);
        self.until = until;
        self
    }
    /// The same, but the next try doesn't know when that is over already. So the call comes to a wait, which sees a signal that has
    /// come.
    #[inline(always)]
    pub fn until_after_a_look(mut self, until: f64) -> Tries {
        self.until = until;
        self
    }
    /// It waits for a child of the program, so its Worker begins nothing else before that ends.
    #[inline(always)]
    pub fn for_child(mut self) -> Tries {
        self.state |= state::IS_FOR_CHILD;
        self
    }
    /// Every try also says this, in the bits of `layout::step`.
    #[inline(always)]
    pub fn saying(mut self, bits: u32) -> Tries {
        self.state |= bits;
        if bits & step::MORE != 0 {
            self.state |= state::FILE;
        }
        self
    }
    /// Somebody else reads the same bytes. From now on each step takes what it brings at once, over the stage, so the call gets
    /// somewhere however often that one comes first.
    #[inline(always)]
    pub fn over_the_stage(&mut self) {
        self.state &= !step::IN_PLACE;
    }
    /// The call has moved so many bytes by now and goes on, and they are its answer when a handler has run. A read also ends with
    /// them where it would wait. A write waits until everything is out. What the call has begun with them is over with it. When it
    /// is the turn of others they run first.
    #[inline(always)]
    pub fn has_done_a_part(&mut self, bytes: u32) {
        self.state |= state::ENDS | state::FILE;
        self.goes_on(bytes);
    }
    /// Whether open files came with the bytes. Those that the program has no room for are closed by now, and one may have been the last
    /// of an unlinked file. What is left of that goes when the call lets go, because it can wait for the lock: until then the numbers of
    /// the others are only in the area of this Worker. Without a branch, or the compiler makes the way behind it twice.
    #[inline(always)]
    pub fn has_files(&mut self, have_come: bool) {
        self.state |= u32::from(have_come) * state::FILE;
    }
    /// The kernel has kept the open file for more steps, and the call ends all the same.
    #[inline(always)]
    pub fn has_kept_file(&mut self) {
        self.state |= state::FILE;
    }
    /// The call has moved so many bytes and needs more, for which it may have to wait. Behind a lane this try is over if it can't,
    /// see `again`. Then it leaves the next one all that the thread has kept for the call.
    #[inline(always)]
    pub fn hands_on(&mut self, bytes: u32) -> bool {
        let is_over = again::hands_on(bytes);
        if is_over {
            self.state &= !state::FILE;
        }
        is_over
    }
    /// The try before this one has moved so many bytes and handed on the call, or 0. This one goes on behind them.
    #[inline(always)]
    pub fn behind(mut self, bytes: u32) -> Tries {
        if bytes > 0 {
            self.state |= step::AGAIN;
            self.paid = bytes;
            self.has_done_a_part(bytes);
        }
        self
    }
    /// How many bytes the call has moved and paid for. Before its first step, those of the try before.
    #[inline(always)]
    pub fn paid(&self) -> u32 {
        self.paid
    }
    /// The same for a call that nothing ends before it is through. However long that is, only a step that needs the disk in vain
    /// again and again fails.
    #[inline(always)]
    pub fn goes_on(&mut self, bytes: u32) {
        self.state = (self.state % state::ONE_LOAD) | step::LATER;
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
        self.state & state::HOW
    }
    /// What the kernel has answered. When the call cannot go on, this waits until it may.
    #[inline(always)]
    pub fn after(&mut self, reply: Reply) -> Tried {
        let (said, value) = reply.words();
        if said.number() >= answer::DONE {
            return Tried::Done(value);
        }
        self.until = until_of(self.until, self.state, said.number());
        let next = go_on(self.state, self.until, reply);
        self.state = next.state();
        next.tried()
    }
    /// Continue a partially completed stream call in one promise. The held file and the original
    /// deadline belong to the outer call, even if a later step sees a different socket timeout.
    #[cfg(not(feature = "lane"))]
    #[inline(always)]
    pub fn transfer(
        &mut self,
        seen: Seen,
        reply: Reply,
        fd: i32,
        span: crate::program::Span,
        socket: bool,
    ) -> (u32, bool) {
        self.until = until_of(self.until, self.state, reply.words().0.number());
        self.state |= state::HAS_WAITED | state::FILE | step::AGAIN;
        host::wait_again(seen, self.until);
        let moved = host::transfer(
            fd,
            span.place(span.bytes()),
            span.bytes(),
            self.how(),
            socket,
        );
        self.state |= late(self.until);
        // The reentrant bridge has charged these bytes while the program was suspended.
        let interrupted = moved < 0;
        let bytes = if interrupted { !moved } else { moved } as u32;
        self.paid += bytes;
        (bytes, interrupted)
    }
    /// Makes a call of one step until it is over. When it is not for here after all, the import that was there before begins anew.
    #[inline(always)]
    pub fn until_over(mut self, make: impl FnMut(u32) -> Reply) -> Here<u32> {
        self.over(make)
    }
    /// The same for a call on the open file of `fd`. Once it has waited, `fd` may mean another file, so the import that was there
    /// before gets the one that this call has kept.
    #[inline(always)]
    pub fn until_over_on(mut self, fd: i32, make: impl FnMut(u32) -> Reply) -> Here<u32> {
        let over = self.over(make);
        if over.is_none() {
            self.hand_over(0, fd);
        }
        over
    }
    #[inline(always)]
    fn over(&mut self, mut make: impl FnMut(u32) -> Reply) -> Here<u32> {
        loop {
            match self.after(make(self.how())) {
                Tried::Done(value) => return Some(Ok(value)),
                Tried::Again => {}
                Tried::Failed(failure) => return Some(Err(failure)),
                Tried::NotHere => return None,
            }
        }
    }

    /// The call has waited or moved something, so it goes on in the open file that it had then.
    #[inline(always)]
    pub fn has_begun(&self) -> bool {
        self.state & (step::LATER | step::AGAIN) != 0
    }
    /// Lets go of the open file and of the question to the disk. Only a call that isn't over, but may never come back, says so
    /// itself.
    #[inline(always)]
    pub fn let_go(&mut self) {
        let left = self.state & state::LEFT;
        self.state &= !state::LEFT;
        if left != 0 {
            clear_up(left);
        }
    }
    /// The import that was there before goes on with a call that has moved so many bytes, in the open file of `fd` that this one
    /// has kept. A call that has not begun leaves nothing to it.
    #[inline(always)]
    pub fn hand_over(mut self, bytes: u32, fd: i32) {
        let has_begun = self.has_begun();
        if has_begun {
            self.state &= !state::FILE;
        }
        self.let_go();
        if has_begun {
            host::progress(bytes, fd);
        }
    }
}

// Not inlined, because every call that can wait has all of the above in it.

/// Between two steps of a call.
#[inline(never)]
fn give_way() {
    turns::give_way();
}

/// Whether a call that waits until then is late by now, in the bits of `layout::step`. Time goes by while a call waits, so it asks
/// after that, and not before every try.
#[inline(never)]
pub(crate) fn late(until: f64) -> u32 {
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
/// When the call stops waiting, now that a try has `said` this. A limit begins with the first wait, and a call that has waited
/// before stays with what it had then.
#[inline(never)]
fn until_of(until: f64, state: u32, said: i32) -> f64 {
    let is_limited = said == answer::LIMITED || said == answer::LIMITED_ONCE;
    if !is_limited || state & state::HAS_WAITED != 0 {
        return until;
    }
    let time = kernel::limit(caller()).0;
    until.min(deadline(host::now() + time, time))
}

/// The new `state` of a call, and above that what its try came to: 0 when it has to be made again, an errno, or that it is not for
/// here.
#[repr(transparent)]
struct Next(u64);
impl Next {
    #[inline(always)]
    fn new(state: u32, came: i32) -> Next {
        Next((came as u32 as u64) << u32::BITS | state as u64)
    }
    #[inline(always)]
    fn state(&self) -> u32 {
        self.0 as u32
    }
    #[inline(always)]
    fn tried(self) -> Tried {
        let came = (self.0 >> u32::BITS) as i32;
        if came == answer::NOT_HERE {
            return Tried::NotHere;
        }
        match Failure::from_wait(came) {
            Ok(()) => Tried::Again,
            Err(failure) => Tried::Failed(failure),
        }
    }
}
const AGAIN: i32 = 0;
/// So often the disk can bring pages for a call without getting it on. A page that has come stays until the call had its turn, and one
/// step needs few, so an ordinary call never comes near this, however slow the disk is. It is for a call whose pages others take away
/// again and again: that ends with what it has moved, or as on Linux without memory for a page of the file.
const MOST_LOADS: u32 = 1024;
/// What a handler does to a call in this `state`.
#[inline(always)]
fn handled(state: u32) -> Handled {
    if state & state::ENDS != 0 {
        return Handled::Ends;
    }
    if state & state::GOES_ON != 0 {
        return Handled::GoesOn;
    }
    Handled::Restarts
}
/// A try was not the end of its call. Waits until the next one may be. Once for all calls that can wait.
#[inline(never)]
fn go_on(state: u32, until: f64, reply: Reply) -> Next {
    match reply.result() {
        Ok(_) => Next::new(state, AGAIN),
        Err(StopOf::Refused(RefusalOf::NotHere | RefusalOf::Outside | RefusalOf::FromPage)) => {
            Next::new(state, answer::NOT_HERE)
        }
        Err(StopOf::Refused(RefusalOf::Errno(failure))) => Next::new(state, failure.number()),
        // Everything below waits, for the lock too.
        Err(_) if ends_here(state) => Next::new(state, Failure::from(Errno::EINTR).number()),
        Err(StopOf::LookAt(seen)) => wait(state, until, sooner(until), seen, handled(state)),
        Err(StopOf::LimitedOnce(seen)) if state & state::HAS_WAITED == 0 => {
            let state = state | state::HAS_WAITED | state::ENDS;
            wait(state, until, until, seen, Handled::Ends)
        }
        Err(StopOf::NotYet(seen) | StopOf::Limited(seen) | StopOf::LimitedOnce(seen)) => wait(
            state | state::HAS_WAITED,
            until,
            until,
            seen,
            handled(state),
        ),
        Err(StopOf::FromDisk(seen)) if state / state::ONE_LOAD < MOST_LOADS => {
            let state = (state | step::DISK) + state::ONE_LOAD;
            wait(state, until, until, seen, Handled::GoesOn)
        }
        Err(StopOf::FromDisk(_)) => Next::new(state, Failure::from(Errno::ENOMEM).number()),
        // Others have got their answers, and that is no try.
        Err(StopOf::StillAsked(seen)) => {
            wait(state | step::DISK, until, until, seen, Handled::GoesOn)
        }
        Err(StopOf::Refused(RefusalOf::Busy)) => {
            host::wait_for_lock();
            Next::new(state, AGAIN)
        }
        Err(StopOf::Refused(RefusalOf::Needs)) => {
            // The thread has kept the open file for that.
            let asked = state / state::ONE_NEED;
            let state = state | step::AGAIN | state::FILE;
            match Lack::of(reply) {
                Lack::File => Next::new(state, AGAIN),
                Lack::Part(part) => Next::new(state, homes::errno_of_waiting(part)),
                Lack::Disk => Next::new(state + state::ONE_NEED, disk::errno_of_bringing(asked)),
            }
        }
    }
}
/// The page may not sleep, and a wait there ends the call without an answer. One that has done a part answers that instead, or the
/// page would do the part again. `state` can also be what a try says about itself, see [`Tries::how`].
pub fn ends_here(state: u32) -> bool {
    state & step::LATER != 0 && !host::may_sleep()
}
/// Sleeps until `wakes`, or until somebody wakes the caller. The call itself is late from `until` on.
/// Keep the choice of host import inside `go_on` to keep the stack WebKit saves at each suspension small.
/// A long transfer can wait for several blocks in one suspension through `transfer`.
#[inline(always)]
fn wait(state: u32, until: f64, wakes: f64, seen: Seen, handled: Handled) -> Next {
    let (is_for_child, is_again) = (state & state::IS_FOR_CHILD != 0, state & step::AGAIN != 0);
    let state = state | step::AGAIN | state::FILE;
    match host::wait(seen, wakes, is_for_child, is_again, handled) {
        Ok(()) => Next::new(state | late(until), AGAIN),
        Err(failure) => Next::new(state, failure.number()),
    }
}
#[inline(never)]
fn clear_up(what: u32) {
    if what & step::DISK != 0 {
        kernel::file_over(caller());
    }
    if what & state::FILE != 0 {
        let_go_of_files();
    }
}
/// The thread keeps no open file for its call any more. Another thread may have closed it meanwhile, and then this was its last use.
#[inline(never)]
pub fn let_go_of_files() {
    if once_free(|| kernel::let_go(caller())).is_none() {
        host::let_go();
    }
    reap();
}
