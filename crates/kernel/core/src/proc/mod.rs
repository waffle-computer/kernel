//! `/proc`. Only its root is an inode, so that other names lead there. Everything in it is worked out when somebody looks, from the
//! tables that all share. Nothing is stored, and no other Worker is asked.
//!
//! All of it is looked at with the lock. So a process cannot end in the middle of an answer, and nothing here looks twice.
mod reads;
mod shapes;
mod text;

use crate::signals::rows_in_use;
use abi::Numbered;
use abi::layout::{ProcEntry, ProcessState};
use ground::ids::{Fd, ProcId, Slot};
use ground::lock::Quiet;
use ground::tables::processes::Pid;
pub use reads::{read, write};

/// What a file of `/proc` is about a process, or about the machine.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum About {
    Entry(ProcEntry),
    /// The link of an open file.
    Open(Fd),
}
/// Whom a file is about, and what about them.
#[derive(Clone, Copy)]
pub struct Subject {
    /// 0 for the machine.
    pid: Pid,
    about: About,
}
impl Subject {
    #[inline(always)]
    pub fn of(file: ProcId) -> Option<Subject> {
        Some(Subject {
            pid: Pid(file.pid() as i32),
            about: about(file.about())?,
        })
    }
    /// The entry in the list of all, which has one for all open files together.
    #[inline(always)]
    fn entry(self) -> ProcEntry {
        match self.about {
            About::Entry(entry) => entry,
            About::Open(_) => ProcEntry::Fd,
        }
    }
    #[inline(always)]
    fn is_about_machine(self) -> bool {
        self.pid == Pid(0)
    }
    /// The row of the process or thread that it is about. Nothing when that is gone.
    #[inline(always)]
    fn row(self, quiet: Quiet) -> Option<Slot> {
        find(quiet, self.pid, shapes::is_of_thread(self.entry()))
    }
}
#[inline(always)]
fn about(number: u32) -> Option<About> {
    const FIRST_FD: u32 = ProcEntry::Fd as u32;
    if number < FIRST_FD {
        return ProcEntry::from_number(number as i32).map(About::Entry);
    }
    Fd::from_program((number - FIRST_FD) as i32).map(About::Open)
}

/// The row of a process, or of any thread. The first thread has the number of its process.
#[inline(never)]
fn find(quiet: Quiet, pid: Pid, is_thread: bool) -> Option<Slot> {
    rows_in_use(quiet).find(|&slot| {
        let row = slot.row();
        row.pid().is(pid)
            && !row.state().is(ProcessState::Free)
            && (is_thread || row.home().is(slot))
    })
}
#[inline(always)]
fn has_ended(home: Slot) -> bool {
    home.row().state().is(ProcessState::Zombie)
}
/// Whether the process still has this. `home` is the row of the process.
#[inline(always)]
fn is_there(subject: Subject, home: Slot) -> bool {
    !has_ended(home) || shapes::is_of_zombies(subject.entry())
}
