use rand_core::{OsRng, RngCore};

#[cfg(target_os = "waffle")]
mod probe;

type Fill = fn(&mut [u8]) -> Result<(), Option<i32>>;

fn main() {
    let sources: [Fill; 4] = [
        |buf| random02::getrandom(buf).map_err(|e| e.raw_os_error()),
        |buf| random03::fill(buf).map_err(|e| e.raw_os_error()),
        |buf| random04::fill(buf).map_err(|e| e.raw_os_error()),
        |buf| OsRng.try_fill_bytes(buf).map_err(|e| e.raw_os_error()),
    ];
    for fill in sources {
        #[cfg(target_os = "waffle")]
        let before = probe::calls();
        let mut bytes = [0; 512];
        fill(&mut bytes).unwrap();
        let (first, second) = bytes.split_at(256);
        assert_ne!(first, second);
        #[cfg(target_os = "waffle")]
        probe::verify(fill, before);
    }
    #[cfg(target_os = "waffle")]
    println!("getentropy ok");
    #[cfg(not(target_os = "waffle"))]
    println!("host ok");
}
