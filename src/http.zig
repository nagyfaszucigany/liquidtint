const std = @import("std");
const App = @import("app.zig").App;
const api = @import("api.zig");
const ws = @import("ws.zig");
const respond = @import("respond.zig");
const log = @import("log.zig");

const Allocator = std.mem.Allocator;
const Request = std.http.Server.Request;

const http_head_limit: usize = 16 * 1024;
const send_buffer_bytes: usize = 64 * 1024;
const max_static_bytes: usize = 32 * 1024 * 1024;
const http_receive_timeout_secs: i32 = 30;
const send_timeout_secs: i32 = 5;

pub const ContentType = struct {
    ext: []const u8,
    mime: []const u8,
};

const content_types = [_]ContentType{
    .{ .ext = ".html", .mime = "text/html; charset=utf-8" },
    .{ .ext = ".js", .mime = "text/javascript; charset=utf-8" },
    .{ .ext = ".mjs", .mime = "text/javascript; charset=utf-8" },
    .{ .ext = ".css", .mime = "text/css; charset=utf-8" },
    .{ .ext = ".json", .mime = "application/json; charset=utf-8" },
    .{ .ext = ".webmanifest", .mime = "application/manifest+json; charset=utf-8" },
    .{ .ext = ".svg", .mime = "image/svg+xml" },
    .{ .ext = ".png", .mime = "image/png" },
    .{ .ext = ".jpg", .mime = "image/jpeg" },
    .{ .ext = ".jpeg", .mime = "image/jpeg" },
    .{ .ext = ".ico", .mime = "image/x-icon" },
    .{ .ext = ".webp", .mime = "image/webp" },
    .{ .ext = ".woff2", .mime = "font/woff2" },
    .{ .ext = ".woff", .mime = "font/woff" },
    .{ .ext = ".txt", .mime = "text/plain; charset=utf-8" },
    .{ .ext = ".map", .mime = "application/json; charset=utf-8" },
    .{ .ext = ".wasm", .mime = "application/wasm" },
};

pub fn contentTypeFor(path: []const u8) []const u8 {
    const ext = std.fs.path.extension(path);
    for (content_types) |entry| {
        if (std.ascii.eqlIgnoreCase(entry.ext, ext)) return entry.mime;
    }
    return "application/octet-stream";
}

pub fn cacheControlFor(path: []const u8) []const u8 {
    if (std.mem.startsWith(u8, path, "/assets/")) return "public, max-age=31536000, immutable";
    return "no-cache";
}

pub fn safePath(path: []const u8) bool {
    if (path.len == 0 or path[0] != '/') return false;
    if (path.len > 512) return false;
    for (path) |ch| {
        if (ch == 0 or ch == '\\' or ch == '%') return false;
        if (ch < 0x20 or ch == 0x7f) return false;
    }
    var it = std.mem.splitScalar(u8, path, '/');
    while (it.next()) |segment| {
        if (std.mem.eql(u8, segment, "..") or std.mem.eql(u8, segment, ".")) return false;
    }
    return true;
}

fn setTimeouts(stream: std.net.Stream, recv_secs: i32, send_secs: i32) void {
    const recv_tv = std.posix.timeval{ .sec = recv_secs, .usec = 0 };
    const send_tv = std.posix.timeval{ .sec = send_secs, .usec = 0 };
    std.posix.setsockopt(stream.handle, std.posix.SOL.SOCKET, std.posix.SO.RCVTIMEO, std.mem.asBytes(&recv_tv)) catch return;
    std.posix.setsockopt(stream.handle, std.posix.SOL.SOCKET, std.posix.SO.SNDTIMEO, std.mem.asBytes(&send_tv)) catch return;
}

fn readStatic(app: *App, arena: Allocator, rel: []const u8) ?[]u8 {
    var dir = std.fs.cwd().openDir(app.cfg.web_dir, .{}) catch return null;
    defer dir.close();
    const stat = dir.statFile(rel) catch return null;
    if (stat.kind != .file) return null;
    return dir.readFileAlloc(arena, rel, max_static_bytes) catch null;
}

fn serveStatic(app: *App, request: *Request, arena: Allocator, path: []const u8) !void {
    if (!safePath(path)) return respond.jsonError(request, arena, .bad_request, "bad_path");
    const trimmed = std.mem.trimLeft(u8, path, "/");
    const rel = if (trimmed.len == 0 or std.mem.endsWith(u8, path, "/")) "index.html" else trimmed;

    var served_path: []const u8 = path;
    var content = readStatic(app, arena, rel);
    if (content == null) {
        const base = std.fs.path.basename(path);
        const looks_like_file = std.mem.indexOfScalar(u8, base, '.') != null;
        if (looks_like_file) return respond.jsonError(request, arena, .not_found, "not_found");
        content = readStatic(app, arena, "index.html");
        served_path = "/index.html";
    }
    const data = content orelse return respond.jsonError(request, arena, .not_found, "web_bundle_missing");

    const mime = if (std.mem.eql(u8, rel, "index.html")) contentTypeFor("index.html") else contentTypeFor(served_path);
    const cache = if (std.mem.eql(u8, rel, "index.html") or std.mem.eql(u8, served_path, "/index.html")) "no-cache" else cacheControlFor(path);
    const is_sw = std.mem.eql(u8, path, "/sw.js");
    const extra: []const std.http.Header = if (is_sw) &.{.{ .name = "Service-Worker-Allowed", .value = "/" }} else &.{};
    try respond.send(request, arena, .ok, mime, cache, data, true, extra);
}

fn handleRequest(app: *App, request: *Request, stream: std.net.Stream) !bool {
    var arena_state = std.heap.ArenaAllocator.init(app.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    const target_full = request.head.target;
    const q = std.mem.indexOfScalar(u8, target_full, '?');
    const path_view = if (q) |i| target_full[0..i] else target_full;

    switch (request.upgradeRequested()) {
        .websocket => |maybe_key| {
            if (std.mem.eql(u8, path_view, "/ws")) {
                const key = maybe_key orelse {
                    try respond.jsonClose(request, arena, .bad_request, "missing_websocket_key");
                    return false;
                };
                try ws.serve(app, request, stream, key);
                return false;
            }
            try respond.jsonClose(request, arena, .not_found, "not_found");
            return false;
        },
        .other => {
            try respond.jsonClose(request, arena, .bad_request, "unsupported_upgrade");
            return false;
        },
        .none => {},
    }

    const method = request.head.method;
    const path = try arena.dupe(u8, path_view);
    const label = api.routeLabel(path);

    if (api.isApiPath(path)) {
        const keep = try api.dispatch(app, request, arena);
        log.access(@tagName(method), label);
        return keep;
    }

    if (method != .GET and method != .HEAD) {
        try respond.jsonError(request, arena, .method_not_allowed, "method_not_allowed");
        return true;
    }
    try serveStatic(app, request, arena, path);
    log.access(@tagName(method), label);
    return true;
}

pub fn serveConnection(app: *App, connection: std.net.Server.Connection) void {
    defer {
        connection.stream.close();
        _ = app.active_connections.fetchSub(1, .acq_rel);
    }
    const allocator = app.allocator;
    const recv = allocator.alloc(u8, ws.read_buffer_bytes) catch return;
    defer allocator.free(recv);
    const send = allocator.alloc(u8, send_buffer_bytes) catch return;
    defer allocator.free(send);

    setTimeouts(connection.stream, http_receive_timeout_secs, send_timeout_secs);

    var reader = connection.stream.reader(recv);
    var writer = connection.stream.writer(send);
    var server = std.http.Server.init(reader.interface(), &writer.interface);
    server.reader.max_head_len = http_head_limit;

    while (true) {
        var request = server.receiveHead() catch return;
        const keep = handleRequest(app, &request, connection.stream) catch return;
        if (!keep) return;
    }
}
