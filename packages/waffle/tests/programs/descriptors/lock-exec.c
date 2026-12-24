/* Locks belong to the process, not to its program. */
#include "peers.h"
#include <signal.h>

/* The new program. It says when it is there, and does the rest when it is told to. */
static int go_on(char **argv) {
  int said_here = atoi(argv[2]), told = atoi(argv[3]), fd = atoi(argv[4]), closes_on_exec = atoi(argv[5]);
  tell(said_here, is_open(closes_on_exec) ? 'o' : 'c');
  hear(told);
  int is_mine = set_record(fd, F_SETLK, F_UNLCK, 0, 5) == 0 && set_record(fd, F_SETLK, F_WRLCK, 20, 10) == 0;
  tell(said_here, is_mine ? 'y' : 'n');
  hear(told);
  return 7;
}
static void begin_child(const char *mode) {
  int from[2], to[2];
  begin_peers(64);
  need(pipe(from), "pipe");
  need(pipe(to), "pipe");
  pid_t child = checked(fork());
  if (child == 0) {
    char numbers[4][12];
    int fd = open("f", O_RDWR), second = open("f", O_RDWR);
    flock(fd, LOCK_EX);
    set_record(fd, F_SETLK, F_WRLCK, 0, 10);
    fcntl(second, F_SETFD, strcmp(mode, "closes") == 0 ? FD_CLOEXEC : 0);
    close(from[0]);
    close(to[1]);
    int all[] = {from[1], to[0], fd, second};
    for (int each = 0; each < 4; each++) snprintf(numbers[each], sizeof numbers[each], "%d", all[each]);
    execl("/tests/descriptors/lock-exec", "lock-exec", "after", numbers[0], numbers[1], numbers[2], numbers[3], NULL);
    give_up("exec");
  }
  close(from[1]);
  close(to[0]);
  peers[B].pid = child;
  printf("the second descriptor is %s\n", hear(from[0]) == 'o' ? "open" : "closed");
  char text[40];
  probe(own_file, text, sizeof text);
  puts(text);
  look(A, record(F_GETLK, F_WRLCK, 0, 0));
  tell(to[1], 'g');
  printf("the new program changes its locks: %c\n", hear(from[0]));
  look(A, record(F_GETLK, F_WRLCK, 0, 5));
  look(A, record(F_GETLK, F_WRLCK, 10, 0));
  tell(to[1], 'g');
  printf("%s\n", news_of(child, 0));
  probe(own_file, text, sizeof text);
  puts(text);
}

int main(int argc, char **argv) {
  begin();
  if (argc == 6) return go_on(argv);
  begin_child(argc > 1 ? argv[1] : "keeps");
  return 0;
}
