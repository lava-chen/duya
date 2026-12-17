/* Minimal PipeWire ABI boundary. All resource ownership remains on the capture
 * thread; no user action, permission dialog, socket discovery, or subprocess. */
#include <errno.h>
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>

#include <pipewire/pipewire.h>
#include <spa/buffer/meta.h>
#include <spa/param/buffers.h>
#include <spa/param/video/format-utils.h>
#include <spa/pod/builder.h>

typedef bool (*stop_fn)(void *);
typedef void (*frame_fn)(void *, const uint8_t *, size_t, uint32_t, uint32_t,
                         uint32_t, uint32_t, int32_t, int32_t);

struct worker {
    struct pw_stream *stream;
    struct spa_video_info_raw format;
    void *user;
    frame_fn frame;
    bool negotiated;
    bool failed;
    bool was_streaming;
    uint32_t format_code;
};

static void state_changed(void *opaque, enum pw_stream_state old, enum pw_stream_state state, const char *error) {
    struct worker *w = opaque;
    (void)old;
    (void)error;
    if (state == PW_STREAM_STATE_ERROR ||
        (w->was_streaming && state == PW_STREAM_STATE_UNCONNECTED)) w->failed = true;
    if (state == PW_STREAM_STATE_STREAMING) w->was_streaming = true;
}

static void format_changed(void *opaque, uint32_t id, const struct spa_pod *param) {
    struct worker *w = opaque;
    if (id != SPA_PARAM_Format) return;
    w->negotiated = false;
    if (!param) return;
    uint32_t media_type = 0, subtype = 0;
    if (spa_format_parse(param, &media_type, &subtype) < 0 ||
        media_type != SPA_MEDIA_TYPE_video || subtype != SPA_MEDIA_SUBTYPE_raw ||
        spa_format_video_raw_parse(param, &w->format) < 0 ||
        w->format.size.width == 0 || w->format.size.height == 0 ||
        w->format.size.width > 8192 || w->format.size.height > 8192 ||
        ((uint64_t)w->format.size.width * w->format.size.height * 4) > (64u << 20)) {
        w->failed = true;
        return;
    }
    switch (w->format.format) {
        case SPA_VIDEO_FORMAT_RGBA: w->format_code = 0; break;
        case SPA_VIDEO_FORMAT_BGRA: w->format_code = 1; break;
        case SPA_VIDEO_FORMAT_RGBx: w->format_code = 2; break;
        case SPA_VIDEO_FORMAT_BGRx: w->format_code = 3; break;
        default: w->failed = true; return;
    }
    int32_t stride = (int32_t)w->format.size.width * 4;
    int32_t size = stride * (int32_t)w->format.size.height;
    uint8_t storage[512];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(storage, sizeof(storage));
    const struct spa_pod *params[] = {
        spa_pod_builder_add_object(&b, SPA_TYPE_OBJECT_ParamBuffers, SPA_PARAM_Buffers,
            SPA_PARAM_BUFFERS_buffers, SPA_POD_CHOICE_RANGE_Int(4, 2, 8),
            SPA_PARAM_BUFFERS_blocks, SPA_POD_Int(1),
            SPA_PARAM_BUFFERS_size, SPA_POD_CHOICE_RANGE_Int(size, size, (64 << 20)),
            SPA_PARAM_BUFFERS_stride, SPA_POD_CHOICE_RANGE_Int(stride, stride, (1 << 18)),
            SPA_PARAM_BUFFERS_dataType, SPA_POD_CHOICE_FLAGS_Int((1 << SPA_DATA_MemFd) | (1 << SPA_DATA_MemPtr))),
        spa_pod_builder_add_object(&b, SPA_TYPE_OBJECT_ParamMeta, SPA_PARAM_Meta,
            SPA_PARAM_META_type, SPA_POD_Id(SPA_META_Cursor),
            SPA_PARAM_META_size, SPA_POD_CHOICE_RANGE_Int(4096, (int32_t)sizeof(struct spa_meta_cursor), (256 << 10))),
    };
    if (pw_stream_update_params(w->stream, params, 2) < 0) {
        w->failed = true;
        return;
    }
    w->negotiated = true;
}

static void stream_process(void *opaque) {
    struct worker *w = opaque;
    struct pw_buffer *entry;
    /* Drain a bounded batch, recycle all but the newest buffer. */
    struct pw_buffer *latest = NULL;
    for (int i = 0; i < 8 && (entry = pw_stream_dequeue_buffer(w->stream)); ++i) {
        if (latest) pw_stream_queue_buffer(w->stream, latest);
        latest = entry;
    }
    if (!latest) return;
    struct spa_buffer *buffer = latest->buffer;
    if (w->negotiated && buffer && buffer->n_datas == 1) {
        struct spa_data *plane = &buffer->datas[0];
        struct spa_chunk *chunk = plane->chunk;
        const struct spa_meta_region *crop = spa_buffer_find_meta_data(buffer, SPA_META_VideoCrop, sizeof(*crop));
        const struct spa_meta_cursor *cursor = spa_buffer_find_meta_data(buffer, SPA_META_Cursor, sizeof(*cursor));
        /* Treat missing/invalid metadata as unknown for this frame; don't bind an old cursor to a new frame. */
        int32_t x = -1, y = -1;
        if (cursor && spa_meta_cursor_is_valid(cursor)
            && (!crop || !spa_meta_region_is_valid(crop) ||
                (crop->region.position.x == 0 && crop->region.position.y == 0 &&
                 crop->region.size.width == w->format.size.width &&
                 crop->region.size.height == w->format.size.height))) {
            x = cursor->position.x;
            y = cursor->position.y;
        }
        if (plane->data && chunk && plane->maxsize && chunk->stride > 0 &&
            !(chunk->flags & SPA_CHUNK_FLAG_CORRUPTED)) {
            uint32_t offset = chunk->offset % plane->maxsize;
            if (chunk->size <= plane->maxsize - offset && chunk->size <= (64u << 20)) {
                w->frame(w->user, (const uint8_t *)plane->data + offset, chunk->size,
                         w->format.size.width, w->format.size.height, (uint32_t)chunk->stride,
                         w->format_code, x, y);
            }
        }
    }
    pw_stream_queue_buffer(w->stream, latest);
}

static const struct pw_stream_events events = {
    PW_VERSION_STREAM_EVENTS,
    .state_changed = state_changed,
    .param_changed = format_changed,
    .process = stream_process,
};

static void core_error(void *opaque, uint32_t id, int seq, int res, const char *message) {
    (void)seq;
    (void)message;
    if (id == PW_ID_CORE || res == -EPIPE) ((struct worker *)opaque)->failed = true;
}

static const struct pw_core_events core_events = {
    PW_VERSION_CORE_EVENTS,
    .error = core_error,
};

/* Takes ownership of the exact portal-authorized remote fd, even on failure. */
int duya_capture_pipewire(int fd, uint32_t node, void *user, stop_fn stop, frame_fn frame) {
    struct worker w = { .user = user, .frame = frame };
    struct pw_main_loop *loop = NULL;
    struct pw_context *context = NULL;
    struct pw_core *core = NULL;
    struct spa_hook stream_listener = {0}, core_listener = {0};
    int result = -EIO;
    pw_init(NULL, NULL);
    loop = pw_main_loop_new(NULL);
    if (!loop) goto out;
    struct pw_loop *hooks = pw_main_loop_get_loop(loop);
    context = pw_context_new(hooks, NULL, 0);
    if (!context) goto out;
    core = pw_context_connect_fd(context, fd, NULL, 0);
    /* PipeWire owns the fd regardless of the connection result. */
    fd = -1;
    if (!core) goto out;
    pw_core_add_listener(core, &core_listener, &core_events, &w);
    w.stream = pw_stream_new(core, "Duya ScreenCast", pw_properties_new(
        PW_KEY_MEDIA_TYPE, "Video", PW_KEY_MEDIA_CATEGORY, "Capture", PW_KEY_MEDIA_ROLE, "Screen", NULL));
    if (!w.stream) goto out;
    pw_stream_add_listener(w.stream, &stream_listener, &events, &w);
    uint8_t storage[1024];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(storage, sizeof(storage));
    const struct spa_pod *params[] = {
        spa_pod_builder_add_object(&b, SPA_TYPE_OBJECT_Format, SPA_PARAM_EnumFormat,
            SPA_FORMAT_mediaType, SPA_POD_Id(SPA_MEDIA_TYPE_video),
            SPA_FORMAT_mediaSubtype, SPA_POD_Id(SPA_MEDIA_SUBTYPE_raw),
            SPA_FORMAT_VIDEO_format, SPA_POD_CHOICE_ENUM_Id(5,
                SPA_VIDEO_FORMAT_BGRx, SPA_VIDEO_FORMAT_BGRx, SPA_VIDEO_FORMAT_RGBx,
                SPA_VIDEO_FORMAT_BGRA, SPA_VIDEO_FORMAT_RGBA),
            SPA_FORMAT_VIDEO_size, SPA_POD_CHOICE_RANGE_Rectangle(
                &SPA_RECTANGLE(1920, 1080), &SPA_RECTANGLE(1, 1), &SPA_RECTANGLE(8192, 8192))),
    };
    if (pw_stream_connect(w.stream, PW_DIRECTION_INPUT, node,
            PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS, params, 1) < 0) goto out;
    pw_loop_enter(hooks);
    while (!stop(user) && !w.failed) {
        int res = pw_loop_iterate(hooks, 25);
        if (res < 0 && res != -EINTR) break;
    }
    pw_loop_leave(hooks);
    if (stop(user)) result = 0;
out:
    if (w.stream) pw_stream_destroy(w.stream);
    if (core) pw_core_disconnect(core);
    if (context) pw_context_destroy(context);
    if (loop) pw_main_loop_destroy(loop);
    if (fd >= 0) close(fd);
    return result;
}
