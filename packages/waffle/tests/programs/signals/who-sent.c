/* What `sigwaitinfo` says of a signal's sender, right after a signal of the other kind: for the process, or for one thread. */
#include "common.h"
#include <pthread.h>
#ifdef __linux__
#include <sys/syscall.h>
#endif

/* That of glibc says of every signal from a thread that `kill` has sent it. So this asks Linux itself. */
static int wait_for(const sigset_t *wanted, siginfo_t *info) {
#ifdef __linux__
  return syscall(SYS_rt_sigtimedwait, wanted, info, NULL, 8);
#else
  return sigwaitinfo(wanted, info);
#endif
}
static int keeps[2];
/* It blocks all signals, so none is for it. */
static void *stay(void *none) {
  char byte;
  read(keeps[0], &byte, 1);
  return none;
}
static const char *sender(const siginfo_t *info) {
  if (info->si_code == SI_USER) return "kill";
  if (info->si_code == SI_TKILL) return info->si_pid == getpid() ? "one of its own threads" : "a thread of nobody";
  return "somebody else";
}
static siginfo_t handled;
static void note(int signal, siginfo_t *info, void *context) { handled = *info; }

static void to_process(int signal) { send_to(getpid(), signal); }
static void to_thread(int signal) { pthread_kill(pthread_self(), signal); }
/* `SIGUSR1` is blocked and waits for `sigwaitinfo`. */
static void takes(const char *before, void (*sends)(int)) {
  sigset_t wanted;
  siginfo_t info;
  sigemptyset(&wanted);
  sigaddset(&wanted, SIGUSR1);
  memset(&info, 0, sizeof info);
  sends(SIGUSR1);
  int signal = wait_for(&wanted, &info);
  printf("%s: %d from %s\n", before, signal, sender(&info));
}
/* `SIGUSR2` has a handler, which has run when this returns. */
static void handles(void (*sends)(int)) {
  memset(&handled, 0, sizeof handled);
  sends(SIGUSR2);
  while (handled.si_signo == 0) rest(1);
  printf("a handler: %d from %s\n", handled.si_signo, sender(&handled));
}

int main(void) {
  struct sigaction action = {.sa_sigaction = note, .sa_flags = SA_SIGINFO};
  sigset_t all, second;
  pthread_t thread;
  begin();
  pipe(keeps);
  sigaction(SIGUSR2, &action, NULL);
  sigfillset(&all);
  pthread_sigmask(SIG_BLOCK, &all, NULL);
  pthread_create(&thread, NULL, stay, NULL);
  sigemptyset(&second);
  sigaddset(&second, SIGUSR2);
  pthread_sigmask(SIG_UNBLOCK, &second, NULL);

  takes("first", to_process);
  takes("after kill", to_thread);
  takes("after pthread_kill", to_process);
  handles(to_thread);
  takes("after that handler", to_process);
  handles(to_process);
  takes("after that handler", to_thread);
  write(keeps[1], "x", 1);
  pthread_join(thread, NULL);
  return 0;
}
