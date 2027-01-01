use chrono::{Local, Utc};
use std::fs;
use std::os::unix::fs::{MetadataExt, symlink};
use std::time::SystemTime;
use walkdir::WalkDir;
use walkdir::os::unix::DirEntryExt;

mod children;
mod events;
mod posix;
mod processors;

fn clock() {
    // SAFETY: No other thread runs before `processors::check`, and nothing holds environment pointers.
    unsafe { std::env::set_var("TZ", "NPT-5:45") };
    let now = Utc::now();
    assert_eq!(chrono::DateTime::<Utc>::from(SystemTime::from(now)), now);
    let local = Local::now();
    assert_eq!(local.format("%:z").to_string(), "+05:45");
    let epoch = chrono::DateTime::UNIX_EPOCH.with_timezone(&Local);
    println!("chrono {}", epoch.to_rfc3339());
}

fn walk() -> Result<(), Box<dyn std::error::Error>> {
    fs::create_dir_all("tree/sub")?;
    fs::write("tree/sub/file", "contents")?;
    posix::directory()?;
    symlink("sub", "tree/link")?;
    let mut paths = Vec::new();
    for entry in WalkDir::new("tree") {
        let entry = entry?;
        let metadata = fs::symlink_metadata(entry.path())?;
        assert_eq!(entry.ino(), metadata.ino());
        assert_eq!(entry.file_type().is_symlink(), metadata.is_symlink());
        assert_eq!(entry.file_type().is_dir(), metadata.is_dir());
        assert_eq!(entry.file_type().is_file(), metadata.is_file());
        paths.push(entry.path().to_owned());
    }
    paths.sort();
    for path in paths {
        println!("walkdir {}", path.display());
    }
    fs::remove_dir_all("tree")?;
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    clock();
    posix::check()?;
    events::check()?;
    children::check()?;
    walk()?;
    // This starts threads, so no fork may follow.
    processors::check();
    Ok(())
}
