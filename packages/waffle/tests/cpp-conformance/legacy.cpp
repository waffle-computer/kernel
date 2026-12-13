// An imported call keeps the cleanup live through -Oz. Catching a C++ object
// would also pull in libc++abi's try_table, an invalid mix of EH dialects.
extern "C" __attribute__((import_module("wasi_snapshot_preview1"),
                          import_name("sched_yield"))) int
yield();

struct Cleanup {
  ~Cleanup() { cleaned = true; }
  static inline volatile bool cleaned;
};

int main() {
  Cleanup cleanup;
  return yield();
}
