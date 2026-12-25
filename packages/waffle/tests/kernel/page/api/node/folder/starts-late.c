/* Starts the program that its arguments name, while another thread of it still runs. */
#include <pthread.h>
#include <stdio.h>
#include <unistd.h>

static void *stay(void *unused) {
  (void)unused;
  for (;;) pause();
}
int main(int count, char **given) {
  pthread_t thread;
  if (count < 2 || pthread_create(&thread, NULL, stay, NULL)) return 1;
  execv(given[1], given + 1);
  perror(given[1]);
  return 1;
}
