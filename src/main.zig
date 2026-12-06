const std = @import("std");
const veil = @import("veil");

const log = veil.log;

fn ignoreSigpipe() void {
    const act = std.posix.Sigaction{
        .handler = .{ .handler = std.posix.SIG.IGN },
        .mask = std.posix.sigemptyset(),
        .flags = 0,
    };
    std.posix.sigaction(std.posix.SIG.PIPE, &act, null);
}

fn onTerminate(sig: c_int) callconv(.c) void {
    _ = sig;
    std.posix.exit(0);
}

fn installTerminationHandlers() void {
    const act = std.posix.Sigaction{
        .handler = .{ .handler = onTerminate },
        .mask = std.posix.sigemptyset(),
        .flags = 0,
    };
    std.posix.sigaction(std.posix.SIG.INT, &act, null);
    std.posix.sigaction(std.posix.SIG.TERM, &act, null);
}

pub fn main() !void {
    const allocator = std.heap.c_allocator;

    const cfg = veil.config.load(allocator) catch |e| {
        log.err("config_invalid", .{ .error_name = @errorName(e) });
        std.process.exit(2);
    };
    veil.config.ensureDataDir(cfg.data_dir) catch |e| {
        log.err("data_dir_unusable", .{ .error_name = @errorName(e) });
        std.process.exit(2);
    };

    const db_path = try std.fmt.allocPrintSentinel(allocator, "{s}/veil.db", .{cfg.data_dir}, 0);
    const database = veil.db.Db.open(db_path) catch |e| {
        log.err("db_open_failed", .{ .error_name = @errorName(e) });
        std.process.exit(2);
    };
    database.migrate() catch |e| {
        log.err("db_migrate_failed", .{ .error_name = @errorName(e) });
        std.process.exit(2);
    };
    database.resetPresence() catch |e| {
        log.err("presence_reset_failed", .{ .error_name = @errorName(e) });
    };

    var hub = veil.hub.Hub.init(allocator);
    var app = veil.app.App{
        .allocator = allocator,
        .db = database,
        .cfg = cfg,
        .hub = &hub,
        .started_at = std.time.timestamp(),
        .active_connections = std.atomic.Value(usize).init(0),
    };

    ignoreSigpipe();
    installTerminationHandlers();

    const reaper_thread = try std.Thread.spawn(.{}, veil.reaper.run, .{&app});
    reaper_thread.detach();
    const heartbeat_thread = try std.Thread.spawn(.{}, veil.hub.Hub.heartbeat, .{&hub});
    heartbeat_thread.detach();

    const address = try std.net.Address.parseIp(cfg.host, cfg.port);
    var server = try address.listen(.{ .reuse_address = true });
    defer server.deinit();

    log.info("listening", .{ .host = cfg.host, .port = cfg.port, .version = veil.api.version });

    while (true) {
        const connection = server.accept() catch |e| {
            log.warn("accept_failed", .{ .error_name = @errorName(e) });
            std.Thread.sleep(50 * std.time.ns_per_ms);
            continue;
        };
        const current = app.active_connections.fetchAdd(1, .acq_rel);
        if (current >= cfg.max_connections) {
            _ = app.active_connections.fetchSub(1, .acq_rel);
            connection.stream.close();
            continue;
        }
        const thread = std.Thread.spawn(.{}, veil.http.serveConnection, .{ &app, connection }) catch |e| {
            log.err("thread_spawn_failed", .{ .error_name = @errorName(e) });
            _ = app.active_connections.fetchSub(1, .acq_rel);
            connection.stream.close();
            continue;
        };
        thread.detach();
    }
}
