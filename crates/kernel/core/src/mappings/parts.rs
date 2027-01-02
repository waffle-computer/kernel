//! Keep parts in file order. Inserting a hole never splits an existing part,
//! even if the new request starts in its middle.
use super::ranges::{Range, Space};
use super::{CREATING, change_flags};
use crate::names::use_less;
use abi::layout::{Errno, FileType, MemoryObjectKind, mode_flag};
use abi::mappings::{PIECE, PartState, flags};
use ground::edit::Edit;
use ground::free::{Fresh, Table};
use ground::ids::{InodeId, MemoryId, MemoryMapId, MemoryObjectId};
use ground::lock::Locked;
use ground::tables::global;
use ground::tables::mappings::{MemoryMap, MemoryPart};
use ground::tables::memory_objects::MemoryObject;
use ground::tables::store::Mode;
use ground::word::{OrZero, Word};

#[inline(always)]
pub(super) fn file_for(
    edit: Edit,
    inode: InodeId,
    known: Option<MemoryObjectId>,
) -> Result<MemoryObjectId, Errno> {
    if let Some(id) = known {
        return Ok(id);
    }
    let fresh = MemoryObjectId::first(MemoryObjectId::MOST)
        .find_map(|id| Fresh::of(edit.quiet(), id))
        .ok_or(Errno::ENOMEM)?;
    let id = fresh.id();
    edit.open(inode);
    let mode = inode.row().mode();
    edit.set(
        mode,
        Mode::new(
            FileType::File,
            mode.get().bits() | mode_flag::MEMORY_OBJECT as u32,
        ),
    );
    edit.set(id.row().kind(), MemoryObjectKind::File);
    edit.fill(fresh.field(MemoryObject::file), Some(inode));
    edit.fill(fresh.field(MemoryObject::seals), 0);
    edit.fill(fresh.field(MemoryObject::name), None);
    edit.fill(fresh.field(MemoryObject::parts), None);
    edit.fill(fresh.field(MemoryObject::writers), 0);
    edit.fill(fresh.field(MemoryObject::waiters), 0);
    edit.fill(fresh.field(MemoryObject::turns), 0);
    Ok(id)
}

type Link = Word<OrZero<MemoryObjectId>>;

#[inline(always)]
fn insert(
    locked: Locked,
    fresh: Fresh<MemoryObjectId>,
    file: MemoryObjectId,
    link: &Link,
    gap: Range,
) {
    let id = fresh.id();
    // Readers scan without the lock. Publish the bound first so an undo removes the part before lowering it.
    let high = global::part_high();
    let after = id.index() + 1;
    if after > high.get() {
        locked.set(high, after);
        locked.confirm(high);
    }
    locked.set(id.row().kind(), MemoryObjectKind::Part);
    locked.fill(fresh.part_field(MemoryPart::of_file), Some(file));
    locked.fill(fresh.part_field(MemoryPart::from), gap.from);
    locked.fill(fresh.part_field(MemoryPart::pieces), gap.end - gap.from);
    locked.fill(fresh.part_field(MemoryPart::next_of_file), link.get());
    locked.fill(fresh.part_field(MemoryPart::maps), None);
    locked.fill(fresh.part_field(MemoryPart::state), PartState::Asked);
    locked.fill(fresh.part_field(MemoryPart::filled), 0);
    locked.fill(fresh.part_field(MemoryPart::busy), 0);
    locked.fill(fresh.part_field(MemoryPart::brings), 0);
    locked.fill(fresh.part_field(MemoryPart::saved), 0);
    for word in id.part().known() {
        locked.set(word, 0);
    }
    locked.set(link, Some(id));
}

#[inline(always)]
fn link_copy(
    locked: Locked,
    fresh: Fresh<MemoryMapId>,
    part: MemoryObjectId,
    memory: MemoryId,
    space: Space,
    bits: u32,
) {
    let maps = part.part().maps();
    locked.set(fresh.id().row().part(), Some(part));
    locked.fill(fresh.field(MemoryMap::memory), Some(memory));
    locked.fill(fresh.field(MemoryMap::address), space.copy);
    locked.fill(fresh.field(MemoryMap::twin), space.twin);
    locked.fill(fresh.field(MemoryMap::next_of_part), maps.get());
    locked.fill(fresh.field(MemoryMap::next_of_memory), None);
    locked.fill(fresh.field(MemoryMap::count), 1);
    locked.fill(fresh.field(MemoryMap::seen), 0);
    locked.fill(fresh.field(MemoryMap::brought), 0);
    change_flags(locked, fresh.id(), bits | flags::CHANGING | CREATING);
    locked.set(maps, Some(fresh.id()));
}

#[inline(always)]
pub(super) fn attach(
    locked: Locked,
    file: MemoryObjectId,
    memory: MemoryId,
    range: Range,
    space: Space,
    may: bool,
) -> Result<MemoryMapId, Errno> {
    let mut link = file.row().parts();
    if link.is(None) && !has_refused(file) {
        let inode = file.row().file().get().ok_or(Errno::EIO)?;
        locked.add(inode.row().opens(), 1);
    }
    let mut objects = MemoryObjectId::first(MemoryObjectId::MOST);
    let mut maps = MemoryMapId::first(MemoryMapId::MOST);
    let mut cursor = range.from;
    let mut next = memory.row().maps();
    let after = next.get();
    let mut writers = 0;
    for _ in 0..MemoryObjectId::MOST {
        let at = link.get();
        let from = at.map_or(range.end, |id| id.part().from().get());
        if from < cursor {
            link = at.ok_or(Errno::EIO)?.part().next_of_file();
            continue;
        }
        let part = if from == cursor {
            at.ok_or(Errno::EIO)?
        } else {
            let gap = Range {
                from: cursor,
                end: from.min(range.end),
            };
            let fresh = objects
                .find_map(|id| Fresh::of(locked.quiet(), id))
                .ok_or(Errno::ENOMEM)?;
            insert(locked, fresh, file, link, gap);
            fresh.id()
        };
        let offset = (cursor - range.from) * PIECE;
        cursor += part.part().pieces().get();
        let fresh = maps
            .find_map(|id| Fresh::of(locked.quiet(), id))
            .ok_or(Errno::ENOMEM)?;
        let mut bits = if may { flags::MAY_WRITE } else { 0 };
        if cursor == range.end {
            bits |= flags::LAST;
        }
        let addresses = Space {
            copy: space.copy + offset,
            twin: if space.twin == 0 {
                0
            } else {
                space.twin + offset
            },
            capacity: space.capacity,
        };
        link_copy(locked, fresh, part, memory, addresses, bits);
        locked.set(next, Some(fresh.id()));
        next = fresh.id().row().next_of_memory();
        writers += i32::from(may);
        if cursor == range.end {
            locked.set(next, after);
            locked.add(file.row().writers(), writers);
            return memory.row().maps().get().ok_or(Errno::EIO);
        }
        link = part.part().next_of_file();
    }
    Err(Errno::ENOMEM)
}

/// A refused allocation leaves the file list before its callers have all
/// heard the refusal. The file must stay pinned until the last one leaves.
#[inline(always)]
pub(crate) fn unlink_part(
    locked: Locked,
    file: MemoryObjectId,
    part: MemoryObjectId,
) -> Result<(), Errno> {
    let mut link = file.row().parts();
    for _ in 0..MemoryObjectId::MOST {
        let Some(id) = link.get() else { break };
        if id == part {
            locked.set(link, id.part().next_of_file().get());
            locked.set(id.part().next_of_file(), None);
            return Ok(());
        }
        link = id.part().next_of_file();
    }
    Err(Errno::EIO)
}

#[inline(always)]
pub(super) fn forget_file(edit: Edit, file: MemoryObjectId) -> Result<(), Errno> {
    let row = file.row();
    if !row.parts().is(None) || has_refused(file) {
        return Ok(());
    }
    let inode = row.file().get().ok_or(Errno::EIO)?;
    if row.name().is(None) {
        edit.open(inode);
        let mode = inode.row().mode();
        edit.set(mode, mode.get().without(mode_flag::MEMORY_OBJECT));
        edit.set(row.kind(), MemoryObjectKind::Free);
    }
    use_less(*edit, inode);
    Ok(())
}

fn has_refused(file: MemoryObjectId) -> bool {
    MemoryObjectId::first(MemoryObjectId::MOST).any(|id| {
        id.row().kind().is(MemoryObjectKind::Part)
            && id.part().state().is(PartState::Refused)
            && id.part().of_file().is(Some(file))
    })
}
