#ifndef WEBVIEW_DARWIN_H
#define WEBVIEW_DARWIN_H

#include <stdint.h>

int ml_webview_create(const char *title, int width, int height, const unsigned char *uuid_bytes, const char *icon_path);
void ml_webview_run(void);
void ml_webview_terminate(void);
void ml_webview_destroy(void);
void ml_webview_dispatch(uint64_t id);
void ml_webview_set_size(int width, int height, int min_width, int min_height);
void ml_webview_load(const char *script, const char *url);
void ml_webview_navigate(const char *url);
void ml_webview_eval(const char *js);
void ml_show_error_alert(const char *title, const char *msg);

#endif
