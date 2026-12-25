//! How much of something a process may have, as `prlimit` tells and sets it. The limits are in the row of the process: all of its
//! threads have the same ones, a child begins with those of its parent, and `exec` leaves them as they are. Only the limits of
//! descriptors and of processes hold. All others are remembered for whoever asks.
use crate::calls::begin;
use crate::groups::{find, missing};
use crate::signals::rows_in_use;
use crate::threads::NO_THREAD;
use abi::Refusal;
use abi::layout::{Errno, ProcessState, kernel, resource};
use ground::Cut;
use ground::free::Fresh;
use ground::ids::{Fd, Slot};
use ground::lock::{self, Locked, Quiet};
use ground::tables::area::Loaded;
use ground::tables::processes::{Limit, Pid, Process, Uid};

/// What is limited, by the number that programs have for it.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Resource(u32);
impl Resource {
    const PROCESSES: Resource = Resource(resource::PROCESSES as u32);
    const DESCRIPTORS: Resource = Resource(resource::DESCRIPTORS as u32);
    #[inline(always)]
    fn from_program(number: i32) -> Option<Resource> {
        let number = number as u32;
        (number < kernel::LIMITS as u32).then_some(Resource(number))
    }
    /// Its bit in `Process::limits`.
    #[inline(always)]
    fn bit(self) -> u32 {
        1 << self.0
    }
    /// What every process may have at first.
    #[inline(always)]
    fn at_first(self) -> u64 {
        match self {
            Resource::PROCESSES => u64::from(Slot::count()),
            _ => self.highest(),
        }
    }
    /// What root may raise it to. As on Linux, only the descriptors have an end.
    #[inline(always)]
    fn highest(self) -> u64 {
        match self {
            Resource::DESCRIPTORS => u64::from(Fd::MOST),
            _ => u64::MAX,
        }
    }
    #[inline(always)]
    fn of(self, row: &Process) -> &Limit {
        row.limit_pairs().at(self.0)
    }
}
#[derive(Clone, Copy)]
struct Pair {
    soft: u64,
    hard: u64,
}

/// Tells the limit of a process, and with `changes` sets it to the two numbers. `prlimit` in front of it returns what it was.
#[unsafe(no_mangle)]
pub extern "C" fn prlimit_into(
    caller: u32,
    pid: i32,
    number: i32,
    changes: i32,
    soft: u64,
    hard: u64,
) -> Loaded {
    let (me, mut outside) = begin(caller);
    let told = lock::with(&mut outside, me.worker, |locked| {
        // As on Linux: first who it is about, then what.
        let pid = Pid(pid);
        let home = find(locked, me.thread.home().get(), pid).ok_or_else(|| missing(pid))?;
        let row = home.row();
        let is_root = me.process.uid().is(Uid::ROOT);
        let is_same_user =
            row.uid().is(me.process.uid().get()) && row.gid().is(me.process.gid().get());
        if !is_root && !is_same_user {
            return Err(Errno::EPERM.into());
        }
        let limited = Resource::from_program(number).ok_or(Errno::EINVAL)?;
        let before = limit_of(row, limited);
        if changes != 0 {
            let highest = if is_root {
                limited.highest()
            } else {
                before.hard
            };
            set(locked, row, limited, Pair { soft, hard }, highest)?;
        }
        Ok::<Pair, Refusal>(before)
    });
    let out = me.area().pair();
    told.map(|before| {
        out.at(0).put(before.soft);
        out.at(1).put(before.hard);
        out
    })
    .into()
}
#[inline(always)]
fn limit_of(row: &Process, limited: Resource) -> Pair {
    let at_first = limited.at_first();
    if limited == Resource::DESCRIPTORS {
        let or_first = |limit: Option<u32>| limit.map_or(at_first, u64::from);
        return Pair {
            soft: or_first(row.file_limit().get()),
            hard: or_first(row.file_limit_hard().get()),
        };
    }
    if row.limits().get() & limited.bit() == 0 {
        return Pair {
            soft: at_first,
            hard: at_first,
        };
    }
    let own = limited.of(row);
    Pair {
        soft: own.soft().get(),
        hard: own.hard().get(),
    }
}
#[inline(always)]
fn set(
    me: Locked,
    row: &'static Process,
    limited: Resource,
    to: Pair,
    highest: u64,
) -> Result<(), Errno> {
    if to.soft > to.hard {
        return Err(Errno::EINVAL);
    }
    if to.hard > highest {
        return Err(Errno::EPERM);
    }
    if limited == Resource::DESCRIPTORS {
        // Neither is above what a process can have, so both fit.
        me.set(row.file_limit(), to.soft as u32);
        me.set(row.file_limit_hard(), to.hard as u32);
        return Ok(());
    }
    let own = limited.of(row);
    me.set(own.soft(), to.soft);
    me.set(own.hard(), to.hard);
    me.set(row.limits(), row.limits().get() | limited.bit());
    Ok(())
}

/// A child has the same ones from then on, and each may change its own.
#[inline(always)]
pub fn hand_down(me: Locked, to: Fresh<Slot>, from: &'static Process) {
    // Hardly any process has set one.
    if from.limits().get() != 0 {
        hand_down_all(me, to, from);
    }
}
#[inline(never)]
fn hand_down_all(me: Locked, to: Fresh<Slot>, from: &'static Process) {
    me.fill_from(to.field(Process::limits), from.limits());
    for number in 0..kernel::LIMITS as u32 {
        let own = Resource(number).of(from);
        me.fill_from(to.field(|row| Resource(number).of(row).soft()), own.soft());
        me.fill_from(to.field(|row| Resource(number).of(row).hard()), own.hard());
    }
}
/// Whether the user of this process may have another process or thread, by the limit of the process that wants to start it. As on
/// Linux, no limit holds for root.
#[inline(always)]
pub fn allow_one_more(quiet: Quiet, process: &Process) -> bool {
    let has_limit = process.limits().get() & Resource::PROCESSES.bit() != 0;
    if !has_limit || process.uid().is(Uid::ROOT) {
        return true;
    }
    u64::from(count_of(quiet, process.uid().get())) < Resource::PROCESSES.of(process).soft().get()
}
/// The processes of a user, until somebody has asked how they ended, and their other threads, until their last call.
#[inline(never)]
fn count_of(quiet: Quiet, user: Uid) -> u32 {
    rows_in_use(quiet)
        .filter(|&slot| {
            let row = slot.row();
            let home = row.home().get();
            let counts = home == slot || !row.thread().is(NO_THREAD);
            !row.state().is(ProcessState::Free) && counts && home.row().uid().is(user)
        })
        .count() as u32
}
