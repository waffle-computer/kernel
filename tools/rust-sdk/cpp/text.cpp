#include <string>

#ifdef __wasm__
#include <sys/socket.h>
static_assert(sizeof(struct sockaddr_storage) == 128, "expected Waffle socket headers");
#if !defined(__wasip1__) || defined(__EXCEPTIONS) || defined(HOST_ONLY)
#error Wrong guest C++ settings
#endif
#elif !defined(HOST_ONLY)
#error Lost host C++ flags
#endif

extern "C" std::string *make_text(size_t count) {
    return new std::string(count, 'x');
}

extern "C" const char *read_text(const std::string *text) {
    return text->c_str();
}

extern "C" void free_text(std::string *text) {
    delete text;
}
