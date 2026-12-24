//! The end of a path: its last name, and the directory that this name is in. For the calls that make, move and remove names. They
//! look at it with the lock, and then no name changes.
use crate::path::*;
use crate::proc;
use crate::stat::Question;
use abi::Refusal;
use abi::layout::{Errno, FileType, may, mode_flag};
use ground::bytes::Bytes;
use ground::ids::{EntryId, InodeId, Node, ProcId, Slot};
use ground::lock::Quiet;
use ground::packed::Packed;
use ground::tables::area::{Area, Side};
use ground::tables::processes::{Gid, Uid};

/// What a path ends with.
#[derive(Clone, Copy)]
pub enum Last {
    /// The path has only slashes.
    Nothing,
    /// `.`
    Here,
    /// `..`
    Above,
    Name(Name<'static>),
}
#[derive(Clone, Copy)]
pub struct Leaf {
    /// The directory. Whoever asks may search it.
    pub parent: Node,
    pub last: Last,
    /// Where the path ends without the slashes behind the last name.
    end: u32,
    /// There is a slash behind the name, which asks for a directory.
    pub has_slash: bool,
}
impl Leaf {
    /// Of a path that is laid out in the Worker's area. The name stays there until the next one is.
    #[inline(always)]
    pub fn of(quiet: Quiet, question: Question) -> Result<Leaf, Refusal> {
        let Question {
            area,
            who,
            thread,
            start,
            bytes,
            ..
        } = question;
        let looks = thread.home().get();
        let path = area.path(Side::First);
        let end = without_slashes(path, bytes);
        let from = last_name(path, end);
        let parent = parent_of(quiet, area, looks, who.uid, who.gid, start, from).unpack()?;
        let name = path.part(from, end - from);
        if name.len() > LONGEST_NAME {
            return Err(Errno::ENAMETOOLONG.into());
        }
        Ok(Leaf {
            parent,
            last: Last::of(name),
            end,
            has_slash: end < bytes,
        })
    }
    /// The directory, for a call that changes names. Nobody can change any in `/proc`, see `why_not`.
    #[inline(always)]
    pub fn in_store(
        self,
        quiet: Quiet,
        question: Question,
        there: Errno,
    ) -> Result<InodeId, Refusal> {
        match self.parent {
            Node::Stored(inode) => Ok(inode),
            Node::Computed(_) => Err(self.why_not(quiet, question, there)),
        }
    }
    /// Why nothing happens to a name in `/proc`: `there` when it exists, or why it doesn't. `question` has led here, and its path is
    /// still laid out.
    #[inline(always)]
    pub fn why_not(self, quiet: Quiet, question: Question, there: Errno) -> Refusal {
        let Question {
            area,
            who: Who { uid, gid },
            thread,
            start,
            ..
        } = question;
        let looks = thread.home().get();
        let walked = walk_all(quiet, area, looks, uid, gid, start, self.end, false);
        walked.unpack().err().unwrap_or(there.into())
    }
}
impl Last {
    #[inline(always)]
    fn of(name: &'static Bytes) -> Last {
        if name.is_empty() {
            return Last::Nothing;
        }
        match Dots::of(name) {
            Dots::Here => Last::Here,
            Dots::Above => Last::Above,
            Dots::Neither => Last::Name(Name::new(name)),
        }
    }
}
/// The entry of a directory with this name, if there is one. `NotHere` when the name may be on disk, and `FromPage` when it may
/// still come.
#[inline(always)]
pub fn entry_of(
    _: Quiet,
    area: &Area,
    parent: InodeId,
    name: Name,
) -> Result<Option<EntryId>, Refusal> {
    // Nobody changes anything now, so a chain without an end means that the tables are wrong. TypeScript says what it finds.
    let entry = name.find(parent).map_err(|_| Refusal::NotHere)?;
    if entry.is_some() {
        return Ok(entry);
    }
    match missing(area, parent, name) {
        Refusal::Errno(Errno::ENOENT) => Ok(None),
        elsewhere => Err(elsewhere),
    }
}

/// The directory that a path without its last name leads to. That name begins at `name`.
#[inline(never)]
fn parent_of(
    quiet: Quiet,
    area: &'static Area,
    looks: Slot,
    uid: Uid,
    gid: Gid,
    start: Node,
    name: u32,
) -> Packed<Result<Node, Refusal>> {
    let parent = match name {
        0 => Ok(start),
        1 => Ok(Node::ROOT),
        // Without the slash before the name, which the walk puts there again.
        _ => walk_all(quiet, area, looks, uid, gid, start, name - 1, true).unpack(),
    };
    Packed::new(parent.and_then(|parent| match parent {
        Node::Stored(parent) => searched(parent, Who { uid, gid }),
        Node::Computed(parent) => searched_there(quiet, uid, parent),
    }))
}
/// The root of `/proc` is the only directory there that is in the store.
#[inline(always)]
fn searched(directory: InodeId, who: Who) -> Result<Node, Refusal> {
    let row = directory.row();
    let mode = row.mode().get();
    if !mode.is(FileType::Dir) {
        return Err(Errno::ENOTDIR.into());
    }
    if !who.may(row, mode, may::SEARCH) {
        return Err(Errno::EACCES.into());
    }
    Ok(if mode.has(mode_flag::NAMES_COMPUTED) {
        Node::Computed(ProcId::TOP)
    } else {
        Node::Stored(directory)
    })
}
#[inline(always)]
fn searched_there(quiet: Quiet, uid: Uid, directory: ProcId) -> Result<Node, Refusal> {
    if !proc::is_directory(directory) {
        return Err(Errno::ENOTDIR.into());
    }
    if !proc::may_search(quiet, uid, directory) {
        return Err(Errno::EACCES.into());
    }
    Ok(Node::Computed(directory))
}
#[inline(always)]
fn without_slashes(path: &Bytes, mut end: u32) -> u32 {
    while end > 1 && path.byte(end - 1) == SLASH {
        end -= 1;
    }
    end
}
/// Where the last name before `end` begins.
#[inline(always)]
fn last_name(path: &Bytes, end: u32) -> u32 {
    let mut from = end;
    while from > 0 && path.byte(from - 1) != SLASH {
        from -= 1;
    }
    from
}
