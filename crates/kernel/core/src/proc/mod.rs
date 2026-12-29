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

use crate::files::open_nodes;
use crate::signals::rows_in_use;
use crate::threads::NO_THREAD;
use abi::Numbered;
use abi::layout::{ProcEntry, ProcessState};
use ground::ids::{Fd, Node, ProcId, Slot, VolumeId};
use ground::lock::Quiet;
use ground::tables::processes::Pid;
use ground::text::Text;
pub use links::{read_link, say_path, say_program};
pub use listing::{list, listed};
pub use names::{
    Lead, above, child, copy_exe, is_directory, is_link, is_own, is_within, kind, lead,
    may_change_names, may_give_times, may_open, may_search, may_use, opened_by,
};
pub use reads::{AT_POSITION, has_end, read, write};
pub use stats::stat;
pub use text::count_load;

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
    /// For a thread that somebody has found in the directory of another one, whose number is this. Else 0.
    under: Pid,
}
const NOBODY: Pid = Pid(0);
/// The numbers behind those of all descriptors. They say how far the number of a thread is from that of the one under which it was
/// found, so that `..` leads back there. Under one that is farther away it counts as found under its process.
mod under {
    use abi::layout::ProcEntry;
    use ground::ids::{Fd, ProcId};
    pub const FIRST: u32 = ProcEntry::Fd as u32 + Fd::MOST;
    pub const KINDS: u32 = 4;
    pub const NEAR: u32 = (ProcId::ENTRIES - FIRST) / KINDS;
    /// So the difference 0 is in the middle.
    pub const MIDDLE: i32 = NEAR as i32 / 2;
}
impl Subject {
    #[inline(always)]
    pub fn of(file: ProcId) -> Option<Subject> {
        let pid = Pid(file.pid() as i32);
        if file.about() >= under::FIRST {
            return Subject::found_under(pid, file.about() - under::FIRST);
        }
        Some(Subject {
            pid,
            about: about(file.about())?,
            under: NOBODY,
        })
    }
    #[inline(always)]
    fn found_under(pid: Pid, number: u32) -> Option<Subject> {
        let entry = match number / under::NEAR {
            0 => ProcEntry::Task,
            1 => ProcEntry::TaskComm,
            2 => ProcEntry::TaskStat,
            3 => ProcEntry::TaskStatus,
            _ => return None,
        };
        let after = (number % under::NEAR) as i32 - under::MIDDLE;
        Some(Subject {
            pid,
            about: About::Entry(entry),
            under: Pid(pid.0 - after),
        })
    }
    /// The number of one that was found under another thread, when that has room.
    #[inline(always)]
    fn number_under(self) -> Option<u32> {
        if self.under == NOBODY {
            return None;
        }
        let kind = match self.entry() {
            ProcEntry::Task => 0,
            ProcEntry::TaskComm => 1,
            ProcEntry::TaskStat => 2,
            ProcEntry::TaskStatus => 3,
            _ => return None,
        };
        let place = (self.pid.0 - self.under.0 + under::MIDDLE) as u32;
        (place < under::NEAR).then_some(under::FIRST + kind * under::NEAR + place)
    }
    /// The directory of a process.
    #[inline(always)]
    fn process(pid: Pid) -> Subject {
        Subject {
            pid,
            about: About::Entry(ProcEntry::Process),
            under: NOBODY,
        }
    }
    /// The directory of a thread in this one of all threads, which can be that of a process or of any of its threads.
    #[inline(always)]
    fn thread(self, pid: Pid, home: Slot) -> Subject {
        let is_process = home.row().pid().is(self.pid);
        Subject {
            pid,
            about: About::Entry(ProcEntry::Task),
            under: if is_process { NOBODY } else { self.pid },
        }
    }
    /// Something else about the same.
    #[inline(always)]
    fn has(self, about: About) -> Subject {
        Subject { about, ..self }
    }
    /// Its number. Nothing for a process whose own number has no room there.
    #[inline(always)]
    fn file(self) -> Option<ProcId> {
        let about = match self.about {
            About::Entry(entry) => self.number_under().unwrap_or(entry as u32),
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
    /// any more, or when the one is gone under which it was found.
    #[inline(always)]
    fn directory(self, quiet: Quiet) -> Option<Subject> {
        let about = About::Entry(shapes::directory_of(self.entry()));
        let pid = match about {
            About::Entry(ProcEntry::Top) => NOBODY,
            About::Entry(ProcEntry::Tasks) => self.found_in(quiet)?,
            _ => return Some(self.has(about)),
        };
        Some(Subject {
            pid,
            about,
            under: NOBODY,
        })
    }
    /// In whose directory of threads this thread is.
    #[inline(always)]
    fn found_in(self, quiet: Quiet) -> Option<Pid> {
        if self.under == NOBODY {
            return Some(self.home(quiet)?.row().pid().get());
        }
        find(quiet, self.under).map(|_| self.under)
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

/// Whether a file is open that is about the process or thread with this number, or about a thread that was found under it.
#[inline(always)]
pub fn has_open(quiet: Quiet, pid: Pid) -> bool {
    open_nodes(quiet).any(|node| {
        let Node::Computed(file) = node else {
            return false;
        };
        Subject::of(file).is_some_and(|subject| subject.pid == pid || subject.under == pid)
    })
}

/// The row of a process or of a thread. The first thread has the number of its process, and the others have their own. So each of
/// them is also a directory next to the processes, which no listing has, as on Linux.
#[inline(never)]
fn find(quiet: Quiet, pid: Pid) -> Option<Slot> {
    rows_in_use(quiet).find(|&slot| slot.row().pid().is(pid) && is_seen(slot))
}
/// Whether the row is that of a process or of a thread that others still see. A thread that has said its last call is gone for
/// them, though it keeps its row until its Worker has left it. And what the page has here for itself is no program.
#[inline(always)]
fn is_seen(slot: Slot) -> bool {
    let row = slot.row();
    if row.state().is(ProcessState::Free) {
        return false;
    }
    let home = row.home().get();
    let has_retired = home != slot && row.thread().is(NO_THREAD);
    !has_retired && !home.row().is_page().get()
}
#[inline(always)]
fn has_ended(home: Slot) -> bool {
    home.row().state().is(ProcessState::Zombie)
}
