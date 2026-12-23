//! The few things that only JavaScript can do. None of them is called while this Worker has the lock.
#[link(wasm_import_module = "host")]
unsafe extern "C" {
    #[link_name = "now"]
    fn host_now() -> f64;
    #[link_name = "woken"]
    fn host_woken(slot: i32);
    #[link_name = "notes"]
    fn host_notes();
}
/// Milliseconds since the epoch, as the tables have them.
pub fn now() -> f64 {
    unsafe { host_now() }
}
/// A process of this Worker may go on. Its stack is a promise of this Worker.
pub fn woken(slot: i32) {
    unsafe { host_woken(slot) }
}
/// The page has left something to do.
#[inline(never)]
pub fn notes() {
    unsafe { host_notes() }
}
