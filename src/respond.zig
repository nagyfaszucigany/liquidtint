const std = @import("std");

const Request = std.http.Server.Request;
const Header = std.http.Header;

pub const csp = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' ws: wss:; media-src 'self' blob:; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

pub const permissions_policy = "display-capture=(), camera=(self), microphone=(self), geolocation=()";

pub const security_headers = [_]Header{
    .{ .name = "Content-Security-Policy", .value = csp },
    .{ .name = "Strict-Transport-Security", .value = "max-age=63072000; includeSubDomains; preload" },
    .{ .name = "Permissions-Policy", .value = permissions_policy },
    .{ .name = "X-Content-Type-Options", .value = "nosniff" },
    .{ .name = "X-Frame-Options", .value = "DENY" },
    .{ .name = "Referrer-Policy", .value = "no-referrer" },
    .{ .name = "Cross-Origin-Opener-Policy", .value = "same-origin" },
    .{ .name = "Cross-Origin-Resource-Policy", .value = "same-origin" },
};

pub fn send(
    request: *Request,
    arena: std.mem.Allocator,
    status: std.http.Status,
    content_type: []const u8,
    cache_control: []const u8,
    body: []const u8,
    keep_alive: bool,
    extra: []const Header,
) !void {
    const total = security_headers.len + extra.len + 2;
    const headers = try arena.alloc(Header, total);
    var n: usize = 0;
    for (security_headers) |h| {
        headers[n] = h;
        n += 1;
    }
    headers[n] = .{ .name = "Content-Type", .value = content_type };
    n += 1;
    headers[n] = .{ .name = "Cache-Control", .value = cache_control };
    n += 1;
    for (extra) |h| {
        headers[n] = h;
        n += 1;
    }
    try request.respond(body, .{
        .status = status,
        .keep_alive = keep_alive,
        .extra_headers = headers[0..n],
    });
}

pub fn json(request: *Request, arena: std.mem.Allocator, status: std.http.Status, value: anytype) !void {
    const body = try std.json.Stringify.valueAlloc(arena, value, .{});
    try send(request, arena, status, "application/json; charset=utf-8", "no-store", body, true, &.{});
}

pub fn jsonClose(request: *Request, arena: std.mem.Allocator, status: std.http.Status, code: []const u8) !void {
    const body = try std.json.Stringify.valueAlloc(arena, .{ .@"error" = code }, .{});
    try send(request, arena, status, "application/json; charset=utf-8", "no-store", body, false, &.{});
}

pub fn jsonError(request: *Request, arena: std.mem.Allocator, status: std.http.Status, code: []const u8) !void {
    const body = try std.json.Stringify.valueAlloc(arena, .{ .@"error" = code }, .{});
    try send(request, arena, status, "application/json; charset=utf-8", "no-store", body, true, &.{});
}
