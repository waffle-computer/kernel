//! Process number 1, and the end of a whole system. A page that only runs programs has neither.
use crate::calls::begin;
use crate::ends::can_signal;
use crate::groups::processes;
use crate::signals::send;
use abi::layout::{Errno, Over, ProcessState, kernel, reboot_command};
use abi::{Answer, Refusal};
use ground::ids::Slot;
use ground::lock::{self, Locked, Quiet};
use ground::tables::global;
use ground::tables::processes::{Pid, Signal, Status};

/// The caller has not begun yet, and does so as process number 1 of a group and a session of its own.
#[unsafe(no_mangle)]
pub extern "C" fn be_first(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        if !global::first().is(None) {
            return Err(Refusal::from(Errno::EEXIST));
        }
        let row = me.process;
        for number in [row.pid(), row.group(), row.session()] {
            locked.set(number, Pid(kernel::INIT_PID));
        }
        locked.set(global::first(), Some(me.thread.home().get()));
        Ok(())
    })
    .into()
}
/// The page learns why the system is over, and all programs end, also the one that asks.
#[unsafe(no_mangle)]
pub extern "C" fn reboot(caller: u32, command: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let why = match command {
        reboot_command::AUTOBOOT => Ok(Over::Restart),
        reboot_command::POWER_OFF => Ok(Over::Off),
        reboot_command::HALT_SYSTEM => Ok(Over::Halt),
        _ => Err(Errno::EINVAL),
    };
    lock::with(&mut outside, me.worker, |locked| {
        let why = why?;
        if global::first().is(None) {
            return Err(Errno::ENOSYS.into());
        }
        if !global::over().is(Over::No) {
            return Err(Errno::EBUSY.into());
        }
        if !can_all_be_ended(locked.quiet()) {
            return Err(Refusal::NotHere);
        }
        end_system(locked, why, Status::NONE);
        Ok(())
    })
    .into()
}
/// For the page, when nobody inside ends the system. The reason counts only if there is none yet.
#[unsafe(no_mangle)]
pub extern "C" fn force_stop(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        if !can_all_be_ended(locked.quiet()) {
            return Err(Refusal::NotHere);
        }
        if global::over().is(Over::No) {
            end_system(locked, Over::Stopped, Status::NONE);
        } else {
            end_all(locked);
        }
        Ok(())
    })
    .into()
}
/// Kills all programs, whoever has started them. Also for the page, in case the Worker that began with it was ended before it was
/// through.
#[unsafe(no_mangle)]
pub extern "C" fn end_everybody(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        if !can_all_be_ended(locked.quiet()) {
            return Err(Refusal::NotHere);
        }
        end_all(locked);
        Ok(())
    })
    .into()
}
fn can_all_be_ended(quiet: Quiet) -> bool {
    can_signal(quiet, processes(quiet))
}
/// The system is over, and everybody ends with it.
pub fn end_system(me: Locked, why: Over, status: Status) {
    me.set(global::over_status(), status);
    // From here on nothing new starts, and whoever is left can be ended by anybody.
    me.set(global::over(), why);
    me.wake_system();
    me.savepoint();
    end_all(me);
}
fn end_all(me: Locked) {
    for slot in processes(me.quiet()) {
        if is_program(slot) {
            send(me, slot, Signal::KILL);
            me.savepoint();
        }
    }
}
/// It is not over, and not the page's own agent either.
fn is_program(slot: Slot) -> bool {
    let row = slot.row();
    !row.state().is(ProcessState::Zombie) && !row.is_page().get()
}
