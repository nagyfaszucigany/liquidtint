const std = @import("std");

const Ed25519 = std.crypto.sign.Ed25519;
const Sha256 = std.crypto.hash.sha2.Sha256;

pub const b64 = std.base64.standard;

pub const CryptoError = error{
    InvalidBase64,
    InvalidLength,
    OutOfMemory,
};

pub fn sha256(data: []const u8) [32]u8 {
    var digest: [32]u8 = undefined;
    Sha256.hash(data, &digest, .{});
    return digest;
}

pub fn sha256Hex(data: []const u8) [64]u8 {
    return std.fmt.bytesToHex(sha256(data), .lower);
}

pub fn userIdFromKeys(pub_key: [32]u8, sig_pub_key: [32]u8) [32]u8 {
    var hasher = Sha256.init(.{});
    hasher.update(&pub_key);
    hasher.update(&sig_pub_key);
    var digest: [32]u8 = undefined;
    hasher.final(&digest);
    var first: [16]u8 = undefined;
    @memcpy(&first, digest[0..16]);
    return std.fmt.bytesToHex(first, .lower);
}

pub fn verify(pub_key: [32]u8, message: []const u8, signature: [64]u8) bool {
    const pk = Ed25519.PublicKey.fromBytes(pub_key) catch return false;
    const sig = Ed25519.Signature.fromBytes(signature);
    sig.verify(message, pk) catch return false;
    return true;
}

pub fn randomBytes(buffer: []u8) void {
    std.crypto.random.bytes(buffer);
}

pub fn timingSafeEql(a: []const u8, b: []const u8) bool {
    if (a.len != b.len) return false;
    var diff: u8 = 0;
    for (a, b) |x, y| diff |= x ^ y;
    return diff == 0;
}

pub fn encodeBase64Alloc(allocator: std.mem.Allocator, bytes: []const u8) std.mem.Allocator.Error![]u8 {
    const out = try allocator.alloc(u8, b64.Encoder.calcSize(bytes.len));
    _ = b64.Encoder.encode(out, bytes);
    return out;
}

pub fn decodeBase64Alloc(allocator: std.mem.Allocator, text: []const u8) CryptoError![]u8 {
    const size = b64.Decoder.calcSizeForSlice(text) catch return error.InvalidBase64;
    const out = try allocator.alloc(u8, size);
    errdefer allocator.free(out);
    b64.Decoder.decode(out, text) catch return error.InvalidBase64;
    return out;
}

pub fn decodeBase64Fixed(comptime n: usize, text: []const u8) CryptoError![n]u8 {
    const size = b64.Decoder.calcSizeForSlice(text) catch return error.InvalidBase64;
    if (size != n) return error.InvalidLength;
    var out: [n]u8 = undefined;
    b64.Decoder.decode(&out, text) catch return error.InvalidBase64;
    return out;
}

pub fn authMessage(
    allocator: std.mem.Allocator,
    method: []const u8,
    target: []const u8,
    timestamp: []const u8,
    body: []const u8,
    sender_id: []const u8,
) std.mem.Allocator.Error![]u8 {
    const digest = sha256Hex(body);
    return std.fmt.allocPrint(allocator, "{s}|{s}|{s}|{s}|{s}", .{ method, target, timestamp, digest[0..], sender_id });
}

pub fn wsAuthMessage(allocator: std.mem.Allocator, nonce_b64: []const u8, user_id: []const u8) std.mem.Allocator.Error![]u8 {
    return std.fmt.allocPrint(allocator, "VEIL-WS-AUTH|{s}|{s}", .{ nonce_b64, user_id });
}

pub fn envelopeSigningMessage(
    allocator: std.mem.Allocator,
    id: []const u8,
    sender_id: []const u8,
    recipient_id: []const u8,
    ciphertext_b64: []const u8,
    ephem_pub_b64: []const u8,
    burn_on_read: bool,
    ttl_secs: i64,
    created_at: i64,
) std.mem.Allocator.Error![]u8 {
    return std.fmt.allocPrint(allocator, "VEIL-ENV-1|{s}|{s}|{s}|{s}|{s}|{d}|{d}|{d}", .{
        id,
        sender_id,
        recipient_id,
        ciphertext_b64,
        ephem_pub_b64,
        @as(u8, if (burn_on_read) 1 else 0),
        ttl_secs,
        created_at,
    });
}

pub fn isHexId(text: []const u8) bool {
    if (text.len != 32) return false;
    for (text) |ch| {
        const ok = (ch >= '0' and ch <= '9') or (ch >= 'a' and ch <= 'f');
        if (!ok) return false;
    }
    return true;
}

pub fn isUuid(text: []const u8) bool {
    if (text.len != 36) return false;
    for (text, 0..) |ch, i| {
        if (i == 8 or i == 13 or i == 18 or i == 23) {
            if (ch != '-') return false;
        } else {
            const ok = (ch >= '0' and ch <= '9') or (ch >= 'a' and ch <= 'f') or (ch >= 'A' and ch <= 'F');
            if (!ok) return false;
        }
    }
    return true;
}
