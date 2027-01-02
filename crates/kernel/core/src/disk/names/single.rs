//! Only the disk Worker moves a name between memory and the table. It remembers the next
//! name to look at. Programs can remove that name and reuse its row between two visits.
use super::{Given, PROGRAMS_SHARE, let_name_go, may_go, named_once_more, put_entry, put_file};
use crate::disk::away::{remove, table_of};
use crate::disk::cache::{inode_at, is_still};
use crate::disk::listings::is_still_named;
use crate::disk::{Done, WORD, begin};
use crate::path::Name;
use abi::layout::{Absent, Errno, FileType};
use abi::{Answer, Refusal};
use ground::edit::{Names, edit};
use ground::free::Listed;
use ground::ids::{EntryId, InodeId};
use ground::word::Named;

#[inline(always)]
fn still_there(directory: InodeId, entry: i32, cookie: i32) -> Option<EntryId> {
    EntryId::from_word(entry).filter(|id| is_still_named(id.row(), directory, cookie))
}

/// One saved name and its file are on the stage. The answer is its file's row, or zero
/// if the directory no longer has a table or the name has already come.
#[unsafe(no_mangle)]
pub extern "C" fn put_one_name(
    caller: u32,
    inode: i32,
    file: u32,
    before: i32,
    cookie: i32,
    missing: bool,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let stage = me.area().disk_stage();
    let directory = inode_at(inode);
    edit(&mut outside, me, |edit| {
        let Some(table) = table_of(*edit, directory, file) else {
            return Ok::<_, Refusal>(Done(0));
        };
        if missing {
            // The tree was readable but didn't have the name promised by this table.
            ground::broken(ground::Place::TornNameTable, directory.number());
        }
        let given = Given::at(stage, 0);
        let hash = Name::new(given.name).hash;
        if !table.has(hash, given.cookie) {
            return Ok(Done(0));
        }
        if !given.has_room(edit.quiet()) {
            return Err(Errno::ENOSPC.into());
        }
        let before = still_there(directory, before, cookie);
        let child = match given.row {
            Some(child) => named_once_more(edit, child, given.file),
            None => put_file(edit, stage, given, directory),
        };
        edit.open_names(Names::Come, directory, child);
        remove(edit, table, hash, given.cookie);
        put_entry(edit, given, child, Some((directory, before)));
        Ok(Done(child.number()))
    })
    .into()
}

/// Look at most `most` names starting at the remembered one, circling once at most.
/// The first two words of the stage are the next entry and its cookie. ENOSPC asks
/// for a larger or freshly filled table. Earlier names have already left in that case.
#[unsafe(no_mangle)]
pub extern "C" fn let_some_go(
    caller: u32,
    inode: i32,
    file: u32,
    keep: i32,
    from: i32,
    cookie: i32,
    left: u32,
    most: u32,
    files: u32,
    entries: u32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let (directory, keep) = (inode_at(inode), InodeId::from_word(keep));
    let made = me.area().free_rows().none();
    let stage = me.area().disk_stage();
    edit(&mut outside, me, |edit| {
        let row = directory.row();
        if !is_still(directory, file)
            || !row.mode().get().is(FileType::Dir)
            || row.absent().is(Absent::All)
        {
            return Ok::<_, Refusal>(Done(0));
        }
        let table = table_of(*edit, directory, file);
        let mut next = still_there(directory, from, cookie).or(row.first().get());
        let programs = row.count().get() <= InodeId::count() / PROGRAMS_SHARE;
        let here = row.count().get() - row.away_count().get();
        let mut looked = 0;
        let mut full = false;
        while let Some(entry) = next {
            if looked >= most.min(here) || row.count().get() - row.away_count().get() <= left {
                break;
            }
            if made.inodes().get() >= files && made.entries().get() >= entries {
                break;
            }
            let after = entry.row().next().get();
            if may_go(entry, keep, programs) {
                // Give a whole directory its table only if at least one name can leave.
                full = table.is_none() || !let_name_go(edit, directory, entry, made, table);
                edit.savepoint();
            }
            if full {
                break;
            }
            next = after.or_else(|| row.first().get());
            looked += 1;
        }
        stage.put_word(0, next.map_or(0, EntryId::number));
        stage.put_word(
            WORD,
            next.map_or(0, |entry| entry.row().cookie().get() as u32),
        );
        if full {
            return Err(Errno::ENOSPC.into());
        }
        Ok(Done(looked))
    })
    .into()
}
