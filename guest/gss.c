#include <stdint.h>

#define GSS_FAILURE 0xd0000u

typedef struct {
  uint32_t length;
  void *elements;
} oid_desc;

oid_desc __gss_c_nt_hostbased_service_oid_desc = {10, "\x2a\x86\x48\x86\xf7\x12\x01\x02\x01\x04"};

static uint32_t refuse(uint32_t *minor) {
  if (minor) *minor = 0;
  return GSS_FAILURE;
}

uint32_t gss_acquire_cred(uint32_t *minor, ...) { return refuse(minor); }
uint32_t gss_delete_sec_context(uint32_t *minor, ...) { return refuse(minor); }
uint32_t gss_display_name(uint32_t *minor, ...) { return refuse(minor); }
uint32_t gss_display_status(uint32_t *minor, ...) { return refuse(minor); }
uint32_t gss_import_name(uint32_t *minor, ...) { return refuse(minor); }
uint32_t gss_indicate_mechs(uint32_t *minor, ...) { return refuse(minor); }
uint32_t gss_init_sec_context(uint32_t *minor, ...) { return refuse(minor); }
uint32_t gss_inquire_context(uint32_t *minor, ...) { return refuse(minor); }
uint32_t gss_release_buffer(uint32_t *minor, ...) { return refuse(minor); }
uint32_t gss_release_cred(uint32_t *minor, ...) { return refuse(minor); }
uint32_t gss_release_name(uint32_t *minor, ...) { return refuse(minor); }
uint32_t gss_unwrap(uint32_t *minor, ...) { return refuse(minor); }
uint32_t gss_wrap(uint32_t *minor, ...) { return refuse(minor); }
