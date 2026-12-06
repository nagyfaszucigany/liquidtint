const std = @import("std");
const App = @import("app.zig").App;
const db_mod = @import("db.zig");
const log = @import("log.zig");

pub const interval_secs: u64 = 60;
pub const max_age_secs: i64 = 7 * 86400;

pub fn runOnce(db: *db_mod.Db, now: i64) db_mod.DbError!db_mod.ReapCounts {
    return db.reap(now, max_age_secs);
}

pub fn run(app: *App) void {
    while (true) {
        std.Thread.sleep(interval_secs * std.time.ns_per_s);
        const counts = runOnce(app.db, std.time.timestamp()) catch |e| {
            log.err("reaper_failed", .{ .error_name = @errorName(e) });
            continue;
        };
        log.info("reaper", .{
            .envelopes = counts.envelopes,
            .prekeys = counts.prekeys,
            .presence = counts.presence,
            .acks = counts.acks,
        });
    }
}
