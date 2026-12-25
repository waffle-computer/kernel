//! What the links of `/proc` say, and the path of any file there.
use super::names::{above, may_look, name_of, node_of, open_as};
use super::{About, Subject, shapes};
use crate::calls::{Caller, begin};
use crate::commands::copy_path;
use crate::path::{count_links_anew, walk_all};
use crate::whole_path::{Called, TextBytes, leads_to, say_entry, say_path as say_stored};
use abi::layout::{Device, Errno, FileKind, FileType, ProcEntry};
use abi::{Numbered, Refusal};
use ground::ids::{EntryId, FileId, InodeId, Node, ProcId, Slot};
use ground::lock::{self, Ending, Quiet};
use ground::packed::Packed;
use ground::say;
use ground::tables::area::Side;
use ground::tables::processes::{Gid, Uid};
use ground::tables::store::OpenedBy;
use ground::text::Text;

/// Why the text of a link isn't on the stage.
#[derive(Clone, Copy)]
pub enum Unsaid {
    Refused(Refusal),
    /// Nobody has looked yet what this file is called, see `Called`. Then the link can be read again.
    Unnamed(InodeId),
}
impl From<Refusal> for Unsaid {
    #[inline(always)]
    fn from(refusal: Refusal) -> Unsaid {
        Unsaid::Refused(refusal)
    }
}
impl From<Errno> for Unsaid {
    #[inline(always)]
    fn from(errno: Errno) -> Unsaid {
        Unsaid::Refused(errno.into())
    }
}
impl Ending for Unsaid {
    #[inline(always)]
    fn takes_back(self) -> bool {
        true
    }
}

/// `readlink` of a link that is here. The text is on the stage then.
#[inline(never)]
pub fn read_link(caller: u32, link: ProcId) -> Packed<Result<TextBytes, Refusal>> {
    /// So often it looks for a name without the lock.
    const TRIES: u32 = 4;
    let (me, mut outside) = begin(caller);
    let mut called = None;
    let mut tries = 0;
    loop {
        let said = lock::with(&mut outside, me.worker, |locked| {
            let quiet = locked.quiet();
            let mut called = called;
            loop {
                let text = Text::begin(me.worker);
                match say_link(quiet, me, text, link, called) {
                    // Names keep changing. Now they can't.
                    Err(Unsaid::Unnamed(file)) if tries >= TRIES => {
                        called = Some(Called::look(file));
                    }
                    said => {
                        said?;
                        return Ok::<_, Unsaid>(TextBytes::of(text)?);
                    }
                }
            }
        });
        called = match said {
            Ok(bytes) => return Packed::new(Ok(bytes)),
            Err(Unsaid::Refused(refusal)) => return Packed::new(Err(refusal)),
            Err(Unsaid::Unnamed(file)) => Some(Called::look(file)),
        };
        tries += 1;
    }
}
/// Writes what a link says. Where the links of a process lead is only for its owner.
#[inline(always)]
fn say_link(
    quiet: Quiet,
    me: Caller,
    text: Text,
    link: ProcId,
    called: Option<Called>,
) -> Result<(), Unsaid> {
    let subject = Subject::of(link).ok_or(Errno::ENOENT)?;
    if subject.about == About::Entry(ProcEntry::Own) {
        let own = me.thread.home().get().row().pid().get();
        text.number(own.0 as u64);
        return Ok(());
    }
    // As on Linux: when the process is gone, nobody can tell any more who may look.
    let home = subject
        .home(quiet)
        .filter(|&home| may_look(me.process.uid().get(), home))
        .ok_or(Errno::EACCES)?;
    if !subject.is_left(home) {
        return Err(Errno::ENOENT.into());
    }
    match subject.about {
        About::Entry(ProcEntry::Root) => {
            text.byte(b'/');
            Ok(())
        }
        About::Entry(ProcEntry::Cwd) => {
            let file = home.row().cwd().get().ok_or(Errno::ENOENT)?;
            let directory = node_of(file)?.ok_or(Errno::ENOENT)?;
            Ok(say_stored(quiet, text, directory)?)
        }
        About::Entry(ProcEntry::Exe) => say_exe(quiet, me, text, home, called),
        About::Entry(_) => Err(Errno::EINVAL.into()),
        About::Open(fd) => {
            let file = open_as(home, fd).ok_or(Errno::ENOENT)?;
            match node_of(file)? {
                Some(node) => say_file(quiet, text, node, name_of(file), called),
                None => Ok(say_nameless(text, file)?),
            }
        }
    }
}
/// The path of a file, or that it has none any more.
#[inline(always)]
fn say_file(
    quiet: Quiet,
    text: Text,
    node: Node,
    opened: OpenedBy,
    called: Option<Called>,
) -> Result<(), Unsaid> {
    let said = match node {
        Node::Stored(file) if !file.row().mode().get().is(FileType::Dir) => {
            match name_now(quiet, file, opened, called)? {
                Some(entry) => say_entry(quiet, text, entry),
                None => Err(Errno::ENOENT),
            }
        }
        _ => say_stored(quiet, text, node),
    };
    match said {
        Err(Errno::ENOENT) => say!(text, "/ (deleted)"),
        said => said?,
    }
    Ok(())
}
/// The name by which this file was opened, or any when nobody has noted that. Nothing when it is gone.
#[inline(always)]
fn name_now(
    quiet: Quiet,
    file: InodeId,
    opened: OpenedBy,
    called: Option<Called>,
) -> Result<Option<EntryId>, Unsaid> {
    if opened.is_removed() {
        return Ok(None);
    }
    if let Some(entry) = opened.name().filter(|&entry| leads_to(entry, file)) {
        return Ok(Some(entry));
    }
    let any = called.and_then(|called| called.now(quiet, file));
    any.ok_or(Unsaid::Unnamed(file))
}
/// The program that a process runs. Its path may have gone through links, so this follows it, and everybody may do so here.
#[inline(always)]
fn say_exe(
    quiet: Quiet,
    me: Caller,
    text: Text,
    home: Slot,
    called: Option<Called>,
) -> Result<(), Unsaid> {
    let area = me.area();
    let path = area.path(Side::First);
    let bytes = copy_path(area, home, path);
    if bytes == 0 {
        return Err(Errno::ENOENT.into());
    }
    let looks = me.thread.home().get();
    let start = Node::ROOT;
    // Neither those on the way to this link count, nor those of an earlier try.
    count_links_anew(area);
    let found = walk_all(quiet, area, looks, Uid::ROOT, Gid::ROOT, start, bytes, true);
    match found.unpack() {
        Ok(goal) => say_file(quiet, text, goal.node(), goal.name, called),
        Err(Refusal::Errno(_)) => {
            text.copy(path.part(0, bytes));
            say!(text, " (deleted)");
            Ok(())
        }
        Err(elsewhere) => Err(elsewhere.into()),
    }
}
/// What stands for a file without a name. Pipes and sockets say the number that `fstat` tells.
#[inline(never)]
fn say_nameless(text: Text, file: FileId) -> Result<(), Errno> {
    let row = file.row();
    match row.kind().get() {
        Some(FileKind::PipeRead | FileKind::PipeWrite) => {
            say!(text, "pipe:");
            say_number(text, row.pipe().get().index());
        }
        Some(FileKind::Socket) => {
            say!(text, "socket:");
            say_number(text, file.index());
        }
        Some(FileKind::Event) => say!(text, "anon_inode:[eventfd]"),
        Some(FileKind::Timer) => say!(text, "anon_inode:[timerfd]"),
        Some(FileKind::Signal) => say!(text, "anon_inode:[signalfd]"),
        Some(FileKind::Epoll) => say!(text, "anon_inode:[eventpoll]"),
        Some(FileKind::Inotify) => say!(text, "anon_inode:inotify"),
        Some(FileKind::Process) => say!(text, "anon_inode:[pidfd]"),
        Some(FileKind::Terminal) => say!(text, "/dev/tty"),
        // It keeps the name by which somebody has opened it.
        Some(FileKind::Tty) if row.aux().is(Device::Tty.number()) => say!(text, "/dev/tty"),
        Some(FileKind::Tty) => {
            say!(text, "/dev/pts/");
            text.number(row.terminal().get().index() as u64);
        }
        Some(FileKind::Master) => say!(text, "/dev/ptmx"),
        // It has just been closed, or it has a name.
        Some(
            FileKind::Free
            | FileKind::Regular
            | FileKind::Directory
            | FileKind::Device
            | FileKind::Image
            | FileKind::Computed
            | FileKind::Fifo
            | FileKind::Folder,
        )
        | None => return Err(Errno::ENOENT),
    }
    Ok(())
}
#[inline(always)]
fn say_number(text: Text, index: u32) {
    text.byte(b'[');
    text.number(index as u64 + 1);
    text.byte(b']');
}

/// Writes the path of a file of `/proc`. `ENOENT` when it is gone.
#[inline(never)]
pub fn say_path(quiet: Quiet, text: Text, file: ProcId) -> Result<(), Errno> {
    let subject = Subject::of(file).filter(|subject| subject.is_there(quiet));
    let depth = shapes::depth_of(subject.ok_or(Errno::ENOENT)?.entry());
    // Without one of the directories above it there is no path, and then nothing of it may be said.
    let Node::Stored(root) = up(quiet, file, depth)? else {
        return Err(Errno::ENOENT);
    };
    say_stored(quiet, text, Node::Stored(root))?;
    for steps in (0..depth).rev() {
        text.byte(b'/');
        if let Node::Computed(at) = up(quiet, file, steps)? {
            Subject::of(at).ok_or(Errno::ENOENT)?.say_name(text);
        }
    }
    Ok(())
}
/// The directory so many steps above.
#[inline(always)]
fn up(quiet: Quiet, file: ProcId, steps: u32) -> Result<Node, Errno> {
    let mut at = Node::Computed(file);
    for _ in 0..steps {
        let Node::Computed(below) = at else {
            return Err(Errno::ENOENT);
        };
        at = above(quiet, below).unpack().ok_or(Errno::ENOENT)?;
    }
    Ok(at)
}
