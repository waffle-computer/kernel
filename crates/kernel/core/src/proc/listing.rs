//! What a directory of `/proc` has in it.
use super::{About, Subject, shapes};
use crate::listing::{dirent, file_number, put_head};
use crate::signals::rows_in_use;
use abi::Numbered;
use abi::layout::{Errno, FileType, ProcEntry, ProcessState, mode_flag};
use ground::Cut;
use ground::ids::{Fd, Node, ProcId, Slot, WorkerId};
use ground::lock::Quiet;
use ground::tables::area::STAGE_BYTES;
use ground::tables::processes::Pid;
use ground::text::Text;

/// Where a listing goes on behind an entry. Behind `.` and `..` come those that always have the same name, and then the numbers.
mod cookie {
    pub const HERE: u32 = 1;
    pub const ABOVE: u32 = 2;
    pub const FIXED: u32 = 3;
    pub const NUMBERED: u32 = 256;
}
const _: () = assert!(cookie::FIXED + ProcEntry::Fd as u32 <= cookie::NUMBERED);

/// What to list for a directory whose names are worked out.
#[inline(always)]
pub fn listed(directory: Node) -> Option<ProcId> {
    match directory {
        Node::Computed(file) => Some(file),
        Node::Stored(root) => {
            let is_top = root.row().mode().get().has(mode_flag::NAMES_COMPUTED);
            is_top.then_some(ProcId::TOP)
        }
    }
}
/// As `list` of `listing.rs`.
#[inline(always)]
pub fn list(
    quiet: Quiet,
    worker: WorkerId,
    directory: ProcId,
    cookie: i64,
    room: u32,
) -> Result<u64, Errno> {
    if Listing::of(quiet, directory).is_none() {
        return Err(Errno::ENOENT);
    }
    let behind = cookie.clamp(0, i32::MAX as i64) as u32;
    Ok(put_list(quiet, worker, directory, behind, room))
}
#[inline(never)]
fn put_list(quiet: Quiet, worker: WorkerId, directory: ProcId, mut behind: u32, room: u32) -> u64 {
    let text = Text::begin(worker);
    let Some(listing) = Listing::of(quiet, directory) else {
        return 0;
    };
    while let Some(item) = listing.next(behind) {
        let from = text.bytes();
        text.back_to(from + dirent::NAME);
        item.say_name(text);
        let end = text.bytes();
        // The next step begins with this one, and cuts it if the program has no room for it either.
        if end > STAGE_BYTES {
            return (behind as u64) << u32::BITS | from as u64;
        }
        let head = text.area().stage().part(from, dirent::NAME);
        let name_bytes = end - from - dirent::NAME;
        let file = item.node.map_or(0, file_number);
        put_head(head, file, item.kind, item.cookie as i64, name_bytes);
        if end >= room {
            return room as u64;
        }
        behind = item.cookie;
    }
    text.bytes() as u64
}

/// Goes through a directory.
#[derive(Clone, Copy)]
struct Listing<'held> {
    quiet: Quiet<'held>,
    directory: Subject,
    /// The process that it is about, if it is about one.
    home: Option<Slot>,
}
/// One of its entries.
#[derive(Clone, Copy)]
struct Item {
    cookie: u32,
    /// Nothing when the directory above is gone.
    node: Option<Node>,
    kind: FileType,
    name: ItemName,
}
#[derive(Clone, Copy)]
enum ItemName {
    Here,
    Above,
    Of(Subject),
}
impl<'held> Listing<'held> {
    /// Nothing when the process is gone, or what it has left has no such directory.
    #[inline(always)]
    fn of(quiet: Quiet<'held>, directory: ProcId) -> Option<Listing<'held>> {
        let directory = Subject::of(directory)?;
        if !directory.is_there(quiet) {
            return None;
        }
        Some(Listing {
            quiet,
            directory,
            home: directory.home(quiet),
        })
    }
    /// The first one behind `behind`, or at the start when that is 0.
    #[inline(always)]
    fn next(self, behind: u32) -> Option<Item> {
        if behind < cookie::ABOVE {
            return Some(self.dots(behind));
        }
        let first = (behind + 1).saturating_sub(cookie::FIXED);
        let fixed = (first..ProcEntry::Fd as u32).find_map(|number| self.fixed(number));
        fixed.or_else(|| {
            let least = (behind + 1).saturating_sub(cookie::NUMBERED);
            self.numbered(least)
        })
    }
    #[inline(always)]
    fn dots(self, behind: u32) -> Item {
        let is_first = behind < cookie::HERE;
        let above = self.directory.node_above(self.quiet);
        Item {
            cookie: behind + 1,
            node: if is_first {
                self.directory.node()
            } else {
                above
            },
            kind: FileType::Dir,
            name: if is_first {
                ItemName::Here
            } else {
                ItemName::Above
            },
        }
    }
    /// The entry with this number, if it is in here and has a name of its own.
    #[inline(always)]
    fn fixed(self, number: u32) -> Option<Item> {
        let entry = ProcEntry::from_number(number as i32)?;
        if shapes::directory_of(entry) != self.directory.entry() || !shapes::has_name(entry) {
            return None;
        }
        let subject = self.directory.has(About::Entry(entry));
        if self.home.is_some_and(|home| !subject.is_left(home)) {
            return None;
        }
        Some(Item::of(cookie::FIXED + number, subject))
    }
    /// The one with the lowest number from `least` on: a process, a thread or a descriptor.
    #[inline(always)]
    fn numbered(self, least: u32) -> Option<Item> {
        let (number, subject) = match self.directory.entry() {
            ProcEntry::Top => {
                let pid = self.least_pid(least, |slot| slot.row().home().is(slot))?;
                (pid.0 as u32, Subject::process(pid))
            }
            ProcEntry::Tasks => {
                let home = self.home?;
                let pid = self.least_pid(least, |slot| slot.row().home().is(home))?;
                (pid.0 as u32, self.directory.thread(pid, home))
            }
            ProcEntry::Fds => {
                let row = self.home?.row();
                let high = row.fd_high().get().min(Fd::MOST);
                let fd = (least..high).find(|&fd| !row.fds().at(fd).is(None))?;
                (fd, self.directory.has(About::Open(Fd::at(fd))))
            }
            _ => return None,
        };
        Some(Item::of(cookie::NUMBERED + number, subject))
    }
    /// Those whose numbers have no room in `/proc` are not there.
    #[inline(always)]
    fn least_pid(self, least: u32, is_in: impl Fn(Slot) -> bool) -> Option<Pid> {
        let numbers = rows_in_use(self.quiet)
            .filter(|&slot| !slot.row().state().is(ProcessState::Free) && is_in(slot))
            .map(|slot| slot.row().pid().get().0 as u32);
        let lowest = numbers
            .filter(|&pid| pid >= least && pid < ProcId::PIDS)
            .min();
        lowest.map(|pid| Pid(pid as i32))
    }
}
impl Item {
    #[inline(always)]
    fn of(cookie: u32, subject: Subject) -> Item {
        Item {
            cookie,
            node: subject.node(),
            kind: shapes::mode_of(subject.entry())
                .kind()
                .unwrap_or(FileType::Unknown),
            name: ItemName::Of(subject),
        }
    }
    #[inline(always)]
    fn say_name(self, text: Text) {
        match self.name {
            ItemName::Here => text.byte(b'.'),
            ItemName::Above => {
                text.byte(b'.');
                text.byte(b'.');
            }
            ItemName::Of(subject) => subject.say_name(text),
        }
    }
}
