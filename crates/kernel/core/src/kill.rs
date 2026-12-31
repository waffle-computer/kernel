//! `kill`: a program sends a signal to a process, to a group, or to everybody.
use crate::calls::{Caller, begin};
use crate::first::stop_from_page;
use crate::groups::{INIT, OWN, find, missing, processes};
use crate::signals::{send, send_to_each};
use abi::layout::{Errno, kernel};
use abi::{Answer, Refusal};
use ground::ids::Slot;
use ground::lock::{self, Outside};
use ground::tables::global;
use ground::tables::processes::{Pid, Process, Signal, Status, Uid};
use ground::word::Named;

const EVERYBODY: Pid = Pid(kernel::EVERYBODY);

#[unsafe(no_mangle)]
pub extern "C" fn kill(caller: u32, pid: i32, signal: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    Sent::from_program(signal)
        .and_then(|what| match Pid(pid) {
            EVERYBODY => kill_everybody(&mut outside, me, what),
            pid => kill_one(&mut outside, me, pid, what),
        })
        .into()
}
#[unsafe(no_mangle)]
pub extern "C" fn kill_group(caller: u32, group: i32, signal: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let group = match Pid(group) {
        OWN => me.process.group().get(),
        group => group,
    };
    let is_meant = |slot: Slot| slot.row().group().is(group);
    let from = Some(me.process);
    Sent::from_program(signal)
        .and_then(|what| kill_each(&mut outside, me, from, what, is_meant))
        .into()
}
/// A host has no sending process. A page port names both the PID and the row it belonged to.
#[unsafe(no_mangle)]
pub extern "C" fn signal_process(
    caller: u32,
    pid: i32,
    signal: i32,
    expected: i32,
    stop_first: bool,
) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let home = processes(locked.quiet())
            .find(|slot| slot.row().pid().is(Pid(pid)))
            .ok_or(Errno::ESRCH)?;
        if expected != kernel::NONE && home.index() != expected as u32 {
            return Err(Errno::ESRCH.into());
        }
        let Sent::Signal(signal) = Sent::from_program(signal)? else {
            return Ok(());
        };
        if stop_first && signal == Signal::KILL && global::first().is(Some(home)) {
            stop_from_page(locked);
            return Ok(());
        }
        if signal == Signal::CHLD {
            locked.set(home.row().child_pid(), Pid(0));
            locked.set(home.row().child_status(), Status::SENT);
        }
        send(locked, home, signal);
        Ok::<_, Refusal>(())
    })
    .into()
}
/// The system signals a group: a terminal does, or the page. It may signal everybody.
#[unsafe(no_mangle)]
pub extern "C" fn signal_group(caller: u32, group: i32, signal: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let is_meant = |slot: Slot| slot.row().group().is(Pid(group));
    Sent::from_program(signal)
        .and_then(|what| kill_each(&mut outside, me, None, what, is_meant))
        .into()
}

/// What somebody sends.
#[derive(Clone, Copy)]
pub enum Sent {
    /// Number 0, which only asks whether a signal may be sent.
    Nothing,
    Signal(Signal),
}
impl Sent {
    #[inline(always)]
    pub fn from_program(number: i32) -> Result<Sent, Refusal> {
        if !(0..=kernel::MAX_SIGNAL).contains(&number) {
            return Err(Errno::EINVAL.into());
        }
        Ok(Signal::from_word(number).map_or(Sent::Nothing, Sent::Signal))
    }
    /// As on Linux: root may signal everybody, others what is theirs, and SIGCONT goes to the whole session.
    #[inline(always)]
    fn may_go(self, from: &Process, to: &Process) -> bool {
        let user = from.uid().get();
        user == Uid::ROOT
            || to.uid().is(user)
            || matches!(self, Sent::Signal(Signal::CONT)) && to.session().is(from.session().get())
    }
}

#[inline(always)]
fn kill_one(outside: &mut Outside, me: Caller, pid: Pid, what: Sent) -> Result<(), Refusal> {
    lock::with(outside, me.worker, |locked| {
        let Some(home) = find(locked, me.thread.home().get(), pid) else {
            return match what {
                Sent::Nothing if pid == INIT => Ok(()),
                _ => Err(missing(pid).into()),
            };
        };
        let row = home.row();
        if !what.may_go(me.process, row) {
            return Err(Errno::EPERM.into());
        }
        let Sent::Signal(signal) = what else {
            return Ok(());
        };
        if signal == Signal::CHLD {
            locked.set(row.child_pid(), me.process.pid().get());
            locked.set(row.child_status(), Status::SENT);
        }
        send(locked, home, signal);
        Ok(())
    })
}
/// All but the caller and process number 1. Only a system with a process number 1 has this. As on Linux it is an error only when
/// there is nobody else, not even one that has ended, and none when the caller may signal nobody of them.
#[inline(always)]
fn kill_everybody(outside: &mut Outside, me: Caller, what: Sent) -> Result<(), Refusal> {
    let own = me.thread.home().get();
    let Some(first) = global::first().load() else {
        return Err(Errno::ENOSYS.into());
    };
    let is_meant = |slot: Slot| slot != own && slot != first && !slot.row().is_page().get();
    match kill_each(outside, me, Some(me.process), what, is_meant) {
        Err(Refusal::Errno(Errno::EPERM)) => Ok(()),
        answer => answer,
    }
}
/// An error when there is nobody, or nobody that `from` may signal. The system may signal everybody, and so it is nobody here.
#[inline(always)]
fn kill_each(
    outside: &mut Outside,
    me: Caller,
    from: Option<&Process>,
    what: Sent,
    is_meant: impl Fn(Slot) -> bool,
) -> Result<(), Refusal> {
    lock::with(outside, me.worker, |locked| {
        let meant = || processes(locked.quiet()).filter(|&slot| is_meant(slot));
        let mut answer = Err(Errno::ESRCH);
        for home in meant() {
            if from.is_some_and(|from| !what.may_go(from, home.row())) {
                answer = answer.or(Err(Errno::EPERM));
                continue;
            }
            answer = Ok(());
            if let Sent::Signal(signal) = what {
                send_to_each(locked, home, signal);
                locked.savepoint();
            }
        }
        Ok(answer?)
    })
}
