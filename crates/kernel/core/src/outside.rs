//! A path that comes into a folder of the computer, whose files are not in the tables. The core stops there, and whoever has mounted the
//! folder makes the call. This says where the path goes on, in the Worker's area: at which file, and what is left of its text.
//!
//! From there on the core knows nothing about the path, not even what `..` means. When it leaves the folder again, the host puts the rest
//! of it onto the stage, and the call is made once more with `abi::LED` in the place of the path.
use crate::calls::ANOTHER_BY_NOW;
use crate::path::{Miss, above, count_links_anew};
use abi::Refusal;
use abi::layout::{Errno, FileKind, mode_flag, ticket};
use ground::Cut;
use ground::bytes::Bytes;
use ground::ids::{FileId, InodeId, Node};
use ground::lock::Quiet;
use ground::packed::Packed;
use ground::tables::area::{Area, LONGEST_PATH, Left, Side};

/// Where a path comes into the folder.
#[derive(Clone, Copy)]
pub enum Entrance {
    /// At the directory that stands for the folder.
    Mount(InodeId),
    /// At a file in it that somebody has open.
    Open(FileId),
}
impl Entrance {
    /// Says so. Nothing is left of the path yet.
    #[inline(always)]
    pub fn note(self, area: &Area) {
        let (directory, from) = match self {
            Entrance::Mount(directory) => (Some(directory), ticket::NO_TICKET),
            Entrance::Open(file) => (folder_of(file), file.row().ticket().get()),
        };
        let left = left(area, Side::First);
        left.directory().put(directory);
        left.from().put(from);
        left.unread().put(0);
        left.wants_name().put(false);
        left.passed().put(area.links().get());
    }
}
/// Whether the file is in a folder of the computer.
#[inline(always)]
pub fn is_there(file: FileId) -> bool {
    file.row().kind().is(FileKind::Folder)
}
/// The directory that stands for the folder in which this file is open.
#[inline(always)]
fn folder_of(file: FileId) -> Option<InodeId> {
    let handle = file.row().handle().get()?;
    match handle.row().node().get()? {
        Node::Stored(directory) => Some(directory),
        Node::Computed(_) => None,
    }
}
/// What is said of the first path of a call, or of the second one. A walk always says it of the first.
#[inline(always)]
pub fn left(area: &Area, side: Side) -> &Left {
    area.left().at(side as u32)
}
/// This is left of the path too, behind what is already. It may be from further on in the same place.
#[inline(always)]
pub fn add(area: &Area, text: &Bytes) -> Result<(), Errno> {
    let bytes = left(area, Side::First).unread();
    let (before, more) = (bytes.get(), text.len());
    if before + more > LONGEST_PATH {
        return Err(Errno::ENAMETOOLONG);
    }
    area.path(Side::Second).part(before, more).take(text);
    bytes.put(before + more);
    Ok(())
}
/// All of a path is about the folder, because it begins at this open file. No other path of the call has led anywhere yet.
#[inline(never)]
pub fn begin(quiet: Option<Quiet>, area: &Area, file: FileId, text: &Bytes) -> Refusal {
    if let Some(quiet) = quiet {
        file.row().open_handle(quiet).open_inode(quiet);
    }
    count_links_anew(area);
    Entrance::Open(file).note(area);
    if left(area, Side::First).directory().get().is_none() {
        // Another thread has closed it since the first look.
        return ANOTHER_BY_NOW;
    }
    match add(area, text) {
        Ok(()) => Refusal::Outside,
        Err(errno) => errno.into(),
    }
}
/// A link of `/proc` says what this open file is called, and only the host knows that.
#[inline(never)]
pub fn ask_name(area: &Area, file: FileId) -> Refusal {
    Entrance::Open(file).note(area);
    left(area, Side::First).wants_name().put(true);
    Refusal::Outside
}
/// For a call that nobody makes in such a folder. It has no local sockets, and nobody hears there of a change.
#[inline(always)]
pub fn not_there(refusal: Refusal) -> Refusal {
    if refusal == Refusal::Outside {
        Errno::ENOTSUP.into()
    } else {
        refusal
    }
}
/// How a path goes on that has left the folder again, as the host has written it down. A walk may write there anew.
#[derive(Clone, Copy)]
pub struct Onward {
    directory: Option<InodeId>,
    pub bytes: u32,
    pub passed: u32,
}
impl Onward {
    #[inline(always)]
    pub fn of(area: &Area, side: Side) -> Onward {
        let left = left(area, side);
        Onward {
            directory: left.directory().get(),
            bytes: left.unread().get(),
            passed: left.passed().get(),
        }
    }
    /// Where it goes on without a slash in front: above the directory that stands for the folder. Somebody may have unmounted that in
    /// this moment.
    #[inline(always)]
    pub fn start(self, quiet: Option<Quiet>) -> Result<Node, Refusal> {
        let mount = self.directory.ok_or(Errno::ENOENT)?;
        above_folder(quiet, mount).unpack().map(Node::Stored)
    }
}
/// A function of its own, because only a path that has left a folder of the computer comes here, and the code of every call with a path
/// would have it.
#[inline(never)]
fn above_folder(quiet: Option<Quiet>, mount: InodeId) -> Packed<Result<InodeId, Refusal>> {
    if !mount.row().mode().get().has(mode_flag::OUTSIDE) {
        return Packed::new(Err(Errno::ENOENT.into()));
    }
    Packed::new(above(quiet, mount).map_err(|miss| match miss {
        Miss::Refused(refusal) => refusal,
        Miss::Torn | Miss::UnderLock => ANOTHER_BY_NOW,
    }))
}

// Calls with two paths. As on Linux, what is wrong with the first one is told before anything about the second. So when the first one leads
// into the folder, the second one is followed all the same, and the host hears what came of it.

/// The first path stays in the tables, and this came of the second one.
#[inline(always)]
pub fn of_second(area: &Area, refusal: Refusal) -> Refusal {
    if refusal == Refusal::Outside {
        only_second(area);
    }
    refusal
}
#[inline(never)]
fn only_second(area: &Area) {
    say(left(area, Side::Second), Said::by(area));
    left(area, Side::First).directory().put(None);
}
/// The first path leads into the folder. `follow` looks where the second one leads. What is left of the first one is in the first place for
/// paths then, with so many bytes, and `follow` puts it beside the stage.
#[inline(always)]
pub fn of_both(area: &Area, follow: impl FnOnce(u32) -> Result<(), Refusal>) -> Refusal {
    let first = Said::by(area);
    let rest = area.path(Side::Second).part(0, first.bytes);
    area.path(Side::First).take(rest);
    let second = match follow(first.bytes) {
        Ok(()) => Said::NOTHING,
        Err(Refusal::Errno(errno)) => Said {
            errno: errno as i32,
            ..Said::NOTHING
        },
        Err(Refusal::Outside) => Said::by(area),
        Err(refusal) => return refusal,
    };
    say(left(area, Side::Second), second);
    say(left(area, Side::First), first);
    Refusal::Outside
}
/// What a walk has said, while another path is followed.
#[derive(Clone, Copy)]
struct Said {
    directory: Option<InodeId>,
    from: i32,
    bytes: u32,
    errno: i32,
    passed: u32,
}
impl Said {
    /// The path stays in the tables.
    const NOTHING: Said = Said {
        directory: None,
        from: ticket::NO_TICKET,
        bytes: 0,
        errno: 0,
        passed: 0,
    };
    #[inline(always)]
    fn by(area: &Area) -> Said {
        let left = left(area, Side::First);
        Said {
            directory: left.directory().get(),
            from: left.from().get(),
            bytes: left.unread().get(),
            errno: 0,
            passed: left.passed().get(),
        }
    }
}
#[inline(always)]
fn say(left: &Left, said: Said) {
    left.directory().put(said.directory);
    left.from().put(said.from);
    left.unread().put(said.bytes);
    left.errno().put(said.errno);
    left.passed().put(said.passed);
}
