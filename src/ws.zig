const std = @import("std");
const App = @import("app.zig").App;
const crypto = @import("crypto.zig");
const envelope = @import("envelope.zig");
const hub_mod = @import("hub.zig");
const respond = @import("respond.zig");
const log = @import("log.zig");

const Allocator = std.mem.Allocator;
const Request = std.http.Server.Request;
const Session = hub_mod.Session;

pub const max_frame_bytes: usize = 1024 * 1024;
pub const read_buffer_bytes: usize = max_frame_bytes + 4096;

const Frame = struct {
    @"type": []const u8,
    user_id: ?[]const u8 = null,
    pub_key: ?[]const u8 = null,
    sig_pub_key: ?[]const u8 = null,
    signature: ?[]const u8 = null,
    envelope: ?envelope.Incoming = null,
    id: ?[]const u8 = null,
    to: ?[]const u8 = null,
    watch: ?[]const []const u8 = null,
};

pub fn originAllowed(allowed: []const []const u8, origin: ?[]const u8, host: ?[]const u8) bool {
    const value = origin orelse return true;
    const scheme_end = std.mem.indexOf(u8, value, "://") orelse return false;
    const authority = value[scheme_end + 3 ..];
    if (authority.len == 0) return false;
    if (host) |h| {
        if (std.ascii.eqlIgnoreCase(authority, h)) return true;
    }
    for (allowed) |entry| {
        if (std.ascii.eqlIgnoreCase(entry, value)) return true;
    }
    return false;
}

pub const AuthFrameError = error{
    MissingFields,
    UnknownUser,
    KeyMismatch,
    BadSignature,
    Internal,
    OutOfMemory,
};

pub fn verifyAuthFrame(
    app: *App,
    arena: Allocator,
    nonce_b64: []const u8,
    user_id: ?[]const u8,
    pub_key_b64: ?[]const u8,
    sig_pub_key_b64: ?[]const u8,
    signature_b64: ?[]const u8,
) AuthFrameError![]const u8 {
    const id = user_id orelse return error.MissingFields;
    const pk_text = pub_key_b64 orelse return error.MissingFields;
    const spk_text = sig_pub_key_b64 orelse return error.MissingFields;
    const sig_text = signature_b64 orelse return error.MissingFields;
    if (!crypto.isHexId(id)) return error.UnknownUser;
    const user = (app.db.getUserById(arena, id) catch return error.Internal) orelse return error.UnknownUser;
    const pk = crypto.decodeBase64Fixed(32, pk_text) catch return error.KeyMismatch;
    const spk = crypto.decodeBase64Fixed(32, spk_text) catch return error.KeyMismatch;
    if (!crypto.timingSafeEql(&pk, &user.pub_key) or !crypto.timingSafeEql(&spk, &user.sig_pub_key)) return error.KeyMismatch;
    const sig = crypto.decodeBase64Fixed(64, sig_text) catch return error.BadSignature;
    const message = try crypto.wsAuthMessage(arena, nonce_b64, id);
    if (!crypto.verify(user.sig_pub_key, message, sig)) return error.BadSignature;
    return user.id;
}

fn sendError(session: *Session, arena: Allocator, code: []const u8, id: ?[]const u8) void {
    const frame = if (id) |i|
        std.fmt.allocPrint(arena, "{{\"type\":\"error\",\"code\":\"{s}\",\"id\":\"{s}\"}}", .{ code, i }) catch return
    else
        std.fmt.allocPrint(arena, "{{\"type\":\"error\",\"code\":\"{s}\"}}", .{code}) catch return;
    _ = session.send(frame);
}

fn sendEnvelopeError(session: *Session, arena: Allocator, err: envelope.EnvelopeError, id: ?[]const u8) void {
    const code: []const u8 = switch (err) {
        error.InvalidEnvelope => "invalid_envelope",
        error.SenderMismatch => "sender_mismatch",
        error.UnknownSender => "unknown_sender",
        error.UnknownRecipient => "unknown_recipient",
        error.BadSignature => "bad_envelope_signature",
        error.Duplicate => "duplicate",
        error.TooLarge => "too_large",
        error.Internal => "internal",
        error.OutOfMemory => "internal",
    };
    const safe_id: ?[]const u8 = if (id) |i| (if (crypto.isUuid(i)) i else null) else null;
    sendError(session, arena, code, safe_id);
}

fn flushBurnt(app: *App, session: *Session, arena: Allocator) void {
    const ids = app.db.pendingBurnt(arena, &session.user_id, 500) catch return;
    for (ids) |id| {
        const frame = std.fmt.allocPrint(arena, "{{\"type\":\"burnt\",\"id\":\"{s}\"}}", .{id}) catch return;
        _ = session.send(frame);
    }
}

fn handleAuth(app: *App, session: *Session, arena: Allocator, frame: Frame) bool {
    if (session.authed) {
        sendError(session, arena, "already_authenticated", null);
        return true;
    }
    const nonce_b64 = crypto.encodeBase64Alloc(arena, &session.nonce) catch return false;
    const user_id = verifyAuthFrame(app, arena, nonce_b64, frame.user_id, frame.pub_key, frame.sig_pub_key, frame.signature) catch {
        sendError(session, arena, "auth_failed", null);
        return false;
    };
    if (!app.hub.bind(session, user_id)) {
        sendError(session, arena, "too_many_sessions", null);
        return false;
    }
    const ok = std.fmt.allocPrint(arena, "{{\"type\":\"auth_ok\",\"user_id\":\"{s}\"}}", .{user_id}) catch return false;
    _ = session.send(ok);
    app.db.setPresence(user_id, true, std.time.timestamp()) catch {};
    app.hub.notifyPresence(user_id, true);
    flushBurnt(app, session, arena);
    return true;
}

fn handleMsg(app: *App, session: *Session, arena: Allocator, frame: Frame) void {
    const env = frame.envelope orelse {
        sendError(session, arena, "invalid_envelope", null);
        return;
    };
    const accepted = envelope.accept(app, arena, env, &session.user_id, std.time.timestamp()) catch |e| {
        sendEnvelopeError(session, arena, e, env.id);
        return;
    };
    const reply = std.fmt.allocPrint(
        arena,
        "{{\"type\":\"msg_ok\",\"id\":\"{s}\",\"delivered_live\":{s},\"expires_at\":{d}}}",
        .{ env.id, if (accepted.delivered_live) "true" else "false", accepted.expires_at },
    ) catch return;
    _ = session.send(reply);
}

fn handleAck(app: *App, session: *Session, arena: Allocator, frame: Frame) void {
    const id = frame.id orelse {
        sendError(session, arena, "invalid_envelope", null);
        return;
    };
    const done = envelope.acknowledge(app, arena, id, &session.user_id, std.time.timestamp()) catch |e| {
        sendEnvelopeError(session, arena, e, null);
        return;
    };
    const reply = std.fmt.allocPrint(arena, "{{\"type\":\"ack_ok\",\"id\":\"{s}\",\"found\":{s}}}", .{ id, if (done) "true" else "false" }) catch return;
    _ = session.send(reply);
}

fn handleBurntAck(app: *App, session: *Session, arena: Allocator, frame: Frame) void {
    const id = frame.id orelse return;
    if (!crypto.isUuid(id)) return;
    app.db.deleteAck(id, &session.user_id) catch {
        sendError(session, arena, "internal", null);
    };
}

fn handleTyping(app: *App, session: *Session, arena: Allocator, frame: Frame) void {
    const to = frame.to orelse return;
    if (!crypto.isHexId(to)) return;
    const payload = std.fmt.allocPrint(arena, "{{\"type\":\"typing\",\"from\":\"{s}\"}}", .{&session.user_id}) catch return;
    _ = app.hub.deliver(to, payload);
}

fn handlePresence(app: *App, session: *Session, arena: Allocator, frame: Frame) void {
    const requested = frame.watch orelse return;
    if (requested.len > hub_mod.max_watch_entries) {
        sendError(session, arena, "too_many_watch_entries", null);
        return;
    }
    var ids: std.ArrayList([32]u8) = .empty;
    for (requested) |entry| {
        if (!crypto.isHexId(entry)) continue;
        var key: [32]u8 = undefined;
        @memcpy(&key, entry);
        ids.append(arena, key) catch return;
    }
    app.hub.setWatch(session, ids.items) catch return;
    for (ids.items) |key| {
        const payload = std.fmt.allocPrint(
            arena,
            "{{\"type\":\"presence\",\"user_id\":\"{s}\",\"online\":{s}}}",
            .{ &key, if (app.hub.isOnline(&key)) "true" else "false" },
        ) catch return;
        _ = session.send(payload);
    }
}

fn handleFrame(app: *App, session: *Session, data: []const u8) bool {
    var arena_state = std.heap.ArenaAllocator.init(app.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    const frame = std.json.parseFromSliceLeaky(Frame, arena, data, .{ .ignore_unknown_fields = true }) catch {
        sendError(session, arena, "invalid_frame", null);
        return true;
    };
    const kind = frame.@"type";

    if (!session.allow()) {
        sendError(session, arena, "rate_limited", null);
        return true;
    }

    if (std.mem.eql(u8, kind, "auth")) return handleAuth(app, session, arena, frame);
    if (std.mem.eql(u8, kind, "ping")) {
        _ = session.send("{\"type\":\"pong\"}");
        return true;
    }
    if (std.mem.eql(u8, kind, "pong")) return true;

    if (!session.authed) {
        sendError(session, arena, "not_authenticated", null);
        return true;
    }

    if (std.mem.eql(u8, kind, "msg")) {
        handleMsg(app, session, arena, frame);
    } else if (std.mem.eql(u8, kind, "ack")) {
        handleAck(app, session, arena, frame);
    } else if (std.mem.eql(u8, kind, "burnt_ack")) {
        handleBurntAck(app, session, arena, frame);
    } else if (std.mem.eql(u8, kind, "typing")) {
        handleTyping(app, session, arena, frame);
    } else if (std.mem.eql(u8, kind, "presence")) {
        handlePresence(app, session, arena, frame);
    } else {
        sendError(session, arena, "unknown_type", null);
    }
    return true;
}

pub fn clearReceiveTimeout(stream: std.net.Stream) void {
    const tv = std.posix.timeval{ .sec = 0, .usec = 0 };
    std.posix.setsockopt(stream.handle, std.posix.SOL.SOCKET, std.posix.SO.RCVTIMEO, std.mem.asBytes(&tv)) catch return;
}

pub fn serve(app: *App, request: *Request, stream: std.net.Stream, key: []const u8) !void {
    var arena_state = std.heap.ArenaAllocator.init(app.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    var origin: ?[]const u8 = null;
    var host: ?[]const u8 = null;
    var it = request.iterateHeaders();
    while (it.next()) |h| {
        if (std.ascii.eqlIgnoreCase(h.name, "origin")) origin = h.value;
        if (std.ascii.eqlIgnoreCase(h.name, "host")) host = h.value;
    }
    if (!originAllowed(app.cfg.ws_origins, origin, host)) {
        try respond.jsonClose(request, arena, .forbidden, "origin_not_allowed");
        return;
    }

    var ws = try request.respondWebSocket(.{ .key = key });
    try ws.flush();
    clearReceiveTimeout(stream);

    var session = Session.init(&ws, stream, std.time.timestamp());
    crypto.randomBytes(&session.nonce);
    try app.hub.add(&session);
    defer {
        const was_authed = session.authed;
        var id_copy: [32]u8 = session.user_id;
        app.hub.remove(&session);
        if (was_authed and !app.hub.isOnline(&id_copy)) {
            app.db.setPresence(&id_copy, false, std.time.timestamp()) catch {};
            app.hub.notifyPresence(&id_copy, false);
        }
    }

    const nonce_b64 = try crypto.encodeBase64Alloc(arena, &session.nonce);
    const challenge = try std.fmt.allocPrint(arena, "{{\"type\":\"challenge\",\"nonce\":\"{s}\"}}", .{nonce_b64});
    if (!session.send(challenge)) return;

    while (true) {
        const msg = ws.readSmallMessage() catch |e| {
            if (e == error.ConnectionClose) _ = session.sendOp("", .connection_close);
            return;
        };
        session.touch();
        switch (msg.opcode) {
            .ping => {
                _ = session.sendOp(msg.data, .pong);
            },
            .text, .binary => {
                if (msg.data.len > max_frame_bytes) return;
                if (!handleFrame(app, &session, msg.data)) {
                    _ = session.sendOp("", .connection_close);
                    return;
                }
            },
            else => {},
        }
        if (session.dead.load(.acquire)) return;
    }
}
