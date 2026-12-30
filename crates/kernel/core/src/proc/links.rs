//! What the links of `/proc` say, and the path of any file there.
use super::names::{above, may_look, name_of, node_of, open_as};
use super::{About, Subject, shapes};
use crate::calls::{Caller, begin, can_be_path};
use crate::commands::copy_path;
use crate::outside;
use crate::path::{Goal, Who, count_links_anew, walk_all};
use crate::terminals;
use crate::whole_path::{Called, TextBytes, leads_to, say_entry, say_path as say_stored};
use abi::Refusal;
use abi::layout::{Errno, FileKind, FileType, ProcEntry};
use ground::bytes::Bytes;
use ground::ids::{EntryId, FileId, InodeId, Node, Owner, ProcId, Slot};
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
        .filter(|&home| may_look(Who::of(me.process), home))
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
            if outside::is_there(file) {
                return Err(outside::ask_name(me.area(), file).into());
            }
            let directory = node_of(quiet, file).ok_or(Errno::ENOENT)?;
            say_file(quiet, text, directory, OpenedBy::UNKNOWN, called)
        }
        About::Entry(ProcEntry::Exe) => say_exe(quiet, me, text, home, called),
        About::Entry(_) => Err(Errno::EINVAL.into()),
        About::Open(fd) => {
            let file = open_as(home, fd).ok_or(Errno::ENOENT)?;
            if outside::is_there(file) {
                return Err(outside::ask_name(me.area(), file).into());
            }
            match node_of(quiet, file) {
                Some(node) => say_file(quiet, text, node, name_of(quiet, file), called),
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
    if let Node::Stored(inode) = node
        && crate::memory_files::say_name(quiet, inode, text)
    {
        return Ok(());
    }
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
    match follow(quiet, me.worker, me.thread.home().get(), bytes).unpack() {
        Ok(goal) => say_file(quiet, text, goal.named(), goal.name(), called),
        // As it was given. Links in it stay, because only the host knows those in its folder.
        Err(Refusal::Outside) => {
            text.copy(path.part(0, bytes));
            Ok(())
        }
        Err(Refusal::Errno(_)) => {
            text.copy(path.part(0, bytes));
            // `say_program` may have found a file without a name.
            if !says_gone(path.part(0, bytes)) {
                say!(text, " (deleted)");
            }
            Ok(())
        }
        Err(elsewhere) => Err(elsewhere.into()),
    }
}
/// Where a path from the root leads that is in the first place of the Worker's area. `looks` is the process that asks.
#[inline(never)]
fn follow(quiet: Quiet, worker: Owner, looks: Slot, bytes: u32) -> Packed<Result<Goal, Refusal>> {
    let (area, start) = (worker.area(), Node::ROOT);
    // Neither the links on the way to this one count, nor those of an earlier try.
    count_links_anew(area);
    walk_all(quiet, area, looks, Uid::ROOT, Gid::ROOT, start, bytes, true)
}
/// Whether this is `/ (deleted)`, which stands for a file without a name.
#[inline(always)]
fn says_gone(path: &Bytes) -> bool {
    const START: u64 = u64::from_le_bytes(*b"/ (delet");
    const END: u64 = u64::from_le_bytes(*b"deleted)");
    const BYTES: u32 = "/ (deleted)".len() as u32;
    const TO_END: u32 = BYTES - size_of::<u64>() as u32;
    path.len() == BYTES && path.long(0) == START && path.long(TO_END) == END
}
/// Puts the path of the program that `process` begins on the stage, and answers how long it is. The process has given another path,
/// which is where `follow` takes it from. Nothing when that leads nowhere, or not from here.
#[inline(always)]
pub fn say_program(quiet: Quiet, worker: Owner, process: Slot, bytes: u32) -> Option<u32> {
    can_be_path(bytes).ok()?;
    let goal = follow(quiet, worker, process, bytes).unpack().ok()?;
    let text = Text::begin(worker);
    let said = match say_file(quiet, text, goal.named(), goal.name(), None) {
        // Names can't change now, so this holds.
        Err(Unsaid::Unnamed(file)) => {
            let called = Some(Called::look(file));
            say_file(quiet, text, goal.named(), goal.name(), called)
        }
        said => said,
    };
    said.ok()?;
    TextBytes::of(text).ok().map(|TextBytes(bytes)| bytes)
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
        Some(FileKind::Tty | FileKind::Master) => terminals::say_name(text, row),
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
