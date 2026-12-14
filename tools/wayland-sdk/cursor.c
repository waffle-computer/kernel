#include "wayland-os.h"
#include <assert.h>
#include <signal.h>
#include <string.h>
#include <time.h>
#include <wayland-client.h>
#include <wayland-cursor.h>

static void global(void *data, struct wl_registry *registry, uint32_t id,
                   const char *name, uint32_t version) {
  if (!strcmp(name, wl_shm_interface.name))
    *(struct wl_shm **)data =
        wl_registry_bind(registry, id, &wl_shm_interface, 1);
}

int main(void) {
  struct wl_display *display = wl_display_connect(NULL);
  assert(display);
  /* The peer sends nothing before get_registry. Exercise finite ppoll too. */
  const struct timespec immediate = {0};
  assert(wl_display_dispatch_timeout(display, &immediate) == 0);
  uid_t uid;
  gid_t gid;
  pid_t pid;
  assert(wl_os_socket_peercred(wl_display_get_fd(display), &uid, &gid, &pid) ==
         0);
  assert(uid == 1000 && gid == 1000 && pid == 42);
  struct wl_registry *registry = wl_display_get_registry(display);
  struct wl_shm *shm = NULL;
  const struct wl_registry_listener listener = {.global = global};
  wl_registry_add_listener(registry, &listener, &shm);
  assert(wl_display_roundtrip(display) >= 0 && shm);
  sigset_t mask, previous, current;
  sigemptyset(&mask);
  sigaddset(&mask, SIGALRM);
  assert(sigprocmask(SIG_BLOCK, &mask, &previous) == 0);
  struct wl_cursor_theme *theme = wl_cursor_theme_load(NULL, 128, shm);
  assert(theme);
  assert(sigprocmask(SIG_SETMASK, &previous, &current) == 0);
  assert(sigismember(&current, SIGALRM) == 1);
  struct wl_cursor *cursor = wl_cursor_theme_get_cursor(theme, "left_ptr");
  assert(cursor && cursor->image_count &&
         wl_cursor_image_get_buffer(cursor->images[0]));
  assert(wl_display_roundtrip(display) >= 0);
  wl_cursor_theme_destroy(theme);
  wl_shm_destroy(shm);
  wl_registry_destroy(registry);
  wl_display_disconnect(display);
  return 0;
}
