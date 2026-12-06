const std = @import("std");

var mutex: std.Thread.Mutex = .{};

fn writeValue(w: *std.Io.Writer, v: anytype) std.Io.Writer.Error!void {
    const T = @TypeOf(v);
    switch (@typeInfo(T)) {
        .int, .comptime_int => try w.print("{d}", .{v}),
        .bool => try w.writeAll(if (v) "true" else "false"),
        else => try std.json.Stringify.encodeJsonString(v, .{}, w),
    }
}

fn emit(w: *std.Io.Writer, level: []const u8, event: []const u8, fields: anytype) std.Io.Writer.Error!void {
    try w.print("{{\"ts\":{d},\"level\":\"{s}\",\"event\":\"{s}\"", .{ std.time.timestamp(), level, event });
    inline for (std.meta.fields(@TypeOf(fields))) |f| {
        try w.print(",\"{s}\":", .{f.name});
        try writeValue(w, @field(fields, f.name));
    }
    try w.writeAll("}\n");
}

pub fn write(level: []const u8, event: []const u8, fields: anytype) void {
    var buf: [2048]u8 = undefined;
    var w = std.Io.Writer.fixed(&buf);
    emit(&w, level, event, fields) catch return;
    mutex.lock();
    defer mutex.unlock();
    std.fs.File.stderr().writeAll(w.buffered()) catch return;
}

pub fn info(event: []const u8, fields: anytype) void {
    write("info", event, fields);
}

pub fn warn(event: []const u8, fields: anytype) void {
    write("warn", event, fields);
}

pub fn err(event: []const u8, fields: anytype) void {
    write("error", event, fields);
}

pub fn access(method: []const u8, route: []const u8) void {
    write("info", "access", .{ .method = method, .route = route });
}
