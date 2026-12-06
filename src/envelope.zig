const std = @import("std");
const App = @import("app.zig").App;
const crypto = @import("crypto.zig");
const db_mod = @import("db.zig");

const Allocator = std.mem.Allocator;

pub const max_ciphertext_bytes: usize = 5 * 1024 * 1024;
pub const min_ciphertext_bytes: usize = 28;
pub const unopened_ttl_secs: i64 = 3600;
pub const min_ttl_secs: i64 = 30;
pub const max_ttl_secs: i64 = 7 * 86400;
pub const max_created_skew_secs: i64 = 120;

pub const Incoming = struct {
    id: []const u8,
    sender_id: []const u8,
    recipient_id: []const u8,
    ciphertext: []const u8,
    ephem_pub: []const u8,
    signature: []const u8,
    burn_on_read: bool = true,
    ttl_secs: ?i64 = null,
    created_at: i64,
    opk_id: ?i64 = null,
};

pub const EnvelopeError = error{
    InvalidEnvelope,
    SenderMismatch,
    UnknownSender,
    UnknownRecipient,
    BadSignature,
    Duplicate,
    TooLarge,
    Internal,
    OutOfMemory,
};

pub const Accepted = struct {
    delivered_live: bool,
    expires_at: i64,
};

fn checkCanonicalFixed(comptime n: usize, text: []const u8) EnvelopeError![n]u8 {
    const decoded = crypto.decodeBase64Fixed(n, text) catch return error.InvalidEnvelope;
    var again: [crypto.b64.Encoder.calcSize(n)]u8 = undefined;
    _ = crypto.b64.Encoder.encode(&again, &decoded);
    if (!std.mem.eql(u8, &again, text)) return error.InvalidEnvelope;
    return decoded;
}

pub fn accept(app: *App, arena: Allocator, env: Incoming, authed_sender: []const u8, now: i64) EnvelopeError!Accepted {
    if (!crypto.isUuid(env.id)) return error.InvalidEnvelope;
    if (!crypto.isHexId(env.sender_id) or !crypto.isHexId(env.recipient_id)) return error.InvalidEnvelope;
    if (!std.mem.eql(u8, env.sender_id, authed_sender)) return error.SenderMismatch;
    if (env.ciphertext.len > crypto.b64.Encoder.calcSize(max_ciphertext_bytes)) return error.TooLarge;
    const skew = if (now > env.created_at) now - env.created_at else env.created_at - now;
    if (skew > max_created_skew_secs) return error.InvalidEnvelope;

    var ttl_secs: i64 = 0;
    if (env.ttl_secs) |t| {
        if (t < min_ttl_secs or t > max_ttl_secs) return error.InvalidEnvelope;
        ttl_secs = t;
    } else if (!env.burn_on_read) {
        return error.InvalidEnvelope;
    }
    const expires_at = now + (if (ttl_secs > 0) ttl_secs else unopened_ttl_secs);

    const ephem = try checkCanonicalFixed(32, env.ephem_pub);
    const signature = try checkCanonicalFixed(64, env.signature);

    const ciphertext = crypto.decodeBase64Alloc(arena, env.ciphertext) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        else => return error.InvalidEnvelope,
    };
    if (ciphertext.len < min_ciphertext_bytes or ciphertext.len > max_ciphertext_bytes) return error.InvalidEnvelope;

    const sender = (app.db.getUserById(arena, env.sender_id) catch return error.Internal) orelse return error.UnknownSender;
    const recipient = (app.db.getUserById(arena, env.recipient_id) catch return error.Internal) orelse return error.UnknownRecipient;
    _ = recipient;

    const message = try crypto.envelopeSigningMessage(
        arena,
        env.id,
        env.sender_id,
        env.recipient_id,
        env.ciphertext,
        env.ephem_pub,
        env.burn_on_read,
        ttl_secs,
        env.created_at,
    );
    if (!crypto.verify(sender.sig_pub_key, message, signature)) return error.BadSignature;

    const inserted = app.db.insertEnvelope(.{
        .id = env.id,
        .sender_id = env.sender_id,
        .recipient_id = env.recipient_id,
        .ciphertext = ciphertext,
        .ephem_pub = &ephem,
        .signature = &signature,
        .burn_on_read = env.burn_on_read,
        .ttl_secs = ttl_secs,
        .ttl_expires_at = expires_at,
        .created_at = env.created_at,
        .opk_id = env.opk_id,
    }) catch return error.Internal;
    if (!inserted) return error.Duplicate;

    var live = false;
    if (app.hub.isOnline(env.recipient_id)) {
        const payload = try std.json.Stringify.valueAlloc(arena, .{ .@"type" = "msg", .envelope = env }, .{});
        live = app.hub.deliver(env.recipient_id, payload) > 0;
    }
    return .{ .delivered_live = live, .expires_at = expires_at };
}

pub fn toWire(arena: Allocator, stored: db_mod.StoredEnvelope) EnvelopeError!Incoming {
    return .{
        .id = stored.id,
        .sender_id = stored.sender_id,
        .recipient_id = stored.recipient_id,
        .ciphertext = try crypto.encodeBase64Alloc(arena, stored.ciphertext),
        .ephem_pub = try crypto.encodeBase64Alloc(arena, stored.ephem_pub),
        .signature = try crypto.encodeBase64Alloc(arena, stored.signature),
        .burn_on_read = stored.burn_on_read,
        .ttl_secs = if (stored.ttl_secs > 0) stored.ttl_secs else null,
        .created_at = stored.created_at,
        .opk_id = stored.opk_id,
    };
}

pub fn acknowledge(app: *App, arena: Allocator, id: []const u8, recipient_id: []const u8, now: i64) EnvelopeError!bool {
    if (!crypto.isUuid(id)) return error.InvalidEnvelope;
    const result = (app.db.acknowledge(arena, id, recipient_id, now) catch return error.Internal) orelse return false;
    const frame = try std.fmt.allocPrint(arena, "{{\"type\":\"burnt\",\"id\":\"{s}\"}}", .{id});
    _ = app.hub.deliver(result.sender_id, frame);
    return true;
}

pub fn retract(app: *App, arena: Allocator, id: []const u8, sender_id: []const u8) EnvelopeError!bool {
    if (!crypto.isUuid(id)) return error.InvalidEnvelope;
    const recipient = (app.db.purgeBySender(arena, id, sender_id) catch return error.Internal) orelse return false;
    const frame = try std.fmt.allocPrint(arena, "{{\"type\":\"burnt\",\"id\":\"{s}\"}}", .{id});
    _ = app.hub.deliver(recipient, frame);
    return true;
}
