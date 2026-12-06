const std = @import("std");
const App = @import("app.zig").App;
const crypto = @import("crypto.zig");
const db_mod = @import("db.zig");
const envelope = @import("envelope.zig");
const respond = @import("respond.zig");
const log = @import("log.zig");

const Allocator = std.mem.Allocator;
const Request = std.http.Server.Request;

pub const max_body_bytes: usize = 5 * 1024 * 1024;
pub const max_skew_secs: i64 = 60;
pub const max_unused_prekeys: i64 = 200;
pub const max_prekeys_per_call: usize = 100;
pub const pull_limit: i64 = 100;
pub const version = "1.0.0";

pub const AuthHeaders = struct {
    id: ?[]const u8 = null,
    timestamp: ?[]const u8 = null,
    signature: ?[]const u8 = null,
};

pub const AuthError = error{
    MissingAuth,
    BadTimestamp,
    Skew,
    UnknownUser,
    BadSignature,
    Internal,
    OutOfMemory,
};

pub fn verifyWithKey(
    arena: Allocator,
    sig_pub_key: [32]u8,
    method: []const u8,
    target: []const u8,
    headers: AuthHeaders,
    body: []const u8,
    now: i64,
) AuthError!void {
    const id = headers.id orelse return error.MissingAuth;
    const ts = headers.timestamp orelse return error.MissingAuth;
    const sig_text = headers.signature orelse return error.MissingAuth;
    const stamp = std.fmt.parseInt(i64, ts, 10) catch return error.BadTimestamp;
    const diff = if (now > stamp) now - stamp else stamp - now;
    if (diff > max_skew_secs) return error.Skew;
    const sig = crypto.decodeBase64Fixed(64, sig_text) catch return error.BadSignature;
    const message = try crypto.authMessage(arena, method, target, ts, body, id);
    if (!crypto.verify(sig_pub_key, message, sig)) return error.BadSignature;
}

pub fn authenticate(
    db: *db_mod.Db,
    arena: Allocator,
    method: []const u8,
    target: []const u8,
    headers: AuthHeaders,
    body: []const u8,
    now: i64,
) AuthError!db_mod.User {
    const id = headers.id orelse return error.MissingAuth;
    if (!crypto.isHexId(id)) return error.UnknownUser;
    const user = (db.getUserById(arena, id) catch return error.Internal) orelse return error.UnknownUser;
    try verifyWithKey(arena, user.sig_pub_key, method, target, headers, body, now);
    return user;
}

pub fn validHandle(handle: []const u8) bool {
    if (handle.len < 3 or handle.len > 32) return false;
    for (handle) |ch| {
        const ok = (ch >= 'a' and ch <= 'z') or (ch >= '0' and ch <= '9') or ch == '-';
        if (!ok) return false;
    }
    return true;
}

pub fn lowerHandle(arena: Allocator, handle: []const u8) Allocator.Error![]u8 {
    const out = try arena.alloc(u8, handle.len);
    for (handle, 0..) |ch, i| out[i] = std.ascii.toLower(ch);
    return out;
}

const PrekeyIn = struct {
    id: i64,
    key: []const u8,
};

const RegisterBody = struct {
    pub_key: []const u8,
    sig_pub_key: []const u8,
    handle: []const u8,
    prekeys: []const PrekeyIn = &.{},
};

const PrekeysBody = struct {
    prekeys: []const PrekeyIn,
};

const RequestInfo = struct {
    method: []const u8,
    target: []const u8,
    path: []const u8,
    query: []const u8,
    headers: AuthHeaders,
    body: []const u8,
};

fn authFailure(request: *Request, arena: Allocator, err: AuthError) !void {
    const code: []const u8 = switch (err) {
        error.MissingAuth => "missing_auth",
        error.BadTimestamp => "bad_timestamp",
        error.Skew => "clock_skew",
        error.UnknownUser => "unknown_user",
        error.BadSignature => "bad_signature",
        error.Internal => "internal",
        error.OutOfMemory => "internal",
    };
    const status: std.http.Status = if (err == error.Internal or err == error.OutOfMemory) .internal_server_error else .unauthorized;
    try respond.jsonError(request, arena, status, code);
}

fn queryParam(query: []const u8, name: []const u8) ?[]const u8 {
    var it = std.mem.splitScalar(u8, query, '&');
    while (it.next()) |pair| {
        const eq = std.mem.indexOfScalar(u8, pair, '=') orelse continue;
        if (std.mem.eql(u8, pair[0..eq], name)) return pair[eq + 1 ..];
    }
    return null;
}

fn parsePrekeys(arena: Allocator, input: []const PrekeyIn) ?[]db_mod.Prekey {
    if (input.len > max_prekeys_per_call) return null;
    const out = arena.alloc(db_mod.Prekey, input.len) catch return null;
    for (input, 0..) |item, i| {
        if (item.id < 0) return null;
        const key = crypto.decodeBase64Fixed(32, item.key) catch return null;
        out[i] = .{ .id = item.id, .key = key };
    }
    return out;
}

fn handleRegister(app: *App, request: *Request, arena: Allocator, info: RequestInfo, now: i64) !void {
    const parsed = std.json.parseFromSliceLeaky(RegisterBody, arena, info.body, .{ .ignore_unknown_fields = true }) catch {
        return respond.jsonError(request, arena, .bad_request, "invalid_body");
    };
    const pub_key = crypto.decodeBase64Fixed(32, parsed.pub_key) catch return respond.jsonError(request, arena, .bad_request, "invalid_pub_key");
    const sig_pub_key = crypto.decodeBase64Fixed(32, parsed.sig_pub_key) catch return respond.jsonError(request, arena, .bad_request, "invalid_sig_pub_key");
    const handle = try lowerHandle(arena, parsed.handle);
    if (!validHandle(handle)) return respond.jsonError(request, arena, .bad_request, "invalid_handle");
    const keys = parsePrekeys(arena, parsed.prekeys) orelse return respond.jsonError(request, arena, .bad_request, "invalid_prekeys");

    const id = crypto.userIdFromKeys(pub_key, sig_pub_key);
    var headers = info.headers;
    if (headers.id == null or !std.mem.eql(u8, headers.id.?, &id)) headers.id = null;
    verifyWithKey(arena, sig_pub_key, info.method, info.target, headers, info.body, now) catch |e| return authFailure(request, arena, e);

    const result = app.db.insertUser(&id, pub_key, sig_pub_key, handle, now) catch return respond.jsonError(request, arena, .internal_server_error, "internal");
    switch (result) {
        .handle_taken => return respond.jsonError(request, arena, .conflict, "handle_taken"),
        .id_taken => return respond.jsonError(request, arena, .conflict, "already_registered"),
        .created => {},
    }
    if (keys.len > 0) {
        _ = app.db.insertPrekeys(&id, keys, max_unused_prekeys) catch return respond.jsonError(request, arena, .internal_server_error, "internal");
    }
    try respond.json(request, arena, .created, .{ .id = @as([]const u8, &id), .handle = handle });
}

fn handleBundle(app: *App, request: *Request, arena: Allocator, info: RequestInfo, handle: []const u8, now: i64) !void {
    _ = authenticate(app.db, arena, info.method, info.target, info.headers, info.body, now) catch |e| return authFailure(request, arena, e);
    const lowered = try lowerHandle(arena, handle);
    const user = (app.db.getUserByHandle(arena, lowered) catch return respond.jsonError(request, arena, .internal_server_error, "internal")) orelse
        return respond.jsonError(request, arena, .not_found, "not_found");
    const prekey = app.db.takePrekey(user.id) catch return respond.jsonError(request, arena, .internal_server_error, "internal");
    const pub_b64 = try crypto.encodeBase64Alloc(arena, &user.pub_key);
    const sig_b64 = try crypto.encodeBase64Alloc(arena, &user.sig_pub_key);
    if (prekey) |pk| {
        const opk_b64 = try crypto.encodeBase64Alloc(arena, &pk.key);
        try respond.json(request, arena, .ok, .{
            .id = user.id,
            .handle = user.handle,
            .pub_key = pub_b64,
            .sig_pub_key = sig_b64,
            .opk = .{ .id = pk.id, .key = opk_b64 },
        });
    } else {
        try respond.json(request, arena, .ok, .{
            .id = user.id,
            .handle = user.handle,
            .pub_key = pub_b64,
            .sig_pub_key = sig_b64,
            .opk = null,
        });
    }
}

fn handlePrekeys(app: *App, request: *Request, arena: Allocator, info: RequestInfo, now: i64) !void {
    const user = authenticate(app.db, arena, info.method, info.target, info.headers, info.body, now) catch |e| return authFailure(request, arena, e);
    const parsed = std.json.parseFromSliceLeaky(PrekeysBody, arena, info.body, .{ .ignore_unknown_fields = true }) catch {
        return respond.jsonError(request, arena, .bad_request, "invalid_body");
    };
    const keys = parsePrekeys(arena, parsed.prekeys) orelse return respond.jsonError(request, arena, .bad_request, "invalid_prekeys");
    const inserted = app.db.insertPrekeys(user.id, keys, max_unused_prekeys) catch return respond.jsonError(request, arena, .internal_server_error, "internal");
    try respond.json(request, arena, .ok, .{ .inserted = inserted });
}

fn envelopeFailure(request: *Request, arena: Allocator, err: envelope.EnvelopeError) !void {
    const Mapping = struct { status: std.http.Status, code: []const u8 };
    const m: Mapping = switch (err) {
        error.InvalidEnvelope => .{ .status = .bad_request, .code = "invalid_envelope" },
        error.SenderMismatch => .{ .status = .forbidden, .code = "sender_mismatch" },
        error.UnknownSender => .{ .status = .unauthorized, .code = "unknown_sender" },
        error.UnknownRecipient => .{ .status = .not_found, .code = "unknown_recipient" },
        error.BadSignature => .{ .status = .unauthorized, .code = "bad_envelope_signature" },
        error.Duplicate => .{ .status = .conflict, .code = "duplicate" },
        error.TooLarge => .{ .status = .payload_too_large, .code = "too_large" },
        error.Internal => .{ .status = .internal_server_error, .code = "internal" },
        error.OutOfMemory => .{ .status = .internal_server_error, .code = "internal" },
    };
    try respond.jsonError(request, arena, m.status, m.code);
}

fn handlePostEnvelope(app: *App, request: *Request, arena: Allocator, info: RequestInfo, now: i64) !void {
    const user = authenticate(app.db, arena, info.method, info.target, info.headers, info.body, now) catch |e| return authFailure(request, arena, e);
    const parsed = std.json.parseFromSliceLeaky(envelope.Incoming, arena, info.body, .{ .ignore_unknown_fields = true }) catch {
        return respond.jsonError(request, arena, .bad_request, "invalid_body");
    };
    const accepted = envelope.accept(app, arena, parsed, user.id, now) catch |e| return envelopeFailure(request, arena, e);
    try respond.json(request, arena, .created, .{ .id = parsed.id, .delivered_live = accepted.delivered_live, .expires_at = accepted.expires_at });
}

fn handlePullEnvelopes(app: *App, request: *Request, arena: Allocator, info: RequestInfo, now: i64) !void {
    const user = authenticate(app.db, arena, info.method, info.target, info.headers, info.body, now) catch |e| return authFailure(request, arena, e);
    var since: i64 = 0;
    if (queryParam(info.query, "since")) |text| {
        since = std.fmt.parseInt(i64, text, 10) catch return respond.jsonError(request, arena, .bad_request, "invalid_cursor");
        if (since < 0) return respond.jsonError(request, arena, .bad_request, "invalid_cursor");
    }
    const stored = app.db.pullEnvelopes(arena, user.id, since, pull_limit, now) catch return respond.jsonError(request, arena, .internal_server_error, "internal");
    const wire = try arena.alloc(envelope.Incoming, stored.len);
    var cursor: i64 = since;
    for (stored, 0..) |item, i| {
        wire[i] = envelope.toWire(arena, item) catch return respond.jsonError(request, arena, .internal_server_error, "internal");
        cursor = item.rowid;
    }
    const burnt = app.db.pendingBurnt(arena, user.id, 500) catch return respond.jsonError(request, arena, .internal_server_error, "internal");
    try respond.json(request, arena, .ok, .{ .envelopes = wire, .cursor = cursor, .burnt = burnt, .more = stored.len == @as(usize, @intCast(pull_limit)) });
}

fn handleDeleteEnvelope(app: *App, request: *Request, arena: Allocator, info: RequestInfo, id: []const u8, now: i64) !void {
    const user = authenticate(app.db, arena, info.method, info.target, info.headers, info.body, now) catch |e| return authFailure(request, arena, e);
    const removed = envelope.retract(app, arena, id, user.id) catch |e| return envelopeFailure(request, arena, e);
    if (!removed) return respond.jsonError(request, arena, .not_found, "not_found");
    try respond.json(request, arena, .ok, .{ .purged = true });
}

fn handleAckEnvelope(app: *App, request: *Request, arena: Allocator, info: RequestInfo, id: []const u8, now: i64) !void {
    const user = authenticate(app.db, arena, info.method, info.target, info.headers, info.body, now) catch |e| return authFailure(request, arena, e);
    const done = envelope.acknowledge(app, arena, id, user.id, now) catch |e| return envelopeFailure(request, arena, e);
    if (!done) return respond.jsonError(request, arena, .not_found, "not_found");
    try respond.json(request, arena, .ok, .{ .burnt = true });
}

fn handleBurntAck(app: *App, request: *Request, arena: Allocator, info: RequestInfo, id: []const u8, now: i64) !void {
    const user = authenticate(app.db, arena, info.method, info.target, info.headers, info.body, now) catch |e| return authFailure(request, arena, e);
    if (!crypto.isUuid(id)) return respond.jsonError(request, arena, .bad_request, "invalid_envelope");
    app.db.deleteAck(id, user.id) catch return respond.jsonError(request, arena, .internal_server_error, "internal");
    try respond.json(request, arena, .ok, .{ .cleared = true });
}

fn handleMeta(request: *Request, arena: Allocator) !void {
    try respond.json(request, arena, .ok, .{
        .name = "veilserver",
        .version = version,
        .protocol = 1,
        .server_time = std.time.timestamp(),
        .capabilities = [_][]const u8{ "burn_on_read", "ttl", "prekeys", "ws_relay", "presence", "typing" },
        .limits = .{
            .max_body_bytes = max_body_bytes,
            .max_ws_frame_bytes = 1024 * 1024,
            .max_ws_msgs_per_sec = 20,
            .max_ws_sessions_per_user = 100,
            .unopened_ttl_secs = envelope.unopened_ttl_secs,
            .max_ttl_secs = envelope.max_ttl_secs,
        },
    });
}

pub fn routeLabel(path: []const u8) []const u8 {
    if (std.mem.eql(u8, path, "/healthz")) return "healthz";
    if (std.mem.startsWith(u8, path, "/api/v1/users/")) return "bundle";
    if (std.mem.startsWith(u8, path, "/api/v1/envelopes")) return "envelopes";
    if (std.mem.startsWith(u8, path, "/api/v1/burnt")) return "burnt";
    if (std.mem.startsWith(u8, path, "/api/v1/")) return "api";
    return "static";
}

pub fn isApiPath(path: []const u8) bool {
    return std.mem.eql(u8, path, "/healthz") or std.mem.startsWith(u8, path, "/api/v1/") or std.mem.eql(u8, path, "/api/v1");
}

pub fn dispatch(app: *App, request: *Request, arena: Allocator) !bool {
    const now = std.time.timestamp();
    const method_enum = request.head.method;
    const method = try arena.dupe(u8, @tagName(method_enum));
    const target = try arena.dupe(u8, request.head.target);
    const content_length = request.head.content_length;

    var headers: AuthHeaders = .{};
    var it = request.iterateHeaders();
    while (it.next()) |h| {
        if (std.ascii.eqlIgnoreCase(h.name, "x-veil-id")) headers.id = try arena.dupe(u8, h.value);
        if (std.ascii.eqlIgnoreCase(h.name, "x-veil-timestamp")) headers.timestamp = try arena.dupe(u8, h.value);
        if (std.ascii.eqlIgnoreCase(h.name, "x-veil-signature")) headers.signature = try arena.dupe(u8, h.value);
    }

    const query_start = std.mem.indexOfScalar(u8, target, '?');
    const path = if (query_start) |q| target[0..q] else target;
    const query = if (query_start) |q| target[q + 1 ..] else "";

    const has_body = method_enum == .POST or method_enum == .PUT or method_enum == .PATCH;
    var body: []const u8 = "";
    if (has_body) {
        const len = content_length orelse {
            try respond.jsonClose(request, arena, .length_required, "length_required");
            return false;
        };
        if (len > max_body_bytes) {
            try respond.jsonClose(request, arena, .payload_too_large, "too_large");
            return false;
        }
        if (len > 0) {
            var transfer: [4096]u8 = undefined;
            const reader = request.readerExpectContinue(&transfer) catch return false;
            body = reader.readAlloc(arena, @intCast(len)) catch return false;
        }
    }

    const info: RequestInfo = .{
        .method = method,
        .target = target,
        .path = path,
        .query = query,
        .headers = headers,
        .body = body,
    };

    if (std.mem.eql(u8, path, "/healthz")) {
        if (method_enum != .GET and method_enum != .HEAD) return methodNotAllowed(request, arena);
        try respond.json(request, arena, .ok, .{ .status = "ok" });
        return true;
    }
    if (std.mem.eql(u8, path, "/api/v1/meta")) {
        if (method_enum != .GET and method_enum != .HEAD) return methodNotAllowed(request, arena);
        try handleMeta(request, arena);
        return true;
    }
    if (std.mem.eql(u8, path, "/api/v1/register")) {
        if (method_enum != .POST) return methodNotAllowed(request, arena);
        try handleRegister(app, request, arena, info, now);
        return true;
    }
    if (std.mem.eql(u8, path, "/api/v1/prekeys")) {
        if (method_enum != .POST) return methodNotAllowed(request, arena);
        try handlePrekeys(app, request, arena, info, now);
        return true;
    }
    if (std.mem.eql(u8, path, "/api/v1/envelopes")) {
        switch (method_enum) {
            .POST => try handlePostEnvelope(app, request, arena, info, now),
            .GET => try handlePullEnvelopes(app, request, arena, info, now),
            else => return methodNotAllowed(request, arena),
        }
        return true;
    }

    const users_prefix = "/api/v1/users/";
    if (std.mem.startsWith(u8, path, users_prefix)) {
        const rest = path[users_prefix.len..];
        const suffix = "/bundle";
        if (std.mem.endsWith(u8, rest, suffix) and rest.len > suffix.len) {
            if (method_enum != .GET) return methodNotAllowed(request, arena);
            try handleBundle(app, request, arena, info, rest[0 .. rest.len - suffix.len], now);
            return true;
        }
    }

    const env_prefix = "/api/v1/envelopes/";
    if (std.mem.startsWith(u8, path, env_prefix)) {
        const rest = path[env_prefix.len..];
        const ack_suffix = "/ack";
        if (std.mem.endsWith(u8, rest, ack_suffix)) {
            if (method_enum != .POST) return methodNotAllowed(request, arena);
            try handleAckEnvelope(app, request, arena, info, rest[0 .. rest.len - ack_suffix.len], now);
            return true;
        }
        if (std.mem.indexOfScalar(u8, rest, '/') == null) {
            if (method_enum != .DELETE) return methodNotAllowed(request, arena);
            try handleDeleteEnvelope(app, request, arena, info, rest, now);
            return true;
        }
    }

    const burnt_prefix = "/api/v1/burnt/";
    if (std.mem.startsWith(u8, path, burnt_prefix)) {
        if (method_enum != .DELETE) return methodNotAllowed(request, arena);
        try handleBurntAck(app, request, arena, info, path[burnt_prefix.len..], now);
        return true;
    }

    try respond.jsonError(request, arena, .not_found, "not_found");
    return true;
}

fn methodNotAllowed(request: *Request, arena: Allocator) !bool {
    try respond.jsonError(request, arena, .method_not_allowed, "method_not_allowed");
    return true;
}
