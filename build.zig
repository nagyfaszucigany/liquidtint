const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});

    const tls_required = b.option(bool, "tls", "Require an explicit TLS-terminating reverse proxy acknowledgement (VEIL_TRUSTED_PROXY_TLS=1) at startup") orelse false;
    const data_dir = b.option([]const u8, "data-dir", "Default data directory compiled into the binary") orelse "./veil_data";

    const options = b.addOptions();
    options.addOption(bool, "tls_required", tls_required);
    options.addOption([]const u8, "default_data_dir", data_dir);

    const sqlite = b.addLibrary(.{
        .name = "sqlite3",
        .linkage = .static,
        .root_module = b.createModule(.{
            .target = target,
            .optimize = optimize,
            .link_libc = true,
        }),
    });
    sqlite.root_module.addCSourceFile(.{
        .file = b.path("vendor/sqlite/sqlite3.c"),
        .flags = &.{
            "-DSQLITE_THREADSAFE=1",
            "-DSQLITE_DEFAULT_MEMSTATUS=0",
            "-DSQLITE_OMIT_LOAD_EXTENSION=1",
            "-DSQLITE_OMIT_DEPRECATED=1",
            "-DSQLITE_OMIT_SHARED_CACHE=1",
            "-DSQLITE_SECURE_DELETE=1",
            "-DSQLITE_DQS=0",
            "-DSQLITE_DEFAULT_FOREIGN_KEYS=1",
            "-DSQLITE_DEFAULT_WAL_SYNCHRONOUS=2",
            "-DSQLITE_TEMP_STORE=3",
            "-fno-sanitize=undefined",
        },
    });
    sqlite.root_module.addIncludePath(b.path("vendor/sqlite"));

    const veil = b.addModule("veil", .{
        .root_source_file = b.path("src/root.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
    });
    veil.addOptions("build_options", options);
    veil.addIncludePath(b.path("vendor/sqlite"));
    veil.linkLibrary(sqlite);

    const exe = b.addExecutable(.{
        .name = "veilserver",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/main.zig"),
            .target = target,
            .optimize = optimize,
            .link_libc = true,
            .imports = &.{.{ .name = "veil", .module = veil }},
        }),
    });
    b.installArtifact(exe);

    const run_cmd = b.addRunArtifact(exe);
    run_cmd.step.dependOn(b.getInstallStep());
    if (b.args) |args| run_cmd.addArgs(args);
    const run_step = b.step("run", "Run veilserver");
    run_step.dependOn(&run_cmd.step);

    const test_step = b.step("test", "Run the veilserver test suite");
    const test_files = [_][]const u8{
        "test/envelope_flow.zig",
        "test/prekeys.zig",
        "test/auth.zig",
        "test/reaper.zig",
        "test/ws_challenge.zig",
        "test/zero_knowledge.zig",
    };
    for (test_files) |path| {
        const t = b.addTest(.{
            .root_module = b.createModule(.{
                .root_source_file = b.path(path),
                .target = target,
                .optimize = optimize,
                .link_libc = true,
                .imports = &.{.{ .name = "veil", .module = veil }},
            }),
        });
        const run_t = b.addRunArtifact(t);
        test_step.dependOn(&run_t.step);
    }
}
