//! What a thread lets through: its signal mask, the depth of parts that no signal may cut short, and the signal that it handles next.
use crate::calls::{Caller, begin, due, uncovers};
use crate::held::Step;
use crate::signals::{UNCATCHABLE, begin_meanwhile, change, drop, pass_on, settle};
use crate::threads::{NO_THREAD, has_to_end};
use crate::waits::wait_alone;
use abi::layout::{Errno, Job, MaskChange, claimed};
use abi::{Answer, Numbered, Refusal, Reply, Small, Stop};
use ground::Cut;
use ground::lock::{self, Locked};
use ground::tables::area::Loaded;
use ground::tables::processes::{Pid, Signal, SignalSet, Status};
use ground::word::Named;

// The mask

#[inline(always)]
fn mask_after(change: MaskChange, old: SignalSet, signals: SignalSet) -> SignalSet {
    match change {
        MaskChange::Block => old.and(signals),
        MaskChange::Unblock => old.without(signals),
        MaskChange::Set => signals,
    }
    .without(UNCATCHABLE)
}
/// A retired thread keeps its row until the Worker stops. Its mask must block every signal.
#[inline(always)]
fn still_here(me: Caller) -> Result<(), Errno> {
    if me.thread.thread().is(NO_THREAD) {
        return Err(Errno::ESRCH);
    }
    Ok(())
}
/// The mask as it was comes with the answer. `Busy` when something waits that has to be handled around this, or when somebody who
/// has the lock may be looking at the mask, and then [`set_mask`] does it. Without a change this only tells the mask.
#[unsafe(no_mangle)]
pub extern "C" fn mask(caller: u32, change: i32, bits: u32) -> Reply {
    let change = MaskChange::from_number(change);
    change_mask(Caller::of(caller), change, SignalSet::from_bits(bits))
        .map(SignalSet::bits)
        .into()
}
#[inline(always)]
fn change_mask(
    me: Caller,
    change: Option<MaskChange>,
    signals: SignalSet,
) -> Result<SignalSet, Refusal> {
    still_here(me)?;
    let mask = me.thread.blocked();
    let old = mask.get();
    let Some(change) = change else {
        return Ok(old);
    };
    let next = mask_after(change, old, signals);
    // A signal that this thread let through before is not held back now: its handler runs first.
    let held = old.within(next);
    if uncovers(me, held) {
        return Err(Refusal::Busy);
    }
    if next == old {
        return Ok(old);
    }
    // Only this Worker changes the mask of this thread, so it needs no lock. Whoever sends a signal has the lock from its look at
    // the mask until it has written down what follows: in `pending` or `kill`, or in `shared` or `stopped` of the process. This
    // stores the mask first and looks then, so one of the two sees the other. The lock comes first: who has given it back has
    // written everything else before.
    mask.without_lock().store(next);
    let holds_more = !next.without(old).is_empty();
    if holds_more && lock::is_taken() || uncovers(me, held) {
        mask.without_lock().store(old);
        return Err(Refusal::Busy);
    }
    Ok(old)
}
/// The same with the lock, whatever waits. What this lets in is handled when the call is over, or does here what it does without a
/// handler.
#[unsafe(no_mangle)]
pub extern "C" fn set_mask(caller: u32, change: i32, bits: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        still_here(me)?;
        let change = MaskChange::from_number(change).ok_or(Errno::EINVAL)?;
        let old = me.thread.blocked().get();
        let signals = SignalSet::from_bits(bits);
        put_mask(locked, me, mask_after(change, old, signals));
        Ok::<_, Refusal>(())
    })
    .into()
}
#[inline(always)]
fn put_mask(me: Locked, caller: Caller, next: SignalSet) {
    let row = caller.thread;
    let old = row.blocked().get();
    me.set(row.blocked(), next);
    settle(me, row);
    if caller.has_threads() {
        pass_on(me, row.home().get(), next.without(old));
    }
}
/// The signals that wait because this thread holds them back, for itself or for its process. A program hears nothing of the one
/// that `pthread_cancel` sends.
#[unsafe(no_mangle)]
pub extern "C" fn held_signals(caller: u32) -> u32 {
    let me = Caller::of(caller);
    let waiting = me.thread.pending().load().and(me.process.shared().load());
    let held = waiting.within(me.thread.blocked().get());
    held.without(SignalSet::of(Signal::CANCEL)).bits()
}

// Another mask for as long as a call waits

/// Whether handlers are due and this mask would let none of their signals through. Also when the process is stopped, because it
/// runs its handlers when it goes on. Then all that comes before a call that waits with this mask: nothing interrupts a program,
/// so a signal that has come would wait as long as the call does.
#[unsafe(no_mangle)]
pub extern "C" fn holds_back(caller: u32, bits: u32) -> bool {
    let me = Caller::of(caller);
    let due = due(me);
    let next = SignalSet::from_bits(bits);
    // The signals come first: a stop may come or go between the two looks, and what has come before must not be missed.
    !due.is_empty() && due.without(next).is_empty() || me.process.stopped().load().is_some()
}

/// Puts this mask in place of the thread's own one until [`end_suspend`], or leaves that one when `has_mask` is 0. It does nothing
/// when the call is made again.
#[unsafe(no_mangle)]
pub extern "C" fn suspend(caller: u32, has_mask: i32, bits: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let row = me.thread;
        if row.suspended().get() {
            return Ok::<_, Refusal>(());
        }
        let own = row.blocked().get();
        locked.set(row.suspended(), true);
        locked.set(row.saved_mask(), own);
        let next = if has_mask == 0 {
            own
        } else {
            SignalSet::from_bits(bits).without(UNCATCHABLE)
        };
        put_mask(locked, me, next);
        Ok(())
    })
    .into()
}
#[unsafe(no_mangle)]
pub extern "C" fn end_suspend(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let row = me.thread;
        if row.suspended().get() {
            locked.set(row.suspended(), false);
            put_mask(locked, me, row.saved_mask().get());
        }
        Ok::<_, Refusal>(())
    })
    .into()
}
/// A handler runs while the thread waits, and may wait with a mask itself. So this puts the wait aside, and back after that.
/// `saved` is the mask that the wait has put aside.
#[unsafe(no_mangle)]
pub extern "C" fn set_suspended(caller: u32, is_suspended: i32, saved: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        locked.set(me.thread.suspended(), is_suspended != 0);
        locked.set(me.thread.saved_mask(), SignalSet::from_bits(saved));
        Ok::<_, Refusal>(())
    })
    .into()
}

// Handlers

/// From now on no signal cuts the thread short, or it may again. One such part can be within another. The end of one is where the
/// handler of a signal begins that the thread has taken. Answers false when the thread has to leave, and then no handler begins.
#[unsafe(no_mangle)]
pub extern "C" fn critical(caller: u32, begins: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let depth = me.thread.critical();
        if begins != 0 {
            if depth.is(0) {
                begin_meanwhile(locked, me);
            }
            locked.add(depth, 1);
        } else {
            locked.set(depth, (depth.get() - 1).max(0));
            if depth.is(0) {
                change(locked, me.thread.meanwhile(), SignalSet::NONE);
            }
            settle(locked, me.thread);
        }
        let goes_on = !has_to_end(me.process, me.thread);
        if goes_on && begins == 0 {
            locked.set(me.thread.taken(), None);
        }
        Ok::<_, Refusal>(goes_on)
    })
    .into()
}
/// A signal whose handler begins now.
#[derive(Clone, Copy)]
pub struct Claimed {
    pub signal: Signal,
    /// It was sent to this very thread, and not to the process.
    is_own: bool,
}
impl Claimed {
    /// Only the process itself sends to one of its threads, with `pthread_kill` or `raise`. Whoever did may have ended since, so
    /// the other threads say nothing about that. The kernel sends one such signal by itself, for a pipe that nobody reads.
    #[inline(always)]
    pub fn is_from_thread(self) -> bool {
        self.is_own && self.signal != Signal::PIPE
    }
}
impl Small for Claimed {
    #[inline(always)]
    fn small(self) -> u32 {
        let from = if self.is_from_thread() {
            claimed::FROM_THREAD
        } else {
            0
        };
        self.signal.word() as u32 | from
    }
}
/// Takes the next of `signals` that waits, first of those that were sent to the thread itself.
#[inline(always)]
pub fn take_next(locked: Locked, me: Caller, signals: SignalSet) -> Option<Claimed> {
    let (own, shared) = (me.thread.pending(), me.process.shared());
    // They wait for the next program.
    if !me.process.after().is(Job::None) {
        return None;
    }
    let next_of = |waiting: SignalSet| waiting.within(signals).lowest();
    if let Some(signal) = next_of(own.get()) {
        drop(locked, own, SignalSet::of(signal));
        return Some(Claimed {
            signal,
            is_own: true,
        });
    }
    let signal = next_of(shared.get())?;
    drop(locked, shared, SignalSet::of(signal));
    Some(Claimed {
        signal,
        is_own: false,
    })
}
/// Takes the next signal whose handler is due. Until that begins, the thread has written down that it has taken one of its process.
#[inline(always)]
fn claim(locked: Locked, me: Caller) -> Option<Claimed> {
    let open = me.process.caught().get().without(me.thread.blocked().get());
    let claimed = take_next(locked, me, open);
    // While the threads leave for the next program nobody claims anything, and what was claimed before stays written down.
    if me.process.after().is(Job::None) {
        // Without other threads both are the same.
        let of_process = claimed.filter(|claimed| !claimed.is_own || !me.has_threads());
        locked.set(me.thread.taken(), of_process.map(|claimed| claimed.signal));
    }
    claimed
}
/// Takes the next signal whose handler is due. Answers 0 for none, else one more than the signal with `claimed::FROM_THREAD`.
#[unsafe(no_mangle)]
pub extern "C" fn claim_signal(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        Ok::<_, Refusal>(claim(locked, me))
    })
    .into()
}
/// Takes the next of these signals, whether it is held back or has a handler, or waits for one. In a call that says
/// `step::HANDLES` it is any whose handler is due, as [`claim_signal`] takes it. The words of the answer are the two
/// of a [`Reply`] with the signal as [`claim_signal`] tells it, then who sent it, and what became of that child.
#[unsafe(no_mangle)]
pub extern "C" fn take_signal_into(caller: u32, signals: u32, how: u32) -> Loaded {
    /// A program can't take these, so nobody waits for them.
    const NEVER: SignalSet = UNCATCHABLE.and(SignalSet::of(Signal::CANCEL));
    let (me, mut outside) = begin(caller);
    let signals = SignalSet::from_bits(signals).without(NEVER);
    let mut sender = (Pid(0), Status::NONE);
    let taken = lock::with(&mut outside, me.worker, |locked| {
        let handles = Step(how).handles();
        let next = if handles {
            claim(locked, me)
        } else {
            take_next(locked, me, signals)
        };
        let Some(claimed) = next else {
            // An error would take back that the thread has taken nothing any more.
            if handles {
                return Ok(next.small());
            }
            return Err(if Step(how).is_late() {
                Errno::EAGAIN.into()
            } else {
                Stop::NotYet(wait_alone(me.slot))
            });
        };
        let process = me.process;
        if claimed.is_from_thread() {
            sender.0 = process.pid().get();
        } else if claimed.signal == Signal::CHLD {
            sender = (process.child_pid().get(), process.child_status().get());
        }
        Ok(next.small())
    });
    let (answer, claimed) = Reply::from(taken).words();
    let reply = me.area().reply();
    reply.at(0).put(answer.number());
    reply.at(1).put(claimed as i32);
    reply.at(2).put(sender.0.0);
    reply.at(3).put(sender.1.number());
    reply.into()
}
