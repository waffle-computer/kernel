/*
 * The `vfork` of the kernel, as a program asks for it. Not every version of the C library has it, and in a program with threads
 * `vfork` is a `fork` there.
 */
#include <errno.h>
#include <stdint.h>
#include <sys/types.h>

enum { ENTER_VFORK = 6 | 0x400, LEAVE_VFORK = 8 };
#define CALL(module, name) __attribute__((import_module(module), import_name(name)))
CALL("runtime_proc", "signal") extern int32_t proc_signal(int32_t signal, int32_t mode);
CALL("runtime_proc", "fork_reserve") extern int32_t proc_fork_reserve(void);
CALL("runtime_proc", "fork_resume") extern int32_t proc_fork_resume(void);
/* Both have their names from the library, whose `fork` uses them too. A program may have this import only once. */
CALL("wafflify", "suspend") extern int32_t __wafflify_suspend(int32_t arena, int32_t length);
extern unsigned char __waffle_fork_arena[1 << 16];

/* The child goes on in the frame of whoever calls it, so it has none of its own. */
__attribute__((always_inline)) static inline pid_t kernel_vfork(void) {
  proc_signal(0, ENTER_VFORK);
  int32_t result = proc_fork_reserve();
  if (result >= 0) {
    __wafflify_suspend((int32_t)(uintptr_t)__waffle_fork_arena, sizeof __waffle_fork_arena);
    result = proc_fork_resume();
  }
  proc_signal(0, LEAVE_VFORK);
  errno = result < 0 ? -result : 0;
  return result < 0 ? -1 : result;
}
