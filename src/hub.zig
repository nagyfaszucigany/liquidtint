const std = @import("std");
const log = @import("log.zig");

const Allocator = std.mem.Allocator;
const WebSocket = std.http.Server.WebSocket;

pub const max_sessions_per_user: usize = 100;
pub const max_watch_entries: usize = 200;
pub const auth_deadline_secs: i64 = 10;
pub const idle_limit_secs: i64 = 65;
pub const ping_interval_secs: i64 = 30;
pub const messages_per_second: f64 = 20.0;

pub const Session = struct {
    ws: *WebSocket,
    stream: std.net.Stream,
    write_mutex: std.Thread.Mutex = .{},
    user_id: [32]u8 = [_]u8{0} ** 32,
    authed: bool = false,
    connected_at: i64,
    last_activity: std.atomic.Value(i64),
    dead: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),
    watch: std.ArrayList([32]u8) = .empty,
    nonce: [32]u8 = [_]u8{0} ** 32,
    tokens: f64 = messages_per_second,
    last_refill_ms: i64,

    pub fn init(ws: *WebSocket, stream: std.net.Stream, now: i64) Session {
        return .{
            .ws = ws,
            .stream = stream,
            .connected_at = now,
            .last_activity = std.atomic.Value(i64).init(now),
            .last_refill_ms = std.time.milliTimestamp(),
        };
    }

    pub fn touch(self: *Session) void {
        self.last_activity.store(std.time.timestamp(), .monotonic);
    }

    pub fn kill(self: *Session) void {
        if (self.dead.swap(true, .acq_rel)) return;
        std.posix.shutdown(self.stream.handle, .both) catch return;
    }

    pub fn sendOp(self: *Session, data: []const u8, op: WebSocket.Opcode) bool {
        if (self.dead.load(.acquire)) return false;
        self.write_mutex.lock();
        defer self.write_mutex.unlock();
        self.ws.writeMessage(data, op) catch {
            self.kill();
            return false;
        };
        return true;
    }

    pub fn send(self: *Session, data: []const u8) bool {
        return self.sendOp(data, .text);
    }

    pub fn allow(self: *Session) bool {
        const now_ms = std.time.milliTimestamp();
        const elapsed: f64 = @as(f64, @floatFromInt(now_ms - self.last_refill_ms)) / 1000.0;
        self.last_refill_ms = now_ms;
        self.tokens = @min(messages_per_second, self.tokens + elapsed * messages_per_second);
        if (self.tokens < 1.0) return false;
        self.tokens -= 1.0;
        return true;
    }

    pub fn watches(self: *const Session, user_id: []const u8) bool {
        for (self.watch.items) |entry| {
            if (std.mem.eql(u8, &entry, user_id)) return true;
        }
        return false;
    }
};

pub const Hub = struct {
    allocator: Allocator,
    mutex: std.Thread.Mutex = .{},
    sessions: std.ArrayList(*Session) = .empty,
    stop: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),

    pub fn init(allocator: Allocator) Hub {
        return .{ .allocator = allocator };
    }

    pub fn deinit(self: *Hub) void {
        self.sessions.deinit(self.allocator);
    }

    pub fn add(self: *Hub, session: *Session) Allocator.Error!void {
        self.mutex.lock();
        defer self.mutex.unlock();
        try self.sessions.append(self.allocator, session);
    }

    pub fn remove(self: *Hub, session: *Session) void {
        self.mutex.lock();
        defer self.mutex.unlock();
        var i: usize = 0;
        while (i < self.sessions.items.len) {
            if (self.sessions.items[i] == session) {
                _ = self.sessions.swapRemove(i);
                continue;
            }
            i += 1;
        }
        session.watch.deinit(self.allocator);
        session.watch = .empty;
    }

    fn countLocked(self: *Hub, user_id: []const u8) usize {
        var n: usize = 0;
        for (self.sessions.items) |s| {
            if (s.authed and std.mem.eql(u8, &s.user_id, user_id)) n += 1;
        }
        return n;
    }

    pub fn bind(self: *Hub, session: *Session, user_id: []const u8) bool {
        self.mutex.lock();
        defer self.mutex.unlock();
        if (self.countLocked(user_id) >= max_sessions_per_user) return false;
        @memcpy(&session.user_id, user_id[0..32]);
        session.authed = true;
        return true;
    }

    pub fn sessionCount(self: *Hub, user_id: []const u8) usize {
        self.mutex.lock();
        defer self.mutex.unlock();
        return self.countLocked(user_id);
    }

    pub fn isOnline(self: *Hub, user_id: []const u8) bool {
        return self.sessionCount(user_id) > 0;
    }

    pub fn deliver(self: *Hub, user_id: []const u8, payload: []const u8) usize {
        self.mutex.lock();
        defer self.mutex.unlock();
        var delivered: usize = 0;
        for (self.sessions.items) |s| {
            if (!s.authed) continue;
            if (!std.mem.eql(u8, &s.user_id, user_id)) continue;
            if (s.send(payload)) delivered += 1;
        }
        return delivered;
    }

    pub fn setWatch(self: *Hub, session: *Session, ids: []const [32]u8) Allocator.Error!void {
        self.mutex.lock();
        defer self.mutex.unlock();
        session.watch.clearRetainingCapacity();
        try session.watch.appendSlice(self.allocator, ids);
    }

    pub fn notifyPresence(self: *Hub, user_id: []const u8, online: bool) void {
        var buf: [160]u8 = undefined;
        const frame = std.fmt.bufPrint(&buf, "{{\"type\":\"presence\",\"user_id\":\"{s}\",\"online\":{s}}}", .{ user_id, if (online) "true" else "false" }) catch return;
        self.mutex.lock();
        defer self.mutex.unlock();
        for (self.sessions.items) |s| {
            if (!s.authed) continue;
            if (s.watches(user_id)) _ = s.send(frame);
        }
    }

    pub fn sweep(self: *Hub, now: i64, send_ping: bool) void {
        self.mutex.lock();
        defer self.mutex.unlock();
        for (self.sessions.items) |s| {
            if (s.dead.load(.acquire)) continue;
            if (!s.authed and now - s.connected_at > auth_deadline_secs) {
                s.kill();
                continue;
            }
            if (now - s.last_activity.load(.monotonic) > idle_limit_secs) {
                s.kill();
                continue;
            }
            if (send_ping and s.authed) _ = s.send("{\"type\":\"ping\"}");
        }
    }

    pub fn heartbeat(self: *Hub) void {
        var ticks: u64 = 0;
        while (!self.stop.load(.acquire)) {
            std.Thread.sleep(5 * std.time.ns_per_s);
            ticks += 1;
            const ping_ticks: u64 = @intCast(@divFloor(ping_interval_secs, 5));
            self.sweep(std.time.timestamp(), ticks % ping_ticks == 0);
        }
        log.info("heartbeat_stopped", .{});
    }
};
