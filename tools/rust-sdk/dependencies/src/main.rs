use filetime::FileTime;
use std::fs;
use std::io;
use std::os::unix::fs::symlink;

mod sqlite;
mod traces;

fn timestamps() -> io::Result<()> {
    fs::write("original", b"data")?;
    symlink("original", "link")?;
    let file_time = FileTime::from_unix_time(123456, 999_999_999);
    let link_time = FileTime::from_unix_time(789012, 123456789);
    filetime::set_file_mtime("original", file_time)?;
    filetime::set_symlink_file_times("link", link_time, link_time)?;
    let link = fs::symlink_metadata("link")?;
    assert_eq!(FileTime::from_last_modification_time(&link), link_time);
    assert_eq!(FileTime::from_last_access_time(&link), link_time);
    let file = fs::metadata("original")?;
    assert_eq!(FileTime::from_last_modification_time(&file), file_time);
    Ok(())
}

#[cfg(target_family = "wasm")]
fn mappings() -> io::Result<()> {
    use memmap2::{MmapMut, MmapOptions};
    use std::fs::File;

    const PAGE: usize = 65536;
    let mut bytes = MmapMut::map_anon(PAGE)?;
    assert!(bytes.iter().all(|&b| b == 0));
    assert!(bytes.as_ptr().addr().is_multiple_of(PAGE));
    let address = bytes.as_mut_ptr().cast();
    // Waffle rejects executable mappings. A failed change must leave the mapping usable.
    assert_eq!(
        unsafe { libc::mprotect(address, PAGE, libc::PROT_EXEC) },
        -1
    );
    assert_eq!(
        io::Error::last_os_error().raw_os_error(),
        Some(libc::ENOTSUP)
    );
    bytes[0] = 1;
    drop(bytes);
    assert_eq!(unsafe { libc::munmap(address, PAGE) }, -1);
    assert_eq!(
        io::Error::last_os_error().raw_os_error(),
        Some(libc::EINVAL)
    );

    let data = b"snapshot";
    fs::write("short", data)?;
    let file = File::open("short")?;
    // Only this process owns the file. The private mapping includes the zero-filled tail.
    let copy = unsafe { MmapOptions::new().len(PAGE).map_copy_read_only(&file)? };
    assert_eq!(&copy[..data.len()], data);
    assert!(copy[data.len()..].iter().all(|&b| b == 0));
    Ok(())
}

fn compress() {
    let input = b"round trip through a native archive";
    let mut encoded = [0u8; 256];
    let mut decoded = [0u8; 128];
    // The buffers are disjoint. Only a successful compression result is a byte count.
    unsafe {
        let size = zstd_sys::ZSTD_compress(
            encoded.as_mut_ptr().cast(),
            encoded.len(),
            input.as_ptr().cast(),
            input.len(),
            1,
        );
        assert_eq!(zstd_sys::ZSTD_isError(size), 0);
        let written = zstd_sys::ZSTD_decompress(
            decoded.as_mut_ptr().cast(),
            decoded.len(),
            encoded.as_ptr().cast(),
            size,
        );
        assert_eq!(written, input.len());
        assert_eq!(&decoded[..written], input);
    }
}

fn main() -> io::Result<()> {
    timestamps()?;
    #[cfg(target_family = "wasm")]
    {
        mappings()?;
        println!("mappings ok");
    }
    compress();
    traces::check();
    sqlite::rollback();
    println!("unix dependencies ok");
    Ok(())
}
