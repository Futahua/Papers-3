#define _GNU_SOURCE
#include <ctype.h>
#include <limits.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <xcb/xcb.h>
#include <xcb/shape.h>

typedef struct {
    xcb_connection_t *c;
    xcb_screen_t *screen;
    xcb_atom_t net_client_list_stacking, net_active_window, net_wm_name, utf8_string;
    xcb_atom_t net_wm_pid, net_wm_state, net_wm_state_hidden, net_wm_state_max_vert;
    xcb_atom_t net_wm_state_max_horz, net_wm_window_type, net_wm_window_type_desktop;
    xcb_atom_t net_wm_window_type_dock, net_frame_extents, net_close_window, wm_change_state;
} x11_ctx_t;

typedef struct {
    xcb_window_t win;
    char title[512], wm_class[256], exe_path[PATH_MAX];
    int32_t pid, x, y, w, h, fl, fr, ft, fb;
    bool valid, minimized, maximized, skip_taskbar;
} win_info_t;

static xcb_atom_t intern_atom(xcb_connection_t *c, const char *name) {
    xcb_intern_atom_reply_t *r = xcb_intern_atom_reply(c, xcb_intern_atom(c, 0, (uint16_t)strlen(name), name), NULL);
    xcb_atom_t a = r ? r->atom : XCB_ATOM_NONE;
    free(r);
    return a;
}

static bool x11_init(x11_ctx_t *ctx) {
    memset(ctx, 0, sizeof(*ctx));
    int sn = 0;
    const char *disp = getenv("DISPLAY");
    ctx->c = xcb_connect((disp && *disp) ? disp : ":0", &sn);
    if (!ctx->c || xcb_connection_has_error(ctx->c)) return false;
    xcb_screen_iterator_t it = xcb_setup_roots_iterator(xcb_get_setup(ctx->c));
    for (int i = 0; i < sn; i++) xcb_screen_next(&it);
    ctx->screen = it.data;
    if (!ctx->screen) return false;
    ctx->net_client_list_stacking = intern_atom(ctx->c, "_NET_CLIENT_LIST_STACKING");
    ctx->net_active_window = intern_atom(ctx->c, "_NET_ACTIVE_WINDOW");
    ctx->net_wm_name = intern_atom(ctx->c, "_NET_WM_NAME");
    ctx->utf8_string = intern_atom(ctx->c, "UTF8_STRING");
    ctx->net_wm_pid = intern_atom(ctx->c, "_NET_WM_PID");
    ctx->net_wm_state = intern_atom(ctx->c, "_NET_WM_STATE");
    ctx->net_wm_state_hidden = intern_atom(ctx->c, "_NET_WM_STATE_HIDDEN");
    ctx->net_wm_state_max_vert = intern_atom(ctx->c, "_NET_WM_STATE_MAXIMIZED_VERT");
    ctx->net_wm_state_max_horz = intern_atom(ctx->c, "_NET_WM_STATE_MAXIMIZED_HORZ");
    ctx->net_wm_window_type = intern_atom(ctx->c, "_NET_WM_WINDOW_TYPE");
    ctx->net_wm_window_type_desktop = intern_atom(ctx->c, "_NET_WM_WINDOW_TYPE_DESKTOP");
    ctx->net_wm_window_type_dock = intern_atom(ctx->c, "_NET_WM_WINDOW_TYPE_DOCK");
    ctx->net_frame_extents = intern_atom(ctx->c, "_NET_FRAME_EXTENTS");
    ctx->net_close_window = intern_atom(ctx->c, "_NET_CLOSE_WINDOW");
    ctx->wm_change_state = intern_atom(ctx->c, "WM_CHANGE_STATE");
    return true;
}

static void json_str(const char *s) {
    putchar('"');
    for (; s && *s; s++) {
        unsigned char ch = (unsigned char)*s;
        if (ch == '"') fputs("\\\"", stdout);
        else if (ch == '\\') fputs("\\\\", stdout);
        else if (ch == '\n') fputs("\\n", stdout);
        else if (ch == '\r') fputs("\\r", stdout);
        else if (ch == '\t') fputs("\\t", stdout);
        else if (ch < 0x20) printf("\\u%04x", ch);
        else putchar(ch);
    }
    putchar('"');
}

static xcb_window_t get_active(x11_ctx_t *ctx) {
    xcb_get_property_reply_t *r = xcb_get_property_reply(ctx->c,
        xcb_get_property(ctx->c, 0, ctx->screen->root, ctx->net_active_window, XCB_ATOM_WINDOW, 0, 1), NULL);
    xcb_window_t w = (r && xcb_get_property_value_length(r) >= 4) ? *(xcb_window_t *)xcb_get_property_value(r) : 0;
    free(r);
    return w;
}

static int get_clients(x11_ctx_t *ctx, xcb_window_t **out) {
    *out = NULL;
    xcb_get_property_reply_t *r = xcb_get_property_reply(ctx->c,
        xcb_get_property(ctx->c, 0, ctx->screen->root, ctx->net_client_list_stacking, XCB_ATOM_WINDOW, 0, 1024), NULL);
    if (!r) return 0;
    int len = xcb_get_property_value_length(r) / (int)sizeof(xcb_window_t);
    if (len > 0 && (*out = malloc((size_t)len * sizeof(xcb_window_t))))
        memcpy(*out, xcb_get_property_value(r), (size_t)len * sizeof(xcb_window_t));
    else len = 0;
    free(r);
    return len;
}

static bool observe_win(x11_ctx_t *ctx, xcb_window_t win, win_info_t *info) {
    memset(info, 0, sizeof(*info));
    info->win = win; info->pid = -1;
    xcb_get_window_attributes_cookie_t ack = xcb_get_window_attributes(ctx->c, win);
    xcb_get_geometry_cookie_t gck = xcb_get_geometry(ctx->c, win);
    xcb_get_property_cookie_t nck = xcb_get_property(ctx->c, 0, win, ctx->net_wm_name, ctx->utf8_string, 0, 128);
    xcb_get_property_cookie_t wck = xcb_get_property(ctx->c, 0, win, XCB_ATOM_WM_NAME, XCB_ATOM_ANY, 0, 128);
    xcb_get_property_cookie_t cck = xcb_get_property(ctx->c, 0, win, XCB_ATOM_WM_CLASS, XCB_ATOM_STRING, 0, 64);
    xcb_get_property_cookie_t pck = xcb_get_property(ctx->c, 0, win, ctx->net_wm_pid, XCB_ATOM_CARDINAL, 0, 1);
    xcb_get_property_cookie_t sck = xcb_get_property(ctx->c, 0, win, ctx->net_wm_state, XCB_ATOM_ATOM, 0, 32);
    xcb_get_property_cookie_t tck = xcb_get_property(ctx->c, 0, win, ctx->net_wm_window_type, XCB_ATOM_ATOM, 0, 16);
    xcb_get_property_cookie_t fck = xcb_get_property(ctx->c, 0, win, ctx->net_frame_extents, XCB_ATOM_CARDINAL, 0, 4);

    xcb_get_window_attributes_reply_t *ar = xcb_get_window_attributes_reply(ctx->c, ack, NULL);
    xcb_get_geometry_reply_t *gr = xcb_get_geometry_reply(ctx->c, gck, NULL);
    xcb_get_property_reply_t *nr = xcb_get_property_reply(ctx->c, nck, NULL);
    xcb_get_property_reply_t *wr = xcb_get_property_reply(ctx->c, wck, NULL);
    xcb_get_property_reply_t *cr = xcb_get_property_reply(ctx->c, cck, NULL);
    xcb_get_property_reply_t *pr = xcb_get_property_reply(ctx->c, pck, NULL);
    xcb_get_property_reply_t *sr = xcb_get_property_reply(ctx->c, sck, NULL);
    xcb_get_property_reply_t *tr = xcb_get_property_reply(ctx->c, tck, NULL);
    xcb_get_property_reply_t *fr = xcb_get_property_reply(ctx->c, fck, NULL);

    if (!ar || !gr) { free(ar); free(gr); free(nr); free(wr); free(cr); free(pr); free(sr); free(tr); free(fr); return false; }

    if (tr) {
        int n = xcb_get_property_value_length(tr) / 4;
        xcb_atom_t *a = (xcb_atom_t *)xcb_get_property_value(tr);
        for (int i = 0; i < n; i++)
            if (a[i] == ctx->net_wm_window_type_desktop || a[i] == ctx->net_wm_window_type_dock) info->skip_taskbar = true;
    }
    xcb_get_property_reply_t *trp = (nr && xcb_get_property_value_length(nr) > 0) ? nr : wr;
    if (trp && xcb_get_property_value_length(trp) > 0) {
        int n = xcb_get_property_value_length(trp);
        if (n >= (int)sizeof(info->title)) n = (int)sizeof(info->title) - 1;
        memcpy(info->title, xcb_get_property_value(trp), (size_t)n);
        info->title[n] = '\0';
    }
    if (cr && xcb_get_property_value_length(cr) > 0) {
        const char *val = (const char *)xcb_get_property_value(cr);
        int len = xcb_get_property_value_length(cr);
        const char *cls = val;
        for (int i = 0; i < len - 1; i++) if (val[i] == '\0' && val[i + 1] != '\0') { cls = val + i + 1; break; }
        size_t rem = (size_t)(len - (cls - val));
        if (rem >= sizeof(info->wm_class)) rem = sizeof(info->wm_class) - 1;
        memcpy(info->wm_class, cls, rem);
        info->wm_class[rem] = '\0';
    }
    if (pr && xcb_get_property_value_length(pr) >= 4) {
        info->pid = (int32_t)(*(uint32_t *)xcb_get_property_value(pr));
        if (info->pid > 0) {
            char lnk[64]; snprintf(lnk, sizeof(lnk), "/proc/%d/exe", info->pid);
            ssize_t rl = readlink(lnk, info->exe_path, sizeof(info->exe_path) - 1);
            if (rl > 0) info->exe_path[rl] = '\0';
        }
    }
    bool mv = false, mh = false;
    if (sr) {
        int n = xcb_get_property_value_length(sr) / 4;
        xcb_atom_t *a = (xcb_atom_t *)xcb_get_property_value(sr);
        for (int i = 0; i < n; i++) {
            if (a[i] == ctx->net_wm_state_hidden) info->minimized = true;
            if (a[i] == ctx->net_wm_state_max_vert) mv = true;
            if (a[i] == ctx->net_wm_state_max_horz) mh = true;
        }
    }
    info->maximized = mv && mh;
    if (fr && xcb_get_property_value_length(fr) >= 16) {
        uint32_t *e = (uint32_t *)xcb_get_property_value(fr);
        info->fl = (int32_t)e[0]; info->fr = (int32_t)e[1]; info->ft = (int32_t)e[2]; info->fb = (int32_t)e[3];
    }
    xcb_translate_coordinates_reply_t *tcr = xcb_translate_coordinates_reply(ctx->c,
        xcb_translate_coordinates(ctx->c, win, ctx->screen->root, 0, 0), NULL);
    if (tcr) {
        info->x = tcr->dst_x - info->fl; info->y = tcr->dst_y - info->ft;
        info->w = (int32_t)gr->width + info->fl + info->fr; info->h = (int32_t)gr->height + info->ft + info->fb;
        free(tcr);
    } else { info->x = gr->x; info->y = gr->y; info->w = gr->width; info->h = gr->height; }
    info->valid = true;
    free(ar); free(gr); free(nr); free(wr); free(cr); free(pr); free(sr); free(tr); free(fr);
    return true;
}

static void print_obs(const win_info_t *i) {
    char rid[32]; snprintf(rid, sizeof(rid), "x11:%08x", i->win);
    const char *st = i->minimized ? "minimized" : (i->maximized ? "maximized" : "normal");
    fputs("{\"runtimeId\":", stdout); json_str(rid);
    fputs(",\"title\":", stdout); json_str(i->title);
    if (i->pid > 0) printf(",\"processId\":%d", i->pid); else fputs(",\"processId\":null", stdout);
    if (i->exe_path[0]) { fputs(",\"processPath\":", stdout); json_str(i->exe_path); } else fputs(",\"processPath\":null", stdout);
    printf(",\"handle\":%u", i->win);
    if (i->wm_class[0]) { fputs(",\"windowClass\":", stdout); json_str(i->wm_class); }
    fputs(",\"state\":", stdout); json_str(st);
    printf(",\"bounds\":{\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d}}", i->x, i->y, i->w > 0 ? i->w : 1, i->h > 0 ? i->h : 1);
}

static void ewmh_msg(x11_ctx_t *ctx, xcb_window_t win, xcb_atom_t type, uint32_t d0, uint32_t d1, uint32_t d2, uint32_t d3) {
    xcb_client_message_event_t ev = {0};
    ev.response_type = XCB_CLIENT_MESSAGE; ev.format = 32; ev.window = win; ev.type = type;
    ev.data.data32[0] = d0; ev.data.data32[1] = d1; ev.data.data32[2] = d2; ev.data.data32[3] = d3;
    xcb_send_event(ctx->c, 0, ctx->screen->root, XCB_EVENT_MASK_SUBSTRUCTURE_REDIRECT | XCB_EVENT_MASK_SUBSTRUCTURE_NOTIFY, (const char *)&ev);
    xcb_flush(ctx->c);
}

static bool activate_win(x11_ctx_t *ctx, xcb_window_t win, int *settle_out) {
    ewmh_msg(ctx, win, ctx->net_wm_state, 0, ctx->net_wm_state_hidden, 0, 2);
    ewmh_msg(ctx, win, ctx->net_active_window, 2, XCB_CURRENT_TIME, 0, 0);
    uint32_t s = XCB_STACK_MODE_ABOVE;
    xcb_configure_window(ctx->c, win, XCB_CONFIG_WINDOW_STACK_MODE, &s);
    xcb_flush(ctx->c);
    for (int ms = 0; ms <= 250; ms += 15) {
        if (get_active(ctx) == win) { if (settle_out) *settle_out = ms; return true; }
        usleep(15000);
    }
    if (settle_out) *settle_out = -2;
    return false;
}

typedef struct { int x1, y1, x2, y2; } rect_t;
static int cmp_int(const void *a, const void *b) { int ia = *(const int *)a, ib = *(const int *)b; return (ia > ib) - (ia < ib); }

static bool apply_cutouts(x11_ctx_t *ctx, xcb_window_t host, int hw, int hh, const rect_t *holes, int nh) {
    if (hw <= 0 || hh <= 0) return false;
    if (nh <= 0) {
        xcb_shape_mask(ctx->c, XCB_SHAPE_SO_SET, XCB_SHAPE_SK_BOUNDING, host, 0, 0, XCB_PIXMAP_NONE);
        xcb_shape_mask(ctx->c, XCB_SHAPE_SO_SET, XCB_SHAPE_SK_INPUT, host, 0, 0, XCB_PIXMAP_NONE);
        xcb_flush(ctx->c);
        return true;
    }
    int maxc = 2 + nh * 2, *xs = malloc((size_t)maxc * sizeof(int)), *ys = malloc((size_t)maxc * sizeof(int));
    int nx = 0, ny = 0; xs[nx++] = 0; xs[nx++] = hw; ys[ny++] = 0; ys[ny++] = hh;
    for (int i = 0; i < nh; i++) {
        int x1 = holes[i].x1 < 0 ? 0 : (holes[i].x1 > hw ? hw : holes[i].x1);
        int x2 = holes[i].x2 < 0 ? 0 : (holes[i].x2 > hw ? hw : holes[i].x2);
        int y1 = holes[i].y1 < 0 ? 0 : (holes[i].y1 > hh ? hh : holes[i].y1);
        int y2 = holes[i].y2 < 0 ? 0 : (holes[i].y2 > hh ? hh : holes[i].y2);
        if (x2 > x1 && y2 > y1) { xs[nx++] = x1; xs[nx++] = x2; ys[ny++] = y1; ys[ny++] = y2; }
    }
    qsort(xs, (size_t)nx, sizeof(int), cmp_int); qsort(ys, (size_t)ny, sizeof(int), cmp_int);
    int ux = 0, uy = 0;
    for (int i = 0; i < nx; i++) if (i == 0 || xs[i] != xs[i - 1]) xs[ux++] = xs[i];
    for (int i = 0; i < ny; i++) if (i == 0 || ys[i] != ys[i - 1]) ys[uy++] = ys[i];
    xcb_rectangle_t *rects = malloc((size_t)((ux - 1) * (uy - 1) + 1) * sizeof(xcb_rectangle_t));
    int nr = 0;
    for (int j = 0; j < uy - 1; j++) {
        for (int i = 0; i < ux - 1; i++) {
            bool cov = false;
            for (int h = 0; h < nh; h++)
                if (holes[h].x1 <= xs[i] && holes[h].x2 >= xs[i + 1] && holes[h].y1 <= ys[j] && holes[h].y2 >= ys[j + 1]) { cov = true; break; }
            if (!cov) {
                if (nr > 0 && rects[nr - 1].y == ys[j] && rects[nr - 1].height == (uint16_t)(ys[j + 1] - ys[j]) && rects[nr - 1].x + rects[nr - 1].width == xs[i])
                    rects[nr - 1].width = (uint16_t)(rects[nr - 1].width + (xs[i + 1] - xs[i]));
                else { rects[nr++] = (xcb_rectangle_t){ (int16_t)xs[i], (int16_t)ys[j], (uint16_t)(xs[i + 1] - xs[i]), (uint16_t)(ys[j + 1] - ys[j]) }; }
            }
        }
    }
    xcb_shape_rectangles(ctx->c, XCB_SHAPE_SO_SET, XCB_SHAPE_SK_BOUNDING, XCB_CLIP_ORDERING_UNSORTED, host, 0, 0, (uint32_t)nr, rects);
    xcb_shape_rectangles(ctx->c, XCB_SHAPE_SO_SET, XCB_SHAPE_SK_INPUT, XCB_CLIP_ORDERING_UNSORTED, host, 0, 0, (uint32_t)nr, rects);
    xcb_flush(ctx->c);
    free(rects); free(xs); free(ys);
    return true;
}

static bool jint(const char *j, const char *k, int *o) {
    char p[64]; snprintf(p, sizeof(p), "\"%s\"", k); const char *s = strstr(j, p);
    if (!s) return false; s += strlen(p); while (*s == ' ' || *s == '\t' || *s == ':') s++;
    if (!*s || (*s != '-' && !isdigit((unsigned char)*s))) return false;
    *o = (int)strtol(s, NULL, 10); return true;
}
static bool jstr(const char *j, const char *k, char *o, size_t sz) {
    char p[64]; snprintf(p, sizeof(p), "\"%s\"", k); const char *s = strstr(j, p);
    if (!s) return false; s += strlen(p); while (*s == ' ' || *s == '\t' || *s == ':') s++;
    if (*s != '"') return false; s++; size_t i = 0;
    while (*s && *s != '"' && i + 1 < sz) { if (*s == '\\' && s[1]) s++; o[i++] = *s++; }
    o[i] = '\0'; return true;
}
static bool parse_rid(const char *r, xcb_window_t *o) {
    unsigned long v = (strncmp(r, "x11:", 4) == 0) ? strtoul(r + 4, NULL, 16) : strtoul(r, NULL, 0);
    if (!v) return false; *o = (xcb_window_t)v; return true;
}

static int run_helper(x11_ctx_t *ctx) {
    char line[65536]; setvbuf(stdout, NULL, _IOLBF, 0);
    while (fgets(line, sizeof(line), stdin)) {
        int id = 0; char m[64] = {0}, tgt[64] = {0}; xcb_window_t win = 0; win_info_t info;
        if (!jint(line, "requestId", &id) || !jstr(line, "method", m, sizeof(m))) continue;
        if (strcmp(m, "list") == 0) {
            xcb_window_t *ws = NULL; int n = get_clients(ctx, &ws); bool first = true;
            printf("{\"requestId\":%d,\"method\":\"list\",\"outcome\":\"success\",\"windows\":[", id);
            for (int i = 0; i < n; i++) if (observe_win(ctx, ws[i], &info) && !info.skip_taskbar) { if (!first) putchar(','); first = false; print_obs(&info); }
            puts("]}"); free(ws);
        } else if (strcmp(m, "observe") == 0 && jstr(line, "target", tgt, sizeof(tgt)) && parse_rid(tgt, &win) && observe_win(ctx, win, &info)) {
            printf("{\"requestId\":%d,\"method\":\"observe\",\"outcome\":\"success\",\"observation\":", id); print_obs(&info); puts("}");
        } else if (strcmp(m, "minimize") == 0 && jstr(line, "target", tgt, sizeof(tgt)) && parse_rid(tgt, &win) && observe_win(ctx, win, &info)) {
            ewmh_msg(ctx, win, ctx->wm_change_state, 3, 0, 0, 0);
            printf("{\"requestId\":%d,\"method\":\"minimize\",\"outcome\":\"success\",\"observation\":", id); print_obs(&info); puts("}");
        } else if (strcmp(m, "restore") == 0 && jstr(line, "target", tgt, sizeof(tgt)) && parse_rid(tgt, &win) && observe_win(ctx, win, &info)) {
            activate_win(ctx, win, NULL); observe_win(ctx, win, &info);
            printf("{\"requestId\":%d,\"method\":\"restore\",\"outcome\":\"success\",\"observation\":", id); print_obs(&info); puts("}");
        } else if (strcmp(m, "toggle") == 0 && jstr(line, "target", tgt, sizeof(tgt)) && parse_rid(tgt, &win) && observe_win(ctx, win, &info)) {
            const char *act = (info.minimized || get_active(ctx) != win) ? "restore" : "minimize";
            if (act[0] == 'r') activate_win(ctx, win, NULL); else ewmh_msg(ctx, win, ctx->wm_change_state, 3, 0, 0, 0);
            printf("{\"requestId\":%d,\"method\":\"toggle\",\"outcome\":\"success\",\"action\":\"%s\",\"observation\":", id, act); print_obs(&info); puts("}");
        } else if (strcmp(m, "apply") == 0 && jstr(line, "target", tgt, sizeof(tgt)) && parse_rid(tgt, &win) && observe_win(ctx, win, &info)) {
            int x = 0, y = 0, w = 0, h = 0; char st[32] = {0}; const char *bp = strstr(line, "\"bounds\"");
            if (bp && jint(bp, "x", &x) && jint(bp, "y", &y) && jint(bp, "width", &w) && jint(bp, "height", &h)) {
                jstr(line, "state", st, sizeof(st));
                if (strcmp(st, "minimized") == 0) ewmh_msg(ctx, win, ctx->wm_change_state, 3, 0, 0, 0);
                else {
                    ewmh_msg(ctx, win, ctx->net_wm_state, 0, ctx->net_wm_state_hidden, 0, 2);
                    ewmh_msg(ctx, win, ctx->net_wm_state, 0, ctx->net_wm_state_max_vert, ctx->net_wm_state_max_horz, 2);
                    int cw = w - info.fl - info.fr; if (cw < 50) cw = 50;
                    int ch = h - info.ft - info.fb; if (ch < 50) ch = 50;
                    uint32_t v[4] = { (uint32_t)x, (uint32_t)y, (uint32_t)cw, (uint32_t)ch };
                    xcb_configure_window(ctx->c, win, XCB_CONFIG_WINDOW_X|XCB_CONFIG_WINDOW_Y|XCB_CONFIG_WINDOW_WIDTH|XCB_CONFIG_WINDOW_HEIGHT, v);
                    xcb_flush(ctx->c);
                    if (strcmp(st, "maximized") == 0) ewmh_msg(ctx, win, ctx->net_wm_state, 1, ctx->net_wm_state_max_vert, ctx->net_wm_state_max_horz, 2);
                }
                observe_win(ctx, win, &info);
                printf("{\"requestId\":%d,\"method\":\"apply\",\"outcome\":\"success\",\"observation\":", id); print_obs(&info); puts("}");
            } else printf("{\"requestId\":%d,\"method\":\"apply\",\"outcome\":\"malformed\"}\n", id);
        } else if (strcmp(m, "close") == 0 && jstr(line, "target", tgt, sizeof(tgt)) && parse_rid(tgt, &win)) {
            ewmh_msg(ctx, win, ctx->net_close_window, XCB_CURRENT_TIME, 2, 0, 0);
            printf("{\"requestId\":%d,\"method\":\"close\",\"outcome\":\"success\"}\n", id);
        } else if (strcmp(m, "end-process") == 0 && jstr(line, "target", tgt, sizeof(tgt)) && parse_rid(tgt, &win) && observe_win(ctx, win, &info) && info.pid > 0) {
            kill(info.pid, SIGTERM);
            printf("{\"requestId\":%d,\"method\":\"end-process\",\"outcome\":\"success\"}\n", id);
        } else if (strcmp(m, "hover") == 0) {
            int px = 0, py = 0; jint(line, "x", &px); jint(line, "y", &py);
            xcb_window_t *ws = NULL; int n = get_clients(ctx, &ws); bool found = false; win_info_t hit;
            for (int i = n - 1; i >= 0; i--) if (observe_win(ctx, ws[i], &info) && !info.skip_taskbar && !info.minimized && px >= info.x && px < info.x + info.w && py >= info.y && py < info.y + info.h) { hit = info; found = true; break; }
            free(ws);
            printf("{\"requestId\":%d,\"method\":\"hover\",\"outcome\":\"success\",\"window\":", id);
            if (found) print_obs(&hit); else fputs("null", stdout); puts("}");
        } else {
            printf("{\"requestId\":%d,\"method\":\"%s\",\"outcome\":\"%s\"}\n", id, m, (strcmp(m,"observe")==0||strcmp(m,"minimize")==0||strcmp(m,"restore")==0||strcmp(m,"toggle")==0||strcmp(m,"apply")==0||strcmp(m,"close")==0||strcmp(m,"end-process")==0) ? "missing" : "helper-unavailable");
        }
    }
    return 0;
}


typedef struct {
    xcb_window_t win;
    int32_t x, y, w, h;
    bool minimized, maximized, placed;
} saved_win_t;

static saved_win_t *g_saved = NULL;
static int g_nsaved = 0;
static xcb_window_t g_host_win = 0;
static int g_host_w = 0, g_host_h = 0;

static void save_win_if_needed(x11_ctx_t *ctx, xcb_window_t win) {
    if (!win || win == g_host_win) return;
    for (int i = 0; i < g_nsaved; i++) if (g_saved[i].win == win) return;
    win_info_t info;
    if (!observe_win(ctx, win, &info)) return;
    saved_win_t *next = realloc(g_saved, (size_t)(g_nsaved + 1) * sizeof(saved_win_t));
    if (!next) return;
    g_saved = next;
    g_saved[g_nsaved++] = (saved_win_t){
        .win = win, .x = info.x, .y = info.y, .w = info.w, .h = info.h,
        .minimized = info.minimized, .maximized = info.maximized, .placed = true
    };
}

static void restore_one_saved(x11_ctx_t *ctx, const saved_win_t *s) {
    win_info_t cur;
    if (!observe_win(ctx, s->win, &cur)) return;
    ewmh_msg(ctx, s->win, ctx->net_wm_state, 0, ctx->net_wm_state_hidden, 0, 2);
    xcb_map_window(ctx->c, s->win);
    xcb_flush(ctx->c);
    usleep(30000);
    observe_win(ctx, s->win, &cur);
    int cw = s->w - cur.fl - cur.fr; if (cw < 50) cw = 50;
    int ch = s->h - cur.ft - cur.fb; if (ch < 50) ch = 50;
    uint32_t v[4] = { (uint32_t)s->x, (uint32_t)s->y, (uint32_t)cw, (uint32_t)ch };
    xcb_configure_window(ctx->c, s->win,
        XCB_CONFIG_WINDOW_X | XCB_CONFIG_WINDOW_Y | XCB_CONFIG_WINDOW_WIDTH | XCB_CONFIG_WINDOW_HEIGHT, v);
    xcb_flush(ctx->c);
    usleep(30000);
    if (s->minimized) {
        ewmh_msg(ctx, s->win, ctx->wm_change_state, 3, 0, 0, 0);
        xcb_flush(ctx->c);
    }
}

static void restore_all_saved(x11_ctx_t *ctx) {
    if (g_host_win) {
        apply_cutouts(ctx, g_host_win, 1, 1, NULL, 0);
    }
    for (int i = 0; i < g_nsaved; i++) {
        if (!g_saved[i].placed) continue;
        restore_one_saved(ctx, &g_saved[i]);
    }
}

static int run_pane_coordinator(x11_ctx_t *ctx, xcb_window_t host_win) {
    g_host_win = host_win;
    char line[65536];
    setvbuf(stdout, NULL, _IOLBF, 0);
    char scope_key[128] = "default";
    char binding[128] = "";
    int vx = 0, vy = 0, vw = 1280, vh = 720;
    bool visible = true;
    xcb_window_t attached[64];
    int n_attached = 0;
    int selected_idx = -1;

    while (fgets(line, sizeof(line), stdin)) {
        int has_req = 0; char id_str[128] = {0}, op[64] = {0};
        has_req = jint(line, "requestId", &has_req) ? 1 : 0;
        if (jstr(line, "id", id_str, sizeof(id_str))) { /* uuid id */ }
        else if (jint(line, "requestId", &has_req)) snprintf(id_str, sizeof(id_str), "%d", has_req);
        if (!jstr(line, "op", op, sizeof(op)) && !jstr(line, "method", op, sizeof(op))) continue;

        jstr(line, "scope", scope_key, sizeof(scope_key));
        jstr(line, "binding", binding, sizeof(binding));

        if (strcmp(op, "mount") == 0) {
            const char *rp = strstr(line, "\"rect\"");
            if (rp) { jint(rp, "x", &vx); jint(rp, "y", &vy); jint(rp, "width", &vw); jint(rp, "height", &vh); }
            if (g_host_win && vw > 0 && vh > 0) {
                g_host_w = vw; g_host_h = vh;
                apply_cutouts(ctx, g_host_win, vw, vh, NULL, 0);
            }
            if (id_str[0]) {
                printf("{\"id\":\"%s\",\"ok\":true,\"snapshot\":{\"binding\":\"%s\",\"bindingGeneration\":1,\"stateRevision\":1,\"geometryRevision\":1,\"viewport\":{\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d},\"tree\":null,\"presented\":%s,\"groups\":[]}}\n",
                    id_str, binding, vx, vy, vw, vh, visible ? "true" : "false");
            }
        } else if (strcmp(op, "attach") == 0) {
            int h = 0; xcb_window_t w = 0;
            if (jint(line, "handle", &h) && h > 0) w = (xcb_window_t)h;
            else { char t[64] = {0}; if (jstr(line, "target", t, sizeof(t))) parse_rid(t, &w); }
            if (w && n_attached < 64) {
                save_win_if_needed(ctx, w);
                int idx = -1;
                for (int i = 0; i < n_attached; i++) if (attached[i] == w) idx = i;
                if (idx < 0) { attached[n_attached++] = w; idx = n_attached - 1; }
                selected_idx = idx;
                win_info_t info;
                if (observe_win(ctx, w, &info)) {
                    ewmh_msg(ctx, w, ctx->net_wm_state, 0, ctx->net_wm_state_hidden, 0, 2);
                    int cw = vw - info.fl - info.fr; if (cw < 50) cw = 50;
                    int ch = vh - info.ft - info.fb; if (ch < 50) ch = 50;
                    uint32_t v[4] = { (uint32_t)vx, (uint32_t)vy, (uint32_t)cw, (uint32_t)ch };
                    xcb_configure_window(ctx->c, w, XCB_CONFIG_WINDOW_X|XCB_CONFIG_WINDOW_Y|XCB_CONFIG_WINDOW_WIDTH|XCB_CONFIG_WINDOW_HEIGHT, v);
                    xcb_flush(ctx->c);
                }
                if (g_host_win && vw > 0 && vh > 0 && visible) {
                    rect_t hole = { vx, vy, vx + vw, vy + vh };
                    apply_cutouts(ctx, g_host_win, vw, vh, &hole, 1);
                }
                if (id_str[0]) printf("{\"id\":\"%s\",\"ok\":true,\"tabId\":\"tab-%u\"}\n", id_str, w);
            } else if (id_str[0]) {
                printf("{\"id\":\"%s\",\"ok\":false,\"error\":\"invalid window handle\"}\n", id_str);
            }
        } else if (strcmp(op, "select") == 0 || strcmp(op, "raise") == 0) {
            char tid[64] = {0}; xcb_window_t sel = 0;
            if (jstr(line, "tabId", tid, sizeof(tid))) {
                for (int i = 0; i < n_attached; i++) {
                    char buf[32]; snprintf(buf, sizeof(buf), "tab-%u", attached[i]);
                    if (strcmp(buf, tid) == 0) { sel = attached[i]; selected_idx = i; break; }
                }
            }
            if (!sel && selected_idx >= 0 && selected_idx < n_attached) sel = attached[selected_idx];
            if (sel && visible) {
                for (int i = 0; i < n_attached; i++) {
                    if (attached[i] != sel) ewmh_msg(ctx, attached[i], ctx->wm_change_state, 3, 0, 0, 0);
                }
                activate_win(ctx, sel, NULL);
            }
            if (id_str[0]) printf("{\"id\":\"%s\",\"ok\":true}\n", id_str);
        } else if (strcmp(op, "detach") == 0) {
            char tid[64] = {0}; xcb_window_t dw = 0;
            if (jstr(line, "tabId", tid, sizeof(tid))) {
                for (int i = 0; i < n_attached; i++) {
                    char buf[32]; snprintf(buf, sizeof(buf), "tab-%u", attached[i]);
                    if (strcmp(buf, tid) == 0) {
                        dw = attached[i];
                        for (int j = i; j + 1 < n_attached; j++) attached[j] = attached[j + 1];
                        n_attached--;
                        if (selected_idx >= n_attached) selected_idx = n_attached - 1;
                        break;
                    }
                }
            }
            if (dw) {
                for (int i = 0; i < g_nsaved; i++) {
                    if (g_saved[i].win == dw) {
                        restore_one_saved(ctx, &g_saved[i]);
                    }
                }
            }
            if (n_attached == 0 && g_host_win && vw > 0 && vh > 0) {
                apply_cutouts(ctx, g_host_win, vw, vh, NULL, 0);
            }
            if (id_str[0]) printf("{\"id\":\"%s\",\"ok\":true}\n", id_str);
        } else if (strcmp(op, "present") == 0) {
            int vis_int = 1;
            if (strstr(line, "\"visible\":false")) vis_int = 0;
            visible = vis_int != 0;
            if (!visible) {
                if (g_host_win && vw > 0 && vh > 0) apply_cutouts(ctx, g_host_win, vw, vh, NULL, 0);
                for (int i = 0; i < n_attached; i++) ewmh_msg(ctx, attached[i], ctx->wm_change_state, 3, 0, 0, 0);
            } else if (n_attached > 0 && g_host_win && vw > 0 && vh > 0) {
                rect_t hole = { vx, vy, vx + vw, vy + vh };
                apply_cutouts(ctx, g_host_win, vw, vh, &hole, 1);
                if (selected_idx >= 0 && selected_idx < n_attached) activate_win(ctx, attached[selected_idx], NULL);
            }
            if (id_str[0]) printf("{\"id\":\"%s\",\"ok\":true}\n", id_str);
        } else if (strcmp(op, "release") == 0 || strcmp(op, "dispose") == 0) {
            restore_all_saved(ctx);
            n_attached = 0;
            if (id_str[0]) printf("{\"id\":\"%s\",\"ok\":true}\n", id_str);
            if (strcmp(op, "dispose") == 0) break;
        } else {
            if (id_str[0]) printf("{\"id\":\"%s\",\"ok\":true}\n", id_str);
        }
    }
    restore_all_saved(ctx);
    return 0;
}

int main(int argc, char **argv) {
    if (argc < 2) return 2;
    x11_ctx_t ctx; if (!x11_init(&ctx)) { fprintf(stderr, "papers-x11d: X11 connect failed\n"); return 1; }
    int rc = 0;
    if (strcmp(argv[1], "--window-helper") == 0) rc = run_helper(&ctx);
    else if (strcmp(argv[1], "--pane-coordinator") == 0) rc = run_pane_coordinator(&ctx, argc >= 3 ? (xcb_window_t)strtoul(argv[2], NULL, 0) : 0);
    else if (strcmp(argv[1], "--fg-bridge") == 0 && argc >= 3) {
        if (strcmp(argv[2], "foreground") == 0) printf("%u\n", get_active(&ctx));
        else if (strcmp(argv[2], "is-window") == 0 && argc >= 4) { win_info_t i; rc = observe_win(&ctx, (xcb_window_t)strtoul(argv[3], NULL, 0), &i) ? 0 : 1; }
        else if (strcmp(argv[2], "activate") == 0 && argc >= 4) {
            xcb_window_t w = (xcb_window_t)strtoul(argv[3], NULL, 0), bef = get_active(&ctx); int ms = -2; bool mv = activate_win(&ctx, w, &ms);
            printf("{\"handle\":%u,\"raised\":%s,\"setForeground\":%s,\"foregroundBefore\":\"%u\",\"foregroundAfter\":\"%u\",\"moved\":%s,\"foregroundSettleMs\":%d}\n", w, mv?"true":"false", mv?"true":"false", bef, get_active(&ctx), mv?"true":"false", ms);
            rc = mv ? 0 : 1;
        } else if (strcmp(argv[2], "next-below") == 0 && argc >= 4) {
            xcb_window_t t = (xcb_window_t)strtoul(argv[3], NULL, 0), *ws = NULL, f = 0; int n = get_clients(&ctx, &ws), idx = -1;
            for (int i = 0; i < n; i++) if (ws[i] == t) { idx = i; break; }
            for (int i = (idx >= 0 ? idx - 1 : n - 1); i >= 0; i--) { win_info_t info; if (observe_win(&ctx, ws[i], &info) && !info.skip_taskbar && !info.minimized) { f = ws[i]; break; } }
            free(ws); printf("%u\n", f);
        } else rc = 2;
    } else if (strcmp(argv[1], "--shape") == 0 && argc >= 5) {
        xcb_window_t xid = (xcb_window_t)strtoul(argv[2], NULL, 0); int hw = atoi(argv[3]), hh = atoi(argv[4]), nh = argc - 5;
        rect_t *holes = nh > 0 ? calloc((size_t)nh, sizeof(rect_t)) : NULL;
        for (int i = 0; i < nh; i++) { int x=0,y=0,w=0,h=0; if (sscanf(argv[5+i], "%d,%d,%d,%d", &x,&y,&w,&h) == 4) holes[i] = (rect_t){x,y,x+w,y+h}; }
        rc = apply_cutouts(&ctx, xid, hw, hh, holes, nh) ? 0 : 1; free(holes);
    } else if (strcmp(argv[1], "--reset-shape") == 0 && argc >= 3) {
        rc = apply_cutouts(&ctx, (xcb_window_t)strtoul(argv[2], NULL, 0), 1, 1, NULL, 0) ? 0 : 1;
    } else if (strcmp(argv[1], "--selftest") == 0) {
        xcb_window_t *ws = NULL; int n = get_clients(&ctx, &ws); xcb_window_t act = get_active(&ctx); free(ws);
        xcb_window_t w = xcb_generate_id(ctx.c); uint32_t v[1] = { ctx.screen->black_pixel };
        xcb_create_window(ctx.c, XCB_COPY_FROM_PARENT, w, ctx.screen->root, -500, -500, 400, 300, 0, XCB_WINDOW_CLASS_INPUT_OUTPUT, ctx.screen->root_visual, XCB_CW_BACK_PIXEL, v);
        rect_t holes[2] = { {20, 40, 180, 260}, {200, 40, 380, 260} };
        apply_cutouts(&ctx, w, 400, 300, holes, 2);
        xcb_shape_get_rectangles_reply_t *br = xcb_shape_get_rectangles_reply(ctx.c, xcb_shape_get_rectangles(ctx.c, w, XCB_SHAPE_SK_BOUNDING), NULL);
        xcb_shape_get_rectangles_reply_t *ir = xcb_shape_get_rectangles_reply(ctx.c, xcb_shape_get_rectangles(ctx.c, w, XCB_SHAPE_SK_INPUT), NULL);
        int bl = br ? xcb_shape_get_rectangles_rectangles_length(br) : -1, il = ir ? xcb_shape_get_rectangles_rectangles_length(ir) : -1;
        free(br); free(ir); xcb_destroy_window(ctx.c, w); xcb_flush(ctx.c);
        printf("{\"ok\":true,\"clientCount\":%d,\"activeWindow\":%u,\"shapeBoundingRects\":%d,\"shapeInputRects\":%d}\n", n, act, bl, il);
        rc = (bl > 0 && il > 0) ? 0 : 1;
    } else rc = 2;
    xcb_disconnect(ctx.c);
    return rc;
}
