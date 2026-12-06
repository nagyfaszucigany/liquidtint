const std = @import("std");
const build_options = @import("build_options");
const log = @import("log.zig");

pub const Config = struct {
    host: []const u8,
    port: u16,
    data_dir: []const u8,
    web_dir: []const u8,
    ws_origins: []const []const u8,
    tls_cert: ?[]const u8,
    tls_key: ?[]const u8,
    proxy_tls_ack: bool,
    max_connections: usize,
};

pub const ConfigError = error{
    InvalidPort,
    InvalidHost,
    InvalidDataDir,
    InvalidConnectionLimit,
    TlsTerminationUnsupported,
    TlsProxyAckRequired,
};

fn envOwned(allocator: std.mem.Allocator, name: []const u8) !?[]u8 {
    return std.process.getEnvVarOwned(allocator, name) catch |e| switch (e) {
        error.EnvironmentVariableNotFound => return null,
        else => return e,
    };
}

fn envOr(allocator: std.mem.Allocator, name: []const u8, default: []const u8) ![]const u8 {
    if (try envOwned(allocator, name)) |value| {
        if (value.len > 0) return value;
        allocator.free(value);
    }
    return allocator.dupe(u8, default);
}

fn envNonEmpty(allocator: std.mem.Allocator, name: []const u8) !?[]const u8 {
    if (try envOwned(allocator, name)) |value| {
        if (value.len > 0) return value;
        allocator.free(value);
    }
    return null;
}

pub fn parsePort(text: []const u8) ConfigError!u16 {
    const value = std.fmt.parseInt(u32, text, 10) catch return error.InvalidPort;
    if (value < 1 or value > 65535) return error.InvalidPort;
    return @intCast(value);
}

pub fn parseOrigins(allocator: std.mem.Allocator, text: []const u8) ![]const []const u8 {
    var list: std.ArrayList([]const u8) = .empty;
    errdefer list.deinit(allocator);
    var it = std.mem.splitScalar(u8, text, ',');
    while (it.next()) |raw| {
        const trimmed = std.mem.trim(u8, raw, " \t\r\n");
        if (trimmed.len == 0) continue;
        try list.append(allocator, try allocator.dupe(u8, trimmed));
    }
    return list.toOwnedSlice(allocator);
}

pub fn load(allocator: std.mem.Allocator) !Config {
    const host = try envOr(allocator, "VEIL_HTTP_HOST", "127.0.0.1");
    _ = std.net.Address.parseIp(host, 0) catch return error.InvalidHost;

    const port_text = try envOr(allocator, "VEIL_HTTP_PORT", "8090");
    const port = try parsePort(port_text);

    const data_dir = try envOr(allocator, "VEIL_DATA_DIR", build_options.default_data_dir);
    const web_dir = try envOr(allocator, "VEIL_WEB_DIR", "./web/dist");

    const origins_text = (try envNonEmpty(allocator, "VEIL_WS_ORIGINS")) orelse try allocator.dupe(u8, "");
    const ws_origins = try parseOrigins(allocator, origins_text);

    const tls_cert = try envNonEmpty(allocator, "VEIL_TLS_CERT");
    const tls_key = try envNonEmpty(allocator, "VEIL_TLS_KEY");

    const ack_text = try envOr(allocator, "VEIL_TRUSTED_PROXY_TLS", "0");
    const proxy_ack = std.mem.eql(u8, ack_text, "1");

    const limit_text = try envOr(allocator, "VEIL_MAX_CONNECTIONS", "1024");
    const max_connections = std.fmt.parseInt(usize, limit_text, 10) catch return error.InvalidConnectionLimit;
    if (max_connections == 0) return error.InvalidConnectionLimit;

    if (tls_cert != null or tls_key != null) {
        log.err("tls_unsupported", .{ .detail = "the Zig standard library ships a TLS client only; terminate TLS 1.3 at a reverse proxy and unset VEIL_TLS_CERT and VEIL_TLS_KEY" });
        return error.TlsTerminationUnsupported;
    }
    if (build_options.tls_required and !proxy_ack) {
        log.err("tls_proxy_ack_required", .{ .detail = "this binary was built with -Dtls; set VEIL_TRUSTED_PROXY_TLS=1 to confirm a TLS terminating reverse proxy is in front" });
        return error.TlsProxyAckRequired;
    }

    return .{
        .host = host,
        .port = port,
        .data_dir = data_dir,
        .web_dir = web_dir,
        .ws_origins = ws_origins,
        .tls_cert = tls_cert,
        .tls_key = tls_key,
        .proxy_tls_ack = proxy_ack,
        .max_connections = max_connections,
    };
}

pub fn ensureDataDir(path: []const u8) !void {
    if (path.len == 0) return error.InvalidDataDir;
    try std.fs.cwd().makePath(path);
    var dir = std.fs.cwd().openDir(path, .{}) catch return error.InvalidDataDir;
    dir.close();
    try std.posix.fchmodat(std.fs.cwd().fd, path, 0o700, 0);
}
