//! Which line of the source an access comes from. The compiler puts many functions into one, so the name that a function has in
//! the module says little about it. The line tables say for each instruction which line it was, and what that was put into.
use addr2line::Context;
use gimli::{Dwarf, EndianSlice, Error, LittleEndian};
use std::collections::HashMap;

type Bytes<'a> = EndianSlice<'a, LittleEndian>;
/// Sections of a module by their names.
pub type Sections<'a> = HashMap<&'a str, &'a [u8]>;
/// How the names of the sections begin that only a debugger needs.
pub const DEBUG: &str = ".debug_";
/// All files of the core are below this, and it isn't said again.
const ROOT: &str = "crates/kernel/";
/// Every access goes through this crate, so its lines are the least interesting ones.
const GROUND: &str = "ground/";

/// Where an access stands in the source.
#[derive(Default)]
pub struct Place {
    /// The file and the line that ask for it, outside of `ground` where there is one.
    pub line: String,
    /// The functions around it, the innermost first, each with its file: `reads::step_alone`.
    pub within: Vec<String>,
}
pub struct Lines<'a>(Context<Bytes<'a>>);
impl<'a> Lines<'a> {
    pub fn of(sections: &Sections<'a>) -> Result<Lines<'a>, Error> {
        let dwarf = Dwarf::load(|id| {
            let bytes = sections.get(id.name()).copied().unwrap_or_default();
            Ok::<_, Error>(EndianSlice::new(bytes, LittleEndian))
        })?;
        Ok(Lines(Context::from_dwarf(dwarf)?))
    }
    /// `offset` counts from the start of the code section.
    pub fn place(&self, offset: u64) -> Result<Place, Error> {
        let mut frames = self.0.find_frames(offset).skip_all_loads()?;
        let mut place = Place::default();
        while let Some(frame) = frames.next()? {
            let Some(location) = frame.location else {
                continue;
            };
            let Some((_, file)) = location.file.and_then(|file| file.split_once(ROOT)) else {
                continue;
            };
            if place.line.is_empty() || place.line.starts_with(GROUND) {
                place.line = format!("{file}:{}", location.line.unwrap_or_default());
            }
            let Some(function) = frame.function else {
                continue;
            };
            if let Some(name) = plain(&function.raw_name()?) {
                place.within.push(format!("{}::{name}", module_of(file)));
            }
        }
        Ok(place)
    }
}
/// The line tables have only the last part of a function's name, with its types. A closure has none, and counts as the function
/// around it.
fn plain(name: &str) -> Option<&str> {
    let name = name.split('<').next()?;
    if name.is_empty() || name.starts_with('{') {
        None
    } else {
        Some(name)
    }
}
/// `ground/src/tables/files.rs` is `tables::files`, and `core/src/bells/mod.rs` is `bells`.
fn module_of(file: &str) -> String {
    let path = file.split_once("/src/").map_or(file, |(_, path)| path);
    let path = path.strip_suffix(".rs").unwrap_or(path);
    path.strip_suffix("/mod").unwrap_or(path).replace('/', "::")
}

#[cfg(test)]
mod tests {
    use super::{module_of, plain};

    #[test]
    fn a_name_has_no_types() {
        assert_eq!(plain("mask"), Some("mask"));
        assert_eq!(plain("with<u32, waffle_kernel_abi::Stop>"), Some("with"));
        assert_eq!(plain("{closure#0}<i32>"), None);
    }
    #[test]
    fn a_file_is_its_module() {
        assert_eq!(module_of("core/src/reads.rs"), "reads");
        assert_eq!(module_of("core/src/bells/mod.rs"), "bells");
        assert_eq!(module_of("ground/src/tables/files.rs"), "tables::files");
    }
}
