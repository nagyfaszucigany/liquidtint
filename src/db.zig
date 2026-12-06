const std = @import("std");
const log = @import("log.zig");

const c = @cImport({
    @cInclude("sqlite3.h");
});

const Allocator = std.mem.Allocator;

const transient: c.sqlite3_destructor_type = @ptrFromInt(std.math.maxInt(usize));

pub const DbError = error{
    OpenFailed,
    SqlError,
    Busy,
    Constraint,
    OutOfMemory,
};

pub const Prekey = struct {
    id: i64,
    key: [32]u8,
};

pub const User = struct {
    id: []const u8,
    pub_key: [32]u8,
    sig_pub_key: [32]u8,
    handle: []const u8,
};

pub const NewEnvelope = struct {
    id: []const u8,
    sender_id: []const u8,
    recipient_id: []const u8,
    ciphertext: []const u8,
    ephem_pub: []const u8,
    signature: []const u8,
    burn_on_read: bool,
    ttl_secs: i64,
    ttl_expires_at: i64,
    created_at: i64,
    opk_id: ?i64,
};

pub const StoredEnvelope = struct {
    rowid: i64,
    id: []const u8,
    sender_id: []const u8,
    recipient_id: []const u8,
    ciphertext: []const u8,
    ephem_pub: []const u8,
    signature: []const u8,
    burn_on_read: bool,
    ttl_secs: i64,
    ttl_expires_at: i64,
    created_at: i64,
    opk_id: ?i64,
};

pub const InsertUserResult = enum { created, handle_taken, id_taken };

pub const AckResult = struct {
    sender_id: []const u8,
};

pub const ReapCounts = struct {
    envelopes: i64 = 0,
    prekeys: i64 = 0,
    presence: i64 = 0,
    acks: i64 = 0,
};

const schema_sql =
    \\CREATE TABLE IF NOT EXISTS users(
    \\  id TEXT PRIMARY KEY,
    \\  pub_key BLOB NOT NULL,
    \\  sig_pub_key BLOB NOT NULL,
    \\  handle TEXT UNIQUE,
    \\  created_at INTEGER
    \\);
    \\CREATE TABLE IF NOT EXISTS prekeys(
    \\  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    \\  opk_id INTEGER NOT NULL,
    \\  opk BLOB NOT NULL,
    \\  used INTEGER NOT NULL DEFAULT 0,
    \\  PRIMARY KEY(user_id, opk_id)
    \\);
    \\CREATE TABLE IF NOT EXISTS envelopes(
    \\  id TEXT PRIMARY KEY,
    \\  sender_id TEXT NOT NULL,
    \\  recipient_id TEXT NOT NULL,
    \\  ciphertext BLOB NOT NULL,
    \\  per_msg_ephem_pub BLOB NOT NULL,
    \\  signature BLOB NOT NULL,
    \\  burn_on_read INTEGER NOT NULL DEFAULT 1,
    \\  ttl_secs INTEGER NOT NULL DEFAULT 0,
    \\  ttl_expires_at INTEGER NOT NULL,
    \\  delivered INTEGER NOT NULL DEFAULT 0,
    \\  opk_id INTEGER,
    \\  created_at INTEGER NOT NULL
    \\);
    \\CREATE INDEX IF NOT EXISTS envelopes_recipient ON envelopes(recipient_id);
    \\CREATE INDEX IF NOT EXISTS envelopes_sender ON envelopes(sender_id);
    \\CREATE INDEX IF NOT EXISTS envelopes_expiry ON envelopes(ttl_expires_at);
    \\CREATE TABLE IF NOT EXISTS acks(
    \\  envelope_id TEXT PRIMARY KEY,
    \\  sender_id TEXT NOT NULL,
    \\  acked_at INTEGER
    \\);
    \\CREATE INDEX IF NOT EXISTS acks_sender ON acks(sender_id);
    \\CREATE TABLE IF NOT EXISTS presence(
    \\  user_id TEXT PRIMARY KEY,
    \\  last_seen INTEGER,
    \\  online INTEGER
    \\);
;

const Stmt = struct {
    stmt: *c.sqlite3_stmt,
    db: *Db,

    fn init(db: *Db, sql: [:0]const u8) DbError!Stmt {
        var out: ?*c.sqlite3_stmt = null;
        const rc = c.sqlite3_prepare_v2(db.handle, sql.ptr, @intCast(sql.len), &out, null);
        if (rc != c.SQLITE_OK) {
            log.err("sql_prepare_failed", .{ .code = rc });
            return error.SqlError;
        }
        return .{ .stmt = out.?, .db = db };
    }

    fn deinit(self: *Stmt) void {
        _ = c.sqlite3_finalize(self.stmt);
    }

    fn check(rc: c_int) DbError!void {
        if (rc == c.SQLITE_OK) return;
        if (rc == c.SQLITE_NOMEM) return error.OutOfMemory;
        return error.SqlError;
    }

    fn bindText(self: *Stmt, index: c_int, value: []const u8) DbError!void {
        try check(c.sqlite3_bind_text(self.stmt, index, value.ptr, @intCast(value.len), transient));
    }

    fn bindBlob(self: *Stmt, index: c_int, value: []const u8) DbError!void {
        try check(c.sqlite3_bind_blob(self.stmt, index, value.ptr, @intCast(value.len), transient));
    }

    fn bindInt(self: *Stmt, index: c_int, value: i64) DbError!void {
        try check(c.sqlite3_bind_int64(self.stmt, index, value));
    }

    fn bindNull(self: *Stmt, index: c_int) DbError!void {
        try check(c.sqlite3_bind_null(self.stmt, index));
    }

    fn bindOptInt(self: *Stmt, index: c_int, value: ?i64) DbError!void {
        if (value) |v| return self.bindInt(index, v);
        return self.bindNull(index);
    }

    fn step(self: *Stmt) DbError!bool {
        const rc = c.sqlite3_step(self.stmt);
        switch (rc) {
            c.SQLITE_ROW => return true,
            c.SQLITE_DONE => return false,
            c.SQLITE_BUSY, c.SQLITE_LOCKED => return error.Busy,
            c.SQLITE_CONSTRAINT => return error.Constraint,
            c.SQLITE_NOMEM => return error.OutOfMemory,
            else => {
                log.err("sql_step_failed", .{ .code = rc });
                return error.SqlError;
            },
        }
    }

    fn run(self: *Stmt) DbError!void {
        _ = try self.step();
    }

    fn colText(self: *Stmt, index: c_int) []const u8 {
        const ptr = c.sqlite3_column_text(self.stmt, index);
        const len: usize = @intCast(c.sqlite3_column_bytes(self.stmt, index));
        if (ptr == null) return "";
        return ptr[0..len];
    }

    fn colBlob(self: *Stmt, index: c_int) []const u8 {
        const ptr = c.sqlite3_column_blob(self.stmt, index);
        const len: usize = @intCast(c.sqlite3_column_bytes(self.stmt, index));
        if (ptr == null) return "";
        const bytes: [*]const u8 = @ptrCast(ptr);
        return bytes[0..len];
    }

    fn colInt(self: *Stmt, index: c_int) i64 {
        return c.sqlite3_column_int64(self.stmt, index);
    }

    fn colIsNull(self: *Stmt, index: c_int) bool {
        return c.sqlite3_column_type(self.stmt, index) == c.SQLITE_NULL;
    }
};

pub const Db = struct {
    handle: *c.sqlite3,
    mutex: std.Thread.Mutex = .{},

    pub fn open(path: [:0]const u8) DbError!*Db {
        var raw: ?*c.sqlite3 = null;
        const flags = c.SQLITE_OPEN_READWRITE | c.SQLITE_OPEN_CREATE | c.SQLITE_OPEN_FULLMUTEX;
        const rc = c.sqlite3_open_v2(path.ptr, &raw, flags, null);
        if (rc != c.SQLITE_OK) {
            if (raw) |h| _ = c.sqlite3_close(h);
            log.err("sqlite_open_failed", .{ .code = rc });
            return error.OpenFailed;
        }
        const self = std.heap.c_allocator.create(Db) catch {
            _ = c.sqlite3_close(raw.?);
            return error.OutOfMemory;
        };
        self.* = .{ .handle = raw.? };
        _ = c.sqlite3_busy_timeout(self.handle, 5000);
        try self.exec("PRAGMA foreign_keys=ON;");
        try self.exec("PRAGMA secure_delete=ON;");
        try self.exec("PRAGMA journal_mode=TRUNCATE;");
        try self.exec("PRAGMA synchronous=FULL;");
        return self;
    }

    pub fn close(self: *Db) void {
        _ = c.sqlite3_close(self.handle);
        std.heap.c_allocator.destroy(self);
    }

    fn exec(self: *Db, sql: [:0]const u8) DbError!void {
        var errmsg: [*c]u8 = null;
        const rc = c.sqlite3_exec(self.handle, sql.ptr, null, null, &errmsg);
        if (rc != c.SQLITE_OK) {
            if (errmsg != null) {
                log.err("sql_exec_failed", .{ .code = rc, .message = std.mem.span(errmsg) });
                c.sqlite3_free(errmsg);
            }
            return error.SqlError;
        }
    }

    pub fn migrate(self: *Db) DbError!void {
        self.mutex.lock();
        defer self.mutex.unlock();
        try self.exec(schema_sql);
        try self.exec("PRAGMA user_version=1;");
    }

    fn begin(self: *Db) DbError!void {
        try self.exec("BEGIN IMMEDIATE;");
    }

    fn commit(self: *Db) DbError!void {
        try self.exec("COMMIT;");
    }

    fn rollback(self: *Db) void {
        self.exec("ROLLBACK;") catch return;
    }

    fn changes(self: *Db) i64 {
        return c.sqlite3_changes(self.handle);
    }

    pub fn insertUser(
        self: *Db,
        id: []const u8,
        pub_key: [32]u8,
        sig_pub_key: [32]u8,
        handle: []const u8,
        now: i64,
    ) DbError!InsertUserResult {
        self.mutex.lock();
        defer self.mutex.unlock();
        try self.begin();
        errdefer self.rollback();
        {
            var q = try Stmt.init(self, "SELECT 1 FROM users WHERE handle=?1");
            defer q.deinit();
            try q.bindText(1, handle);
            if (try q.step()) {
                self.rollback();
                return .handle_taken;
            }
        }
        {
            var q = try Stmt.init(self, "SELECT 1 FROM users WHERE id=?1");
            defer q.deinit();
            try q.bindText(1, id);
            if (try q.step()) {
                self.rollback();
                return .id_taken;
            }
        }
        {
            var q = try Stmt.init(self, "INSERT INTO users(id,pub_key,sig_pub_key,handle,created_at) VALUES(?1,?2,?3,?4,?5)");
            defer q.deinit();
            try q.bindText(1, id);
            try q.bindBlob(2, &pub_key);
            try q.bindBlob(3, &sig_pub_key);
            try q.bindText(4, handle);
            try q.bindInt(5, now);
            try q.run();
        }
        try self.commit();
        return .created;
    }

    fn readUser(arena: Allocator, q: *Stmt) DbError!?User {
        if (!try q.step()) return null;
        const pk = q.colBlob(2);
        const spk = q.colBlob(3);
        if (pk.len != 32 or spk.len != 32) return error.SqlError;
        var user: User = .{
            .id = try arena.dupe(u8, q.colText(0)),
            .pub_key = undefined,
            .sig_pub_key = undefined,
            .handle = try arena.dupe(u8, q.colText(1)),
        };
        @memcpy(&user.pub_key, pk);
        @memcpy(&user.sig_pub_key, spk);
        return user;
    }

    pub fn getUserById(self: *Db, arena: Allocator, id: []const u8) DbError!?User {
        self.mutex.lock();
        defer self.mutex.unlock();
        var q = try Stmt.init(self, "SELECT id,handle,pub_key,sig_pub_key FROM users WHERE id=?1");
        defer q.deinit();
        try q.bindText(1, id);
        return readUser(arena, &q);
    }

    pub fn getUserByHandle(self: *Db, arena: Allocator, handle: []const u8) DbError!?User {
        self.mutex.lock();
        defer self.mutex.unlock();
        var q = try Stmt.init(self, "SELECT id,handle,pub_key,sig_pub_key FROM users WHERE handle=?1");
        defer q.deinit();
        try q.bindText(1, handle);
        return readUser(arena, &q);
    }

    pub fn countUnusedPrekeys(self: *Db, user_id: []const u8) DbError!i64 {
        self.mutex.lock();
        defer self.mutex.unlock();
        return self.countUnusedLocked(user_id);
    }

    fn countUnusedLocked(self: *Db, user_id: []const u8) DbError!i64 {
        var q = try Stmt.init(self, "SELECT COUNT(*) FROM prekeys WHERE user_id=?1 AND used=0");
        defer q.deinit();
        try q.bindText(1, user_id);
        if (!try q.step()) return 0;
        return q.colInt(0);
    }

    pub fn insertPrekeys(self: *Db, user_id: []const u8, keys: []const Prekey, max_unused: i64) DbError!i64 {
        self.mutex.lock();
        defer self.mutex.unlock();
        try self.begin();
        errdefer self.rollback();
        var inserted: i64 = 0;
        var unused = try self.countUnusedLocked(user_id);
        for (keys) |key| {
            if (unused >= max_unused) break;
            var q = try Stmt.init(self, "INSERT OR IGNORE INTO prekeys(user_id,opk_id,opk,used) VALUES(?1,?2,?3,0)");
            defer q.deinit();
            try q.bindText(1, user_id);
            try q.bindInt(2, key.id);
            try q.bindBlob(3, &key.key);
            try q.run();
            const n = self.changes();
            inserted += n;
            unused += n;
        }
        try self.commit();
        return inserted;
    }

    pub fn takePrekey(self: *Db, user_id: []const u8) DbError!?Prekey {
        self.mutex.lock();
        defer self.mutex.unlock();
        var q = try Stmt.init(
            self,
            "UPDATE prekeys SET used=1 WHERE rowid=(SELECT rowid FROM prekeys WHERE user_id=?1 AND used=0 ORDER BY opk_id LIMIT 1) RETURNING opk_id,opk",
        );
        defer q.deinit();
        try q.bindText(1, user_id);
        if (!try q.step()) return null;
        const blob = q.colBlob(1);
        if (blob.len != 32) return error.SqlError;
        var out: Prekey = .{ .id = q.colInt(0), .key = undefined };
        @memcpy(&out.key, blob);
        return out;
    }

    pub fn insertEnvelope(self: *Db, env: NewEnvelope) DbError!bool {
        self.mutex.lock();
        defer self.mutex.unlock();
        var q = try Stmt.init(
            self,
            "INSERT INTO envelopes(id,sender_id,recipient_id,ciphertext,per_msg_ephem_pub,signature,burn_on_read,ttl_secs,ttl_expires_at,delivered,opk_id,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,0,?10,?11)",
        );
        defer q.deinit();
        try q.bindText(1, env.id);
        try q.bindText(2, env.sender_id);
        try q.bindText(3, env.recipient_id);
        try q.bindBlob(4, env.ciphertext);
        try q.bindBlob(5, env.ephem_pub);
        try q.bindBlob(6, env.signature);
        try q.bindInt(7, if (env.burn_on_read) 1 else 0);
        try q.bindInt(8, env.ttl_secs);
        try q.bindInt(9, env.ttl_expires_at);
        try q.bindOptInt(10, env.opk_id);
        try q.bindInt(11, env.created_at);
        _ = q.step() catch |e| switch (e) {
            error.Constraint => return false,
            else => return e,
        };
        return true;
    }

    pub fn pullEnvelopes(
        self: *Db,
        arena: Allocator,
        recipient_id: []const u8,
        since: i64,
        limit: i64,
        now: i64,
    ) DbError![]StoredEnvelope {
        self.mutex.lock();
        defer self.mutex.unlock();
        var list: std.ArrayList(StoredEnvelope) = .empty;
        var last_rowid: i64 = since;
        {
            var q = try Stmt.init(
                self,
                "SELECT rowid,id,sender_id,recipient_id,ciphertext,per_msg_ephem_pub,signature,burn_on_read,ttl_secs,ttl_expires_at,created_at,opk_id FROM envelopes WHERE recipient_id=?1 AND rowid>?2 AND ttl_expires_at>?3 ORDER BY rowid LIMIT ?4",
            );
            defer q.deinit();
            try q.bindText(1, recipient_id);
            try q.bindInt(2, since);
            try q.bindInt(3, now);
            try q.bindInt(4, limit);
            while (try q.step()) {
                const rowid = q.colInt(0);
                last_rowid = rowid;
                try list.append(arena, .{
                    .rowid = rowid,
                    .id = try arena.dupe(u8, q.colText(1)),
                    .sender_id = try arena.dupe(u8, q.colText(2)),
                    .recipient_id = try arena.dupe(u8, q.colText(3)),
                    .ciphertext = try arena.dupe(u8, q.colBlob(4)),
                    .ephem_pub = try arena.dupe(u8, q.colBlob(5)),
                    .signature = try arena.dupe(u8, q.colBlob(6)),
                    .burn_on_read = q.colInt(7) != 0,
                    .ttl_secs = q.colInt(8),
                    .ttl_expires_at = q.colInt(9),
                    .created_at = q.colInt(10),
                    .opk_id = if (q.colIsNull(11)) null else q.colInt(11),
                });
            }
        }
        if (list.items.len > 0) {
            var q = try Stmt.init(self, "UPDATE envelopes SET delivered=1 WHERE recipient_id=?1 AND rowid>?2 AND rowid<=?3");
            defer q.deinit();
            try q.bindText(1, recipient_id);
            try q.bindInt(2, since);
            try q.bindInt(3, last_rowid);
            try q.run();
        }
        return list.items;
    }

    fn shredLocked(self: *Db, id: []const u8) DbError!bool {
        {
            var q = try Stmt.init(
                self,
                "UPDATE envelopes SET ciphertext=zeroblob(length(ciphertext)),per_msg_ephem_pub=zeroblob(length(per_msg_ephem_pub)),signature=zeroblob(length(signature)),opk_id=NULL WHERE id=?1",
            );
            defer q.deinit();
            try q.bindText(1, id);
            try q.run();
        }
        var q = try Stmt.init(self, "DELETE FROM envelopes WHERE id=?1");
        defer q.deinit();
        try q.bindText(1, id);
        try q.run();
        return self.changes() > 0;
    }

    pub fn envelopeExists(self: *Db, id: []const u8) DbError!bool {
        self.mutex.lock();
        defer self.mutex.unlock();
        var q = try Stmt.init(self, "SELECT 1 FROM envelopes WHERE id=?1");
        defer q.deinit();
        try q.bindText(1, id);
        return q.step();
    }

    pub fn countEnvelopesFor(self: *Db, recipient_id: []const u8) DbError!i64 {
        self.mutex.lock();
        defer self.mutex.unlock();
        var q = try Stmt.init(self, "SELECT COUNT(*) FROM envelopes WHERE recipient_id=?1");
        defer q.deinit();
        try q.bindText(1, recipient_id);
        if (!try q.step()) return 0;
        return q.colInt(0);
    }

    pub fn purgeBySender(self: *Db, arena: Allocator, id: []const u8, sender_id: []const u8) DbError!?[]const u8 {
        self.mutex.lock();
        defer self.mutex.unlock();
        try self.begin();
        errdefer self.rollback();
        var recipient: ?[]const u8 = null;
        {
            var q = try Stmt.init(self, "SELECT recipient_id FROM envelopes WHERE id=?1 AND sender_id=?2");
            defer q.deinit();
            try q.bindText(1, id);
            try q.bindText(2, sender_id);
            if (try q.step()) recipient = try arena.dupe(u8, q.colText(0));
        }
        if (recipient == null) {
            self.rollback();
            return null;
        }
        _ = try self.shredLocked(id);
        try self.commit();
        return recipient;
    }

    pub fn acknowledge(self: *Db, arena: Allocator, id: []const u8, recipient_id: []const u8, now: i64) DbError!?AckResult {
        self.mutex.lock();
        defer self.mutex.unlock();
        try self.begin();
        errdefer self.rollback();
        var sender: ?[]const u8 = null;
        var opk_id: ?i64 = null;
        {
            var q = try Stmt.init(self, "SELECT sender_id,opk_id FROM envelopes WHERE id=?1 AND recipient_id=?2");
            defer q.deinit();
            try q.bindText(1, id);
            try q.bindText(2, recipient_id);
            if (try q.step()) {
                sender = try arena.dupe(u8, q.colText(0));
                opk_id = if (q.colIsNull(1)) null else q.colInt(1);
            }
        }
        const sender_id = sender orelse {
            self.rollback();
            return null;
        };
        _ = try self.shredLocked(id);
        if (opk_id) |opk| {
            var q = try Stmt.init(self, "DELETE FROM prekeys WHERE user_id=?1 AND opk_id=?2");
            defer q.deinit();
            try q.bindText(1, recipient_id);
            try q.bindInt(2, opk);
            try q.run();
        }
        {
            var q = try Stmt.init(self, "INSERT OR REPLACE INTO acks(envelope_id,sender_id,acked_at) VALUES(?1,?2,?3)");
            defer q.deinit();
            try q.bindText(1, id);
            try q.bindText(2, sender_id);
            try q.bindInt(3, now);
            try q.run();
        }
        try self.commit();
        return .{ .sender_id = sender_id };
    }

    pub fn pendingBurnt(self: *Db, arena: Allocator, sender_id: []const u8, limit: i64) DbError![][]const u8 {
        self.mutex.lock();
        defer self.mutex.unlock();
        var list: std.ArrayList([]const u8) = .empty;
        var q = try Stmt.init(self, "SELECT envelope_id FROM acks WHERE sender_id=?1 ORDER BY acked_at LIMIT ?2");
        defer q.deinit();
        try q.bindText(1, sender_id);
        try q.bindInt(2, limit);
        while (try q.step()) {
            try list.append(arena, try arena.dupe(u8, q.colText(0)));
        }
        return list.items;
    }

    pub fn deleteAck(self: *Db, id: []const u8, sender_id: []const u8) DbError!void {
        self.mutex.lock();
        defer self.mutex.unlock();
        var q = try Stmt.init(self, "DELETE FROM acks WHERE envelope_id=?1 AND sender_id=?2");
        defer q.deinit();
        try q.bindText(1, id);
        try q.bindText(2, sender_id);
        try q.run();
    }

    pub fn countAcks(self: *Db) DbError!i64 {
        self.mutex.lock();
        defer self.mutex.unlock();
        var q = try Stmt.init(self, "SELECT COUNT(*) FROM acks");
        defer q.deinit();
        if (!try q.step()) return 0;
        return q.colInt(0);
    }

    pub fn setPresence(self: *Db, user_id: []const u8, online: bool, now: i64) DbError!void {
        self.mutex.lock();
        defer self.mutex.unlock();
        var q = try Stmt.init(
            self,
            "INSERT INTO presence(user_id,last_seen,online) VALUES(?1,?2,?3) ON CONFLICT(user_id) DO UPDATE SET last_seen=excluded.last_seen,online=excluded.online",
        );
        defer q.deinit();
        try q.bindText(1, user_id);
        try q.bindInt(2, now);
        try q.bindInt(3, if (online) 1 else 0);
        try q.run();
    }

    pub fn resetPresence(self: *Db) DbError!void {
        self.mutex.lock();
        defer self.mutex.unlock();
        try self.exec("UPDATE presence SET online=0;");
    }

    pub fn reap(self: *Db, now: i64, max_age_secs: i64) DbError!ReapCounts {
        self.mutex.lock();
        defer self.mutex.unlock();
        var counts: ReapCounts = .{};
        try self.begin();
        errdefer self.rollback();
        {
            var q = try Stmt.init(
                self,
                "UPDATE envelopes SET ciphertext=zeroblob(length(ciphertext)),per_msg_ephem_pub=zeroblob(length(per_msg_ephem_pub)),signature=zeroblob(length(signature)),opk_id=NULL WHERE ttl_expires_at<=?1 OR created_at<=?2",
            );
            defer q.deinit();
            try q.bindInt(1, now);
            try q.bindInt(2, now - max_age_secs);
            try q.run();
        }
        {
            var q = try Stmt.init(self, "DELETE FROM envelopes WHERE ttl_expires_at<=?1 OR created_at<=?2");
            defer q.deinit();
            try q.bindInt(1, now);
            try q.bindInt(2, now - max_age_secs);
            try q.run();
            counts.envelopes = self.changes();
        }
        {
            var q = try Stmt.init(
                self,
                "DELETE FROM prekeys WHERE used=1 AND NOT EXISTS (SELECT 1 FROM envelopes e WHERE e.recipient_id=prekeys.user_id AND e.opk_id=prekeys.opk_id)",
            );
            defer q.deinit();
            try q.run();
            counts.prekeys = self.changes();
        }
        {
            var q = try Stmt.init(self, "DELETE FROM presence WHERE online=0 AND last_seen<?1");
            defer q.deinit();
            try q.bindInt(1, now - 86400);
            try q.run();
            counts.presence = self.changes();
        }
        {
            var q = try Stmt.init(self, "DELETE FROM acks WHERE acked_at<?1");
            defer q.deinit();
            try q.bindInt(1, now - max_age_secs);
            try q.run();
            counts.acks = self.changes();
        }
        try self.commit();
        return counts;
    }
};
