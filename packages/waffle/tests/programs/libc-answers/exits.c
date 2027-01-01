/* `exit` in one thread while another one is inside a call of stdio: reading a file, writing one, or waiting for input. */
#include <pthread.h>
#include <stdatomic.h>
#include "../processes/common.h"

static atomic_int calls;
static FILE *stream;

static void *reads(void *nothing) {
  for (;;) {
    if (getc(stream) == EOF) rewind(stream);
    calls++;
  }
  return nothing;
}
static void *writes(void *nothing) {
  for (;;) {
    putc('w', stream);
    calls++;
  }
  return nothing;
}
static void *waits(void *nothing) {
  calls = 1 << 20;
  getc(stdin);
  return nothing;
}

/* Returns only once another thread is inside `getc`, which holds the stream. */
static void until_held(FILE *file) {
  while (ftrylockfile(file) == 0) {
    funlockfile(file);
    usleep(100);
  }
}

/* Returns in a child. Its input comes only once it sleeps in `exit` or has ended, so luck decides nothing. */
static void be_watched(void) {
  int input[2], output[2];
  two_ends(input);
  two_ends(output);
  pid_t child = checked(fork());
  if (child == 0) {
    must(dup2(input[0], STDIN_FILENO), "dup2");
    must(dup2(output[1], STDOUT_FILENO), "dup2");
    close_others();
    return;
  }
  close(output[1]);
  /* `exit` writes this, and then only stdin is left. */
  char last;
  while ((last = hear(output[0])) != 0 && last != '.') putchar(last);
  const char *path = proc_path(child, "stat");
  char state;
  while ((state = state_at(path)) != 'S' && state != 'Z') rest(1);
  printf(", which %s for stdin", state == 'S' ? "waits" : "doesn't wait");
  tell(input[1], 'x');
  printf(", %s\n", end_of(child));
  exit(0);
}

/* The child has no other thread, so nobody holds stdin there. */
static void fork_and_exit(void) {
  pid_t child = fork();
  if (child == 0) {
    printf(", fork: child");
    printf(", fflush(NULL): %d\n", fflush(NULL));
    exit(6);
  }
  int status = 0;
  if (child < 0 || waitpid(child, &status, 0) != child) _exit(96);
  _exit(WEXITSTATUS(status));
}

int main(int count, char **words) {
  const char *how = count > 2 ? words[2] : "";
  if (strcmp(how, "watched") == 0) be_watched();
  void *(*work)(void *) = strcmp(words[1], "reads") == 0 ? reads : strcmp(words[1], "writes") == 0 ? writes : waits;
  stream = work == waits ? stdin : fopen(words[2], work == reads ? "r" : "w");
  if (stream == NULL) return 97;
  pthread_t thread;
  if (pthread_create(&thread, NULL, work, NULL) != 0) return 98;
  while (calls < 10000) usleep(100);
  if (work == waits) until_held(stdin);
  printf("%s", words[1]);
  if (strcmp(how, "fork") == 0) fork_and_exit();
  printf(", then exit%s", strcmp(how, "watched") == 0 ? "." : "");
  exit(7);
}
