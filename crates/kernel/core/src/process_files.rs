//! `pidfd_open`: a descriptor that stands for a process, whatever becomes of its number, and is ready once the process has ended.
use crate::signals::rows_in_use;
use crate::waits::wake_for;
use abi::layout::{Errno, Life, ProcessState};
use abi::questions::Ready;
use ground::free::Fresh;
use ground::ids::ProcessFileId;
use ground::lock::Locked;
use ground::tables::events::{ProcessFile, process_files_open};
use ground::tables::processes::Pid;

/// A new one for the process with this number.
#[inline(always)]
pub fn make(me: Locked, pid: Pid) -> Result<ProcessFileId, Errno> {
    if pid.0 <= 0 {
        return Err(Errno::EINVAL);
    }
    let process = rows_in_use(me.quiet()).find(|slot| {
        let row = slot.row();
        !row.state().is(ProcessState::Free) && row.pid().is(pid) && row.home().is(*slot)
    });
    let state = process.ok_or(Errno::ESRCH)?.row().state();
    let free =
        ProcessFileId::first(ProcessFileId::MOST).find_map(|file| Fresh::of(me.quiet(), file));
    let new = free.ok_or(Errno::ENFILE)?;
    new.clear(me.quiet());
    me.fill(new.field(ProcessFile::pid), pid);
    let has_ended = state.is(ProcessState::Zombie);
    me.set(
        new.id().row().life(),
        if has_ended { Life::Ended } else { Life::Runs },
    );
    me.add(process_files_open(), 1);
    Ok(new.id())
}
/// Nobody has it open any more.
#[inline(always)]
pub fn close(me: Locked, file: ProcessFileId) {
    me.set(file.row().life(), Life::None);
    me.add(process_files_open(), -1);
}
/// It can be read when the process has ended, though a `read` says nothing. Once its parent has asked for the status, or nobody
/// ever will, the other side is gone too.
#[inline(always)]
pub fn readiness(file: ProcessFileId, reads: Ready) -> Ready {
    let life = file.row().life();
    let is_gone = Ready::HANGUP.only_if(life.is(Life::Gone));
    reads.only_if(!life.is(Life::Runs)).and(is_gone)
}

/// The process with this number has ended, or nobody can ask for its status any more.
#[inline(always)]
pub fn tell_of_life(me: Locked, pid: Pid, life: Life) {
    if !process_files_open().is(0) {
        tell_all(me, pid, life);
    }
}
#[inline(never)]
fn tell_all(me: Locked, pid: Pid, life: Life) {
    for file in ProcessFileId::first(ProcessFileId::MOST) {
        let row = file.row();
        // A later process may have the number of one that is gone.
        let hears = match row.life().get() {
            Some(Life::Runs) => true,
            Some(Life::Ended) => life == Life::Gone,
            Some(Life::None | Life::Gone) | None => false,
        };
        if hears && row.pid().is(pid) {
            me.set(row.life(), life);
            // When it is gone, that is the end of the file too.
            let news = if life == Life::Gone {
                Ready::HANGUP
            } else {
                Ready::READ
            };
            wake_for(me, row.wait(), news);
        }
    }
}
