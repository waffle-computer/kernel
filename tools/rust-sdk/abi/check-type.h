#define CHECK_TYPE(item, type)                                                                     \
  _Static_assert(__builtin_types_compatible_p(__typeof__(item), type), #item " differs "           \
                                                                             "from " #type)
