/* The threads of a process share its locks, and the end of one takes nothing from the others. */
#include "peers.h"
#include <pthread.h>
#include <signal.h>

static void *on_thread(void *(*work)(void *), void *arg) {
  pthread_t thread;
  void *result;
  pthread_create(&thread, NULL, work, arg);
  pthread_join(thread, &result);
  return result;
}
static void *takes_first(void *arg) {
  say("a thread takes 0+30", set_record(own_file, F_SETLK, F_WRLCK, 0, 30));
  return NULL;
}
static void *takes_more(void *arg) {
  say("another takes 0+60", set_record(own_file, F_SETLK, F_WRLCK, 0, 60));
  return NULL;
}
static void *closes(void *arg) {
  close(open("f", O_RDONLY));
  return NULL;
}
static void records(void) {
  begin_peers(64);
  start(B, checked(fork()));
  on_thread(takes_first, NULL);
  look(B, record(F_GETLK, F_WRLCK, 0, 0));
  on_thread(takes_more, NULL);
  look(B, record(F_GETLK, F_WRLCK, 0, 0));
  say("the first thread changes a part", set_record(own_file, F_SETLK, F_RDLCK, 10, 10));
  look(B, record(F_GETLK, F_RDLCK, 10, 10));
  on_thread(closes, NULL);
  puts("a thread closed another opening");
  look(B, record(F_GETLK, F_WRLCK, 0, 0));
}

static int news[2];
static void *waits_for_lock(void *arg) {
  int fd = open("f", O_RDWR);
  tell(news[1], 'b');
  tell(news[1], flock(fd, LOCK_EX) == 0 ? 'y' : 'n');
  return NULL;
}
static void *does_nothing(void *arg) { return NULL; }
/* Another thread and another process end meanwhile. */
static void waiter(void) {
  begin_peers(0);
  start(B, checked(fork()));
  start(C, checked(fork()));
  need(pipe(news), "pipe");
  now(B, flocks(LOCK_EX));
  pthread_t thread;
  pthread_create(&thread, NULL, waits_for_lock, NULL);
  printf("a thread begins to wait: %c\n", hear(news[0]));
  printf("it waits: %d\n", !comes(news[0], AT_REST_MS));
  on_thread(does_nothing, NULL);
  leave(C);
  printf("another thread and a process ended, it waits: %d\n", !comes(news[0], AT_REST_MS));
  now(B, flocks(LOCK_UN));
  printf("it has the lock: %c\n", hear(news[0]));
  pthread_join(thread, NULL);
}

static int from_child[2], to_child[2];
/* The new program. It has the records of its process, and waits for none. */
static int holds(char **argv) {
  tell(atoi(argv[2]), 'h');
  hear(atoi(argv[3]));
  return 0;
}
static void *starts_a_program(void *arg) {
  char numbers[2][12];
  snprintf(numbers[0], sizeof numbers[0], "%d", from_child[1]);
  snprintf(numbers[1], sizeof numbers[1], "%d", to_child[0]);
  rest(AT_REST_MS);
  execl("/tests/descriptors/lock-threads", "lock-threads", "holds", numbers[0], numbers[1], NULL);
  give_up("exec");
  return NULL;
}
static void waits_beside_exec(void) {
  set_record(own_file, F_SETLK, F_WRLCK, 0, 10);
  pthread_t thread;
  pthread_create(&thread, NULL, starts_a_program, NULL);
  set_record(own_file, F_SETLKW, F_WRLCK, 20, 10);
  give_up("a record that B has");
}
/* The wait of the first thread ends with its program, so B, which it waited for, may wait for the process. */
static void left_by_exec(void) {
  begin_peers(64);
  start(B, checked(fork()));
  now(B, record(F_SETLK, F_WRLCK, 20, 10));
  need(pipe(from_child), "pipe");
  need(pipe(to_child), "pipe");
  pid_t child = checked(fork());
  if (child == 0) waits_beside_exec();
  close(from_child[1]);
  close(to_child[0]);
  printf("another thread starts a program: %c\n", hear(from_child[0]));
  later(B, record(F_SETLKW, F_WRLCK, 0, 10));
  tell(to_child[1], 'g');
  then(B);
  puts(news_of(child, 0));
}

static const struct scene SCENES[] = {{"records", records}, {"waiter", waiter}, {"left-by-exec", left_by_exec}};
int main(int argc, char **argv) {
  if (argc == 4) return holds(argv);
  return PLAY(SCENES, argv[1]);
}
