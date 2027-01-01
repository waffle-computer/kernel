/*
 * A child that begins in a function of its own, in a copy of the memory. On Linux `fork` gives that. In WebAssembly a program
 * asks the kernel for it, here without the C library, so that one that nobody has prepared can do it too. It needs the entrance
 * for threads, so a program with this names <pthread.h>.
 */
#include <errno.h>
#include <stdint.h>
#include <sys/types.h>
#include <unistd.h>

#ifdef __wasm__
enum { ENTER_CRITICAL = 6, LEAVE_CRITICAL = 8 };
/* What the entrance reads. */
struct start_args {
  void *stack, *tls_base;
  void *(*start)(void *);
  void *argument;
};
struct child_call {
  int (*child)(void *);
  void *argument;
};
__attribute__((import_module("runtime_proc"), import_name("signal"))) extern int proc_signal(int signal, int mode);
__attribute__((import_module("runtime_proc"), import_name("fork_call"))) extern int proc_fork_call(struct start_args *record);
/* Nothing else brings it along when a program starts no thread. */
extern void wasi_thread_start(int thread, void *record);
__attribute__((used)) static void (*const entrance)(int, void *) = wasi_thread_start;

static inline void *stack_now(void) {
  void *stack;
  __asm__(".globaltype __stack_pointer, i32\nglobal.get __stack_pointer\nlocal.set %0" : "=r"(stack));
  return stack;
}
static void *in_child(void *given) {
  struct child_call *call = given;
  proc_signal(0, LEAVE_CRITICAL);
  _exit(call->child(call->argument));
}
__attribute__((noinline)) static pid_t fork_call(int (*child)(void *), void *argument) {
  struct child_call call = {child, argument};
  struct start_args record = {stack_now(), __builtin_wasm_tls_base(), in_child, &call};
  proc_signal(0, ENTER_CRITICAL);
  int result = proc_fork_call(&record);
  proc_signal(0, LEAVE_CRITICAL);
  if (result >= 0) return result;
  errno = -result;
  return -1;
}
#else
static pid_t fork_call(int (*child)(void *), void *argument) {
  pid_t pid = fork();
  if (pid != 0) return pid;
  _exit(child(argument));
}
#endif
