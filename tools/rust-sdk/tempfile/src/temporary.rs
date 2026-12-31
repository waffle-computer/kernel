use crate::errors::expect;
use std::fs::{self, File};
use std::io::{self, ErrorKind, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::Path;
use tempfile::{Builder, NamedTempFile, TempDir, tempdir_in, tempfile, tempfile_in};

fn named(directory: &Path, contents: &[u8]) -> io::Result<NamedTempFile> {
    let mut file = NamedTempFile::new_in(directory)?;
    file.write_all(contents)?;
    Ok(file)
}

fn round_trip(mut file: File) -> io::Result<()> {
    file.write_all(b"anonymous")?;
    file.seek(SeekFrom::Start(2))?;
    let mut text = String::new();
    file.read_to_string(&mut text)?;
    assert_eq!(text, "onymous");
    // No name is left to find the file by.
    assert_eq!(file.metadata()?.nlink(), 0);
    Ok(())
}

fn anonymous(directory: &Path) -> io::Result<()> {
    round_trip(tempfile()?)?;
    round_trip(tempfile_in(directory)?)?;
    assert_eq!(fs::read_dir(directory)?.count(), 0);
    expect(tempfile_in(directory.join("missing")), libc::ENOENT);
    Ok(())
}

fn reopen(directory: &Path) -> io::Result<()> {
    let file = named(directory, b"shared")?;
    assert_eq!(
        file.as_file().metadata()?.permissions().mode() & 0o777,
        0o600
    );
    let mut text = String::new();
    file.reopen()?.read_to_string(&mut text)?;
    assert_eq!(text, "shared");

    // Another file under the same name has a different inode, which rustix::fs::fstat tells apart.
    fs::rename(file.path(), directory.join("moved"))?;
    fs::write(file.path(), b"impostor")?;
    let error = file.reopen().unwrap_err();
    assert_eq!(error.kind(), ErrorKind::NotFound);
    assert!(error.to_string().contains("replaced"), "{error}");
    fs::remove_file(directory.join("moved"))
}

fn persist(directory: &Path) -> io::Result<()> {
    let target = directory.join("target");
    let file = named(directory, b"first")?;
    let old = file.path().to_owned();
    let mut kept = file.persist(&target)?;
    assert!(!old.exists());
    kept.write_all(b" and more")?;
    drop(kept);
    assert_eq!(fs::read(&target)?, b"first and more");
    named(directory, b"second")?.persist(&target)?;
    assert_eq!(fs::read(&target)?, b"second");

    // A failed persist returns the file with its name and contents.
    let error = named(directory, b"third")?
        .persist(directory.join("missing/target"))
        .unwrap_err();
    expect::<()>(Err(error.error), libc::ENOENT);
    assert_eq!(fs::read(error.file.path())?, b"third");
    let folder = directory.join("folder");
    fs::create_dir(&folder)?;
    let error = error.file.persist(&folder).unwrap_err();
    expect::<()>(Err(error.error), libc::EISDIR);

    let error = error.file.persist_noclobber(&target).unwrap_err();
    expect::<()>(Err(error.error), libc::EEXIST);
    assert_eq!(fs::read(&target)?, b"second");
    let old = error.file.path().to_owned();
    let fresh = directory.join("fresh");
    error.file.persist_noclobber(&fresh)?;
    assert!(!old.exists());
    assert_eq!(fs::read(&fresh)?, b"third");
    assert_eq!(fs::metadata(&fresh)?.nlink(), 1);

    fs::remove_file(target)?;
    fs::remove_file(fresh)?;
    fs::remove_dir(folder)
}

fn directories(parent: &Path) -> io::Result<()> {
    let folder = Builder::new()
        .prefix("batch-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(parent)?;
    let path = folder.path().to_owned();
    assert_eq!(fs::metadata(&path)?.permissions().mode() & 0o777, 0o700);
    fs::create_dir(path.join("nested"))?;
    fs::write(path.join("nested/file"), b"data")?;
    folder.close()?;
    assert!(!path.exists());

    // The default location is the one the system names, not the working directory.
    let folder = TempDir::new()?;
    assert!(folder.path().starts_with(std::env::temp_dir()));
    let path = folder.keep();
    assert!(path.is_dir());
    fs::remove_dir(path)?;
    let error = tempdir_in(parent.join("missing")).unwrap_err();
    assert_eq!(error.kind(), ErrorKind::NotFound);
    Ok(())
}

pub fn check() -> io::Result<()> {
    let folder = tempdir_in(std::env::current_dir()?)?;
    let path = folder.path().to_owned();
    anonymous(&path)?;
    reopen(&path)?;
    persist(&path)?;
    directories(&path)?;
    assert_eq!(fs::read_dir(&path)?.count(), 0);
    drop(folder);
    assert!(!path.exists());
    Ok(())
}
