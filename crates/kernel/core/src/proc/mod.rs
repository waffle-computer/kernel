//! `/proc`. Only its root is an inode, so that other names lead there. Everything in it is worked out when somebody looks, from the
//! tables that all share. Nothing is stored, and no other Worker is asked.
//!
//! All of it is looked at with the lock. So a process cannot end in the middle of an answer, and nothing here looks twice.
mod links;
mod listing;
mod load;
mod names;
mod reads;
mod shapes;
mod stats;
mod text;

use crate::signals::rows_in_use;
use abi::Numbered;
use abi::layout::{ProcEntry, ProcessState};
use ground::ids::{Fd, Node, ProcId, Slot, VolumeId};
use ground::lock::Quiet;
use ground::tables::processes::Pid;
use ground::text::Text;
pub use links::{read_link, say_path};
pub use listing::{list, listed};
pub use names::{
    Lead, above, child, copy_exe, exe_bytes, is_directory, is_link, kind, lead, may_open,
    may_search, may_use,
};
pub use reads::{AT_POSITION, read, write};
pub use stats::stat;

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
    /// The directory of a process.
    #[inline(always)]
    fn process(pid: Pid) -> Subject {
        Subject {
            pid,
            about: About::Entry(ProcEntry::Process),
        }
    }
    /// The directory of a thread.
    #[inline(always)]
    fn thread(pid: Pid) -> Subject {
        Subject {
            pid,
            about: About::Entry(ProcEntry::Task),
        }
    }
    /// Something else about the same.
    #[inline(always)]
    fn has(self, about: About) -> Subject {
        Subject {
            pid: self.pid,
            about,
        }
    }
    /// Its number. Nothing for a process whose own number has no room there.
    #[inline(always)]
    fn file(self) -> Option<ProcId> {
        let about = match self.about {
            About::Entry(entry) => entry as u32,
            About::Open(fd) => ProcEntry::Fd as u32 + fd.index(),
        };
        ProcId::new(self.pid.0 as u32, about)
    }
    /// The file itself. The root is an inode.
    #[inline(always)]
    fn node(self) -> Option<Node> {
        if self.entry() == ProcEntry::Top {
            return VolumeId::computed().map(|(_, root)| Node::Stored(root));
        }
        self.file().map(Node::Computed)
    }
    /// The directory that it is in, and the root for the root. Nothing for a thread that is gone, because its process isn't known
    /// any more.
    #[inline(always)]
    fn directory(self, quiet: Quiet) -> Option<Subject> {
        let entry = shapes::directory_of(self.entry());
        Some(match entry {
            ProcEntry::Top => Subject {
                pid: Pid(0),
                about: About::Entry(entry),
            },
            ProcEntry::Tasks => Subject {
                pid: self.home(quiet)?.row().pid().get(),
                about: About::Entry(entry),
            },
            _ => self.has(About::Entry(entry)),
        })
    }
    /// The same as a file. Above the root of `/proc` is another directory.
    #[inline(always)]
    fn node_above(self, quiet: Quiet) -> Option<Node> {
        if self.entry() == ProcEntry::Top {
            let (_, root) = VolumeId::computed()?;
            return root.row().parent().get().map(Node::Stored);
        }
        self.directory(quiet)?.node()
    }
    #[inline(always)]
    fn say_name(self, text: Text) {
        match self.about {
            About::Entry(ProcEntry::Process | ProcEntry::Task) => text.number(self.pid.0 as u64),
            About::Entry(entry) => shapes::say_name(text, entry),
            About::Open(fd) => text.number(fd.index() as u64),
        }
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
        find(quiet, self.pid)
    }
    /// The row of the process.
    #[inline(always)]
    fn home(self, quiet: Quiet) -> Option<Slot> {
        self.row(quiet).map(|row| row.row().home().get())
    }
    /// Whether it still exists. What is about the machine always does, and of a process that has ended a part is left.
    #[inline(always)]
    fn is_there(self, quiet: Quiet) -> bool {
        self.is_about_machine() || self.home(quiet).is_some_and(|home| self.is_left(home))
    }
    /// The same with the row of its process.
    #[inline(always)]
    fn is_left(self, home: Slot) -> bool {
        !has_ended(home) || shapes::is_of_zombies(self.entry())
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

/// The row of a process or of a thread. The first thread has the number of its process, and the others have their own. So each of
/// them is also a directory next to the processes, which no listing has, as on Linux.
#[inline(never)]
fn find(quiet: Quiet, pid: Pid) -> Option<Slot> {
    rows_in_use(quiet).find(|&slot| {
        let row = slot.row();
        row.pid().is(pid) && !row.state().is(ProcessState::Free)
    })
}
#[inline(always)]
fn has_ended(home: Slot) -> bool {
    home.row().state().is(ProcessState::Zombie)
}
