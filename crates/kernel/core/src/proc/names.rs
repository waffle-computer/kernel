//! Names in `/proc`: what a directory has, what is above it, and where a link leads. `path.rs` asks this where a path comes here.
use super::{About, Subject, has_ended, shapes};
use crate::commands::{copy_path, steady};
use abi::layout::{Errno, FileType, ProcEntry, may};
use ground::Cut;
use ground::bytes::Bytes;
use ground::ids::{Fd, FileId, InodeId, Node, ProcId, Slot, VolumeId};
use ground::lock::Quiet;
use ground::packed::Packed;
use ground::tables::area::Area;
use ground::tables::files::Descriptor;
use ground::tables::processes::{Pid, Uid};
use ground::tables::store::Mode;

/// The file with this name in a directory, if the process still has it.
#[inline(never)]
pub fn child(quiet: Quiet, directory: ProcId, name: &Bytes) -> Option<ProcId> {
    let parent = Subject::of(directory)?;
    if !parent.is_there(quiet) {
        return None;
    }
    let found = match number_in(name) {
        Some(number) => numbered(quiet, parent, number)?,
        None => parent.has(About::Entry(shapes::find(parent.entry(), name)?)),
    };
    found.file().filter(|_| found.is_there(quiet))
}
/// Up to nine digits without a zero in front.
#[inline(always)]
fn number_in(name: &Bytes) -> Option<u32> {
    const MOST: u32 = 9;
    const TEN: u32 = 10;
    if name.len() > MOST || name.byte(0) == b'0' && name.len() > 1 {
        return None;
    }
    let mut number = 0;
    for place in 0..name.len() {
        let digit = name.byte(place).wrapping_sub(b'0') as u32;
        if digit >= TEN {
            return None;
        }
        number = number * TEN + digit;
    }
    Some(number)
}
/// A process, a thread or a descriptor.
#[inline(always)]
fn numbered(quiet: Quiet, parent: Subject, number: u32) -> Option<Subject> {
    match parent.entry() {
        ProcEntry::Top if number > 0 && number < ProcId::PIDS => Some(Subject {
            pid: Pid(number as i32),
            about: About::Entry(ProcEntry::Process),
        }),
        ProcEntry::Tasks => {
            let thread = Subject {
                pid: Pid(number as i32),
                about: About::Entry(ProcEntry::Task),
            };
            (thread.home(quiet)? == parent.home(quiet)?).then_some(thread)
        }
        ProcEntry::Fds => {
            let fd = Fd::from_program(number as i32)?;
            open_as(parent.home(quiet)?, fd)?;
            Some(parent.has(About::Open(fd)))
        }
        _ => None,
    }
}
#[inline(always)]
fn open_as(home: Slot, fd: Fd) -> Option<FileId> {
    home.row().fds().at(fd.index()).get().map(Descriptor::file)
}

/// The directory above. Nothing for a thread that is gone, because its process isn't known any more.
#[inline(never)]
pub fn above(quiet: Quiet, file: ProcId) -> Packed<Option<Node>> {
    Packed::new(Subject::of(file).and_then(|subject| directory_of(quiet, subject)))
}
#[inline(always)]
fn directory_of(quiet: Quiet, subject: Subject) -> Option<Node> {
    let entry = shapes::directory_of(subject.entry());
    if entry == ProcEntry::Top {
        return VolumeId::computed().map(|(_, root)| Node::Stored(root));
    }
    let above = if entry == ProcEntry::Tasks {
        Subject {
            pid: subject.home(quiet)?.row().pid().get(),
            about: About::Entry(entry),
        }
    } else {
        subject.has(About::Entry(entry))
    };
    above.file().map(Node::Computed)
}

#[inline(always)]
pub fn is_directory(file: ProcId) -> bool {
    kind_is(file, FileType::Dir)
}
#[inline(always)]
pub fn is_link(file: ProcId) -> bool {
    kind_is(file, FileType::Link)
}
#[inline(always)]
fn kind_is(file: ProcId, kind: FileType) -> bool {
    Subject::of(file).is_some_and(|subject| shapes::mode_of(subject.entry()).is(kind))
}

/// Whether this user has all of `want`, which is of the bits in `layout::may`. Root has everything. A group counts for nothing here.
#[inline(never)]
pub fn may(quiet: Quiet, uid: Uid, file: ProcId, want: i32) -> bool {
    if uid == Uid::ROOT {
        return true;
    }
    let Some(subject) = Subject::of(file) else {
        return false;
    };
    let is_owner = subject
        .home(quiet)
        .is_some_and(|home| home.row().uid().is(uid));
    allowed(mode_of(quiet, subject).bits(), is_owner) & want == want
}
#[inline(always)]
fn allowed(bits: u32, is_owner: bool) -> i32 {
    const OWNER: u32 = 6;
    (if is_owner { bits >> OWNER } else { bits }) as i32
}
/// Whether this user may go through this directory.
#[inline(always)]
pub fn may_search(quiet: Quiet, uid: Uid, directory: ProcId) -> bool {
    may(quiet, uid, directory, may::SEARCH)
}
/// The link of a descriptor says what that may do.
#[inline(always)]
pub fn mode_of(quiet: Quiet, subject: Subject) -> Mode {
    let About::Open(fd) = subject.about else {
        return shapes::mode_of(subject.entry());
    };
    let file = subject.home(quiet).and_then(|home| open_as(home, fd));
    let flags = file.map(|file| file.row().flags().get());
    let only_if = |is_so: bool, bits: u32| if is_so { bits } else { 0 };
    let bits = 0o100
        | only_if(flags.is_some_and(|flags| flags.may_read()), 0o400)
        | only_if(flags.is_some_and(|flags| flags.may_write()), 0o200);
    Mode::new(FileType::Link, bits)
}

// Links

/// Where a link leads.
#[derive(Clone, Copy)]
pub enum Lead {
    /// To the link itself when it is that of a pipe or of anything else that is no file of the store.
    To(Node),
    /// To what the path says that `copy_exe` copies.
    Path,
}
/// `looks` is the process that asks, and `uid` its user. Where the links of a process lead is only for its owner.
#[inline(always)]
pub fn lead(quiet: Quiet, uid: Uid, looks: Slot, link: ProcId) -> Result<Lead, Errno> {
    let subject = Subject::of(link).ok_or(Errno::ENOENT)?;
    if subject.about == About::Entry(ProcEntry::Own) {
        return own(looks).map(|own| Lead::To(Node::Computed(own)));
    }
    let home = subject.home(quiet).ok_or(Errno::ENOENT)?;
    if !may_look(uid, home) {
        return Err(Errno::EACCES);
    }
    let node = match subject.about {
        About::Entry(ProcEntry::Exe) => return Ok(Lead::Path),
        About::Entry(ProcEntry::Root) => Some(Node::Stored(InodeId::ROOT)),
        About::Entry(ProcEntry::Cwd) => home.row().cwd().get().and_then(node_of),
        About::Entry(_) => None,
        About::Open(fd) => {
            let file = open_as(home, fd).ok_or(Errno::ENOENT)?;
            node_of(file).or(Some(Node::Computed(link)))
        }
    };
    node.map(Lead::To).ok_or(Errno::ENOENT)
}
/// The directory of the process that asks.
#[inline(always)]
fn own(looks: Slot) -> Result<ProcId, Errno> {
    let own = Subject {
        pid: looks.row().pid().get(),
        about: About::Entry(ProcEntry::Process),
    };
    own.file().ok_or(Errno::ENOENT)
}
#[inline(always)]
pub fn may_look(uid: Uid, home: Slot) -> bool {
    uid == Uid::ROOT || home.row().uid().is(uid)
}
/// The file of the store or of `/proc` behind an open file.
#[inline(always)]
fn node_of(file: FileId) -> Option<Node> {
    let row = file.row();
    if !crate::calls::is_stored(row.kind().get()) {
        return None;
    }
    row.handle().get()?.row().node().get()
}
/// How long the path of the program is that a process runs, or nothing when it runs none.
#[inline(always)]
pub fn exe_bytes(quiet: Quiet, area: &Area, link: ProcId) -> Option<u32> {
    let home = Subject::of(link)?.home(quiet)?;
    let bytes = steady(area, home, |command| command.path().len());
    (bytes > 0).then_some(bytes)
}
/// Puts that path at the start of `to`.
#[inline(always)]
pub fn copy_exe(quiet: Quiet, area: &Area, link: ProcId, to: &Bytes) -> u32 {
    let home = Subject::of(link).and_then(|subject| subject.home(quiet));
    home.map_or(0, |home| copy_path(area, home, to))
}

/// What `stat` tells about how many there are: names in the directory of descriptors, and links to a file.
#[inline(always)]
pub fn size_of(quiet: Quiet, subject: Subject) -> Result<u32, Errno> {
    /// As on Linux, where nobody counts how long the text is.
    const LINK_BYTES: u32 = 64;
    match subject.about {
        About::Open(_) => Ok(LINK_BYTES),
        About::Entry(ProcEntry::Fds) => {
            let home = subject.home(quiet).ok_or(Errno::ENOENT)?;
            Ok(if has_ended(home) { 0 } else { open_files(home) })
        }
        About::Entry(_) => Ok(0),
    }
}
#[inline(never)]
fn open_files(home: Slot) -> u32 {
    let row = home.row();
    let high = row.fd_high().get().min(Fd::MOST);
    (0..high).fold(0, |count, fd| count + !row.fds().at(fd).is(None) as u32)
}
