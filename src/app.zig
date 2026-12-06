const std = @import("std");
const config = @import("config.zig");
const db_mod = @import("db.zig");
const hub_mod = @import("hub.zig");

pub const App = struct {
    allocator: std.mem.Allocator,
    db: *db_mod.Db,
    cfg: config.Config,
    hub: *hub_mod.Hub,
    started_at: i64,
    active_connections: std.atomic.Value(usize),
};
