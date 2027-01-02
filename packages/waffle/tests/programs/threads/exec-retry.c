// All callers wait for the same compilation. Each must forget its failed request.
#include <pthread.h>
#include <signal.h>
#include "common.h"

extern char **environ;
enum { CALLERS = 4 };
static const char broken[] = "broken.wasm";

static void *tries(void *arg) {
  char *argv[] = {"test", NULL};
  execve(broken, argv, environ);
  if (errno != ENOEXEC) give_up("invalid program");
  execve("missing.wasm", argv, environ);
  if (errno != ENOENT) give_up("missing program");
  return arg;
}

int main(void) {
  const char header[] = "\0asm\1\0\0\0\1\377";
  int file = open(broken, O_CREAT | O_WRONLY, 0755);
  if (file < 0 || write(file, header, sizeof header) != sizeof header) give_up("write");
  if (close(file)) give_up("close");
  pthread_t callers[CALLERS];
  for (int i = 0; i < CALLERS; i++) callers[i] = start(tries, NULL);
  for (int i = 0; i < CALLERS; i++)
    if (pthread_join(callers[i], NULL)) give_up("join");
  puts("missing program");
}
