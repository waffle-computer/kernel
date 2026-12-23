/*
 * Signals 35 to 64. The C libraries keep the numbers from 32 on for themselves, not all the same ones. With an
 * argument it sends several in a row.
 */
#include "common.h"
#include <signal.h>

enum { FIRST = 35, LAST = 64, MOST = 16 };
static volatile sig_atomic_t count;
static volatile sig_atomic_t got[MOST], values[MOST];
static void record(int signal, siginfo_t *info, void *context) {
  if (count == MOST) return;
  got[count] = signal;
  values[count++] = info->si_value.sival_int;
}
static void one(int signal) {
  pid_t child = checked(fork());
  if (child == 0) {
    raise(signal);
    _exit(0);
  }
  printf("%d raised: %s, ", signal, news_of(child));
  child = checked(fork());
  if (child == 0) {
    pause();
    _exit(0);
  }
  send_to(child, signal);
  printf("sent: %s\n", news_of(child));
}

static void in_a_row(void) {
  struct sigaction action = {.sa_sigaction = record, .sa_flags = SA_SIGINFO};
  sigfillset(&action.sa_mask);
  sigset_t set = both_of(40, 41);
  sigprocmask(SIG_BLOCK, &set, NULL);
  for (int signal = 40; signal <= 41; signal++) sigaction(signal, &action, NULL);
  for (int value = 1; value <= 3; value++)
    for (int signal = 41; signal >= 40; signal--) {
      union sigval sent = {.sival_int = value};
      sigqueue(getpid(), signal, sent);
    }
  sigprocmask(SIG_UNBLOCK, &set, NULL);
  printf("40 and 41 with the values 1 to 3 give");
  for (int at = 0; at < count; at++) printf(" %d=%d", (int)got[at], (int)values[at]);
  puts("");
}

int main(int amount, char **args) {
  begin();
  if (amount > 1) {
    in_a_row();
    return 0;
  }
  for (int signal = FIRST; signal <= LAST; signal++) one(signal);
  puts("a stopped one ends by the lowest");
  pid_t child = checked(fork());
  if (child == 0) {
    pause();
    _exit(0);
  }
  send_to(child, SIGSTOP);
  puts(stop_of(child));
  send_to(child, LAST);
  send_to(child, SIGTERM);
  send_to(child, SIGCONT);
  puts(news_of(child));
  return 0;
}
