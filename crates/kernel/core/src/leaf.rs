//! The end of a path: its last name, and the directory that this name is in. For the calls that make, move and remove names. They
//! look at it with the lock, and then no name changes.
use crate::path::*;
use crate::stat::Question;
use abi::Refusal;
use abi::layout::{Errno, FileType, may};
use ground::bytes::Bytes;
use ground::edit::Edit;
use ground::ids::{EntryId, InodeId};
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
    pub parent: InodeId,
    pub last: Last,
    /// There is a slash behind the name, which asks for a directory.
    pub has_slash: bool,
}
impl Leaf {
    /// Of a path that is laid out in the Worker's area. The name stays there until the next one is.
    #[inline(always)]
    pub fn of(_: Quiet, question: Question) -> Result<Leaf, Refusal> {
        Leaf::at(question.area, question.who, question.start, question.bytes)
    }
    /// The same for whoever looks for `who`.
    #[inline(always)]
    pub fn at(area: &'static Area, who: Who, start: InodeId, bytes: u32) -> Result<Leaf, Refusal> {
        let path = area.path(Side::First);
        let end = without_slashes(path, bytes);
        let from = last_name(path, end);
        let parent = parent_of(area, who.uid, who.gid, start, from).unpack()?;
        Ok(Leaf {
            parent,
            last: Last::of(path.part(from, end - from)),
            has_slash: end < bytes,
        })
    }
}
impl Last {
    #[inline(always)]
    pub fn of(name: &'static Bytes) -> Last {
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
/// The entry of a directory with this name, if there is one. `NotHere` when the name may still come.
#[inline(always)]
pub fn entry_of(edit: Edit, parent: InodeId, name: Name) -> Result<Option<EntryId>, Refusal> {
    entry_with(edit.worker().area(), parent, name)
}
/// What this name leads to there.
#[inline(always)]
pub fn child_with(area: &Area, parent: InodeId, name: Name) -> Result<Option<InodeId>, Refusal> {
    match entry_with(area, parent, name)? {
        Some(entry) => entry.row().child().get().ok_or(Refusal::NotHere).map(Some),
        None => Ok(None),
    }
}
#[inline(always)]
fn entry_with(area: &Area, parent: InodeId, name: Name) -> Result<Option<EntryId>, Refusal> {
    if name.text.len() > LONGEST_NAME {
        return Err(Errno::ENAMETOOLONG.into());
    }
    // Nobody changes anything now, so a chain without an end means that the tables are wrong. TypeScript says what it finds.
    let entry = name.find(parent).map_err(|_| Refusal::NotHere)?;
    if entry.is_some() {
        return Ok(entry);
    }
    match missing(area, parent, parent.row().mode().get()) {
        Refusal::Errno(Errno::ENOENT) => Ok(None),
        elsewhere => Err(elsewhere),
    }
}

#[inline(never)]
pub fn walk_locked(
    area: &'static Area,
    uid: Uid,
    gid: Gid,
    start: InodeId,
    bytes: u32,
    follow: bool,
) -> Packed<Result<Goal, Refusal>> {
    let mut walk = Walk::new(area, Who { uid, gid }, Everywhere);
    let walked = walk.follow(start, bytes, follow);
    let name = walk.name;
    Packed::new(
        walked
            .map(|inode| Goal { inode, name })
            .map_err(|miss| match miss {
                Miss::Refused(refusal) => refusal,
                // As in `entry_of`.
                Miss::Torn => Refusal::NotHere,
            }),
    )
}
/// The directory that a path without its last name leads to. That name begins at `name`.
#[inline(never)]
fn parent_of(
    area: &'static Area,
    uid: Uid,
    gid: Gid,
    start: InodeId,
    name: u32,
) -> Packed<Result<InodeId, Refusal>> {
    let parent = match name {
        0 => Ok(start),
        1 => Ok(InodeId::ROOT),
        // Without the slash before the name, which the walk puts there again.
        _ => {
            let walked = walk_locked(area, uid, gid, start, name - 1, true).unpack();
            walked.map(|goal| goal.inode)
        }
    };
    Packed::new(parent.and_then(|parent| searched(parent, Who { uid, gid })))
}
/// The directory, when it is one that `who` may search.
#[inline(always)]
pub fn searched(directory: InodeId, who: Who) -> Result<InodeId, Refusal> {
    let row = directory.row();
    let mode = row.mode().get();
    if !mode.is(FileType::Dir) {
        return Err(Errno::ENOTDIR.into());
    }
    if who.may(row, mode, may::SEARCH) {
        Ok(directory)
    } else {
        Err(Errno::EACCES.into())
    }
}
#[inline(always)]
pub fn without_slashes(path: &Bytes, mut end: u32) -> u32 {
    while end > 1 && path.byte(end - 1) == SLASH {
        end -= 1;
    }
    end
}
/// Where the last name before `end` begins.
#[inline(always)]
pub fn last_name(path: &Bytes, end: u32) -> u32 {
    let mut from = end;
    while from > 0 && path.byte(from - 1) != SLASH {
        from -= 1;
    }
    from
}
