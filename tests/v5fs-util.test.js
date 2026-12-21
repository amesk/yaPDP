#!/usr/bin/env node
/**
 * tools/v5fs-util.js tests.
 *
 * The tool is the Unix V5 counterpart of tools/rt11-util.js: it reads and
 * writes a V5 filesystem inside a disk image without booting a guest. These
 * tests pin the V5 on-disk contract (32-byte inodes, 16-byte directory
 * entries, chunked free-block list, ILARG indirect block in i_addr[0], device
 * numbers in i_addr[0]) on a freshly made filesystem, on the committed
 * unix-v5-ttys image, and through the CLI (including .zst round trips).
 *
 * Run with:  node tests/v5fs-util.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const TOOL = path.join(ROOT, "tools", "v5fs-util.js");
const MediaZst = require(path.join(ROOT, "tools", "media-zst.js"));
const V5 = require(TOOL);

function tmpdir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), "yapdp-v5fs-"));
}

function cli(args) {
    return spawnSync(process.execPath, [TOOL, ...args], { encoding: "utf8" });
}

function patternBytes(n, seed) {
    const b = Buffer.alloc(n);
    for (let i = 0; i < n; i++) b[i] = (i * 13 + (seed || 0)) & 0xff;
    return b;
}

function run() {
    // ---- reading the committed V5 image through the same path -----------
    {
        const stockPath = path.join(ROOT, "media", "unix-v5-ttys.dsk.zst");
        assert.ok(fs.existsSync(stockPath),
            "media/unix-v5-ttys.dsk.zst must exist");
        const stock = V5.loadImage(stockPath);
        const sb = V5.readSuperblock(stock);
        assert.strictEqual(sb.isize, 80, "stock i-list spans 80 blocks");
        assert.strictEqual(sb.fsize, 4000, "stock filesystem is 4000 blocks");
        assert.strictEqual(V5.resolvePath(stock, "/"), V5.ROOT_INODE);
        const root = V5.readInode(stock, V5.ROOT_INODE);
        assert.ok(V5.isDirectory(root), "inode 1 must be a directory");
        const names = V5.readDirectory(stock, root)
            .filter((e) => e.inum !== 0).map((e) => e.name);
        assert.ok(names.includes("unix") && names.includes("etc"),
            "the stock root must list unix and etc");
        assert.ok(V5.readPathBytes(stock, "/unix").length > 1000,
            "/unix should be readable");
        assert.ok(V5.findByName(stock, "ttys")
            .some((hit) => hit.path === "/etc/ttys"),
            "find must walk into /etc");
        const ttya = V5.resolvePath(stock, "/dev/ttya");
        assert.ok(ttya !== null, "/dev/ttya must exist");
        const ttyaIno = V5.readInode(stock, ttya);
        assert.ok(V5.isCharDevice(ttyaIno),
            "a V5 device node is IALLOC|IFCHR");
        assert.strictEqual(V5.freeBlockCount(stock) > 0, true,
            "the free-block chain must be walkable without loops");
    }

    // ---- mkfs: fresh filesystem layout and free list --------------------
    {
        const created = V5.createFilesystem(512);
        const img = created.img;
        assert.strictEqual(img.length, 512 * V5.BLOCK_SIZE);
        assert.strictEqual(created.blocks, 512);
        const sb = V5.readSuperblock(img);
        assert.strictEqual(sb.isize, created.isize);
        assert.strictEqual(sb.fsize, 512);
        assert.strictEqual(created.freeBlocks,
            512 - created.dataStart - 1,
            "root data block is the only allocated data block");
        assert.strictEqual(V5.freeBlockCount(img), created.freeBlocks);
        assert.ok(img.subarray(0, V5.BLOCK_SIZE).every((b) => b === 0),
            "block 0 is the (empty) boot block");
        const root = V5.readInode(img, V5.ROOT_INODE);
        assert.ok(V5.isDirectory(root));
        assert.strictEqual(root.mode, V5.MODE_ALLOC | V5.MODE_IFDIR | 0o755);
        assert.strictEqual(root.nlink, 2);
        assert.strictEqual(root.size, 2 * V5.DIRENT_SIZE);
        const entries = V5.readDirectory(img, root);
        assert.deepStrictEqual(entries.map((e) => [e.inum, e.name]),
            [[V5.ROOT_INODE, "."], [V5.ROOT_INODE, ".."]]);
    }

    // ---- regular files: write, overwrite, ILARG, read, unlink ----------
    {
        const img = V5.createFilesystem(512).img;
        const free0 = V5.freeBlockCount(img);
        const hello = Buffer.from("hello v5\n");
        const created = V5.writeFileAt(img, "/hello.txt", hello);
        assert.strictEqual(created.created, true);
        assert.strictEqual(V5.readPathBytes(img, "/hello.txt").equals(hello),
            true, "a small file must round trip byte for byte");
        const ino = V5.readInode(img, created.inode);
        assert.ok(V5.isRegularFile(ino));
        assert.strictEqual(ino.size, hello.length);
        assert.ok(!V5.isLarge(ino), "a one-block file is not ILARG");
        assert.strictEqual(V5.freeBlockCount(img), free0 - 1);
        assert.throws(() => V5.writeFileAt(img, "/hello.txt", Buffer.from("x"),
            { overwrite: false }), /already exists/,
            "add-style write refuses an existing name");

        const big = patternBytes(10 * V5.BLOCK_SIZE + 77, 9);
        const replaced = V5.writeFileAt(img, "/hello.txt", big,
            { overwrite: true });
        assert.strictEqual(replaced.created, false);
        assert.strictEqual(replaced.inode, created.inode);
        const ino2 = V5.readInode(img, created.inode);
        assert.ok(V5.isLarge(ino2), "more than 8 blocks requires ILARG");
        assert.strictEqual(ino2.addr[0] !== 0, true,
            "V5 keeps the indirect pointer in i_addr[0]");
        assert.deepStrictEqual(ino2.addr.slice(1), [0, 0, 0, 0, 0, 0, 0],
            "ILARG uses only i_addr[0]");
        assert.strictEqual(ino2.size, big.length);
        assert.ok(V5.readPathBytes(img, "/hello.txt").equals(big),
            "an ILARG file must round trip byte for byte");
        assert.strictEqual(V5.freeBlockCount(img),
            free0 - (Math.ceil(big.length / V5.BLOCK_SIZE) + 1),
            "ten data blocks plus the indirect block are allocated");

        const empty = V5.writeFileAt(img, "/empty", Buffer.alloc(0));
        assert.strictEqual(V5.readInode(img, empty.inode).size, 0);
        assert.strictEqual(V5.readPathBytes(img, "/empty").length, 0);

        const freeBeforeRm = V5.freeBlockCount(img);
        V5.unlinkPath(img, "/hello.txt");
        assert.strictEqual(V5.resolvePath(img, "/hello.txt"), null);
        assert.strictEqual(V5.freeBlockCount(img),
            freeBeforeRm + Math.ceil(big.length / V5.BLOCK_SIZE) + 1,
            "unlink must return data blocks and the indirect block");
        assert.throws(() => V5.unlinkPath(img, "/hello.txt"), /no such file/);
        assert.throws(() => V5.writeFileAt(img, "/big",
            Buffer.alloc(256 * V5.BLOCK_SIZE + 1)), /too large/,
            "V5 ILARG tops out at 256 blocks");
    }

    // ---- mkdir + mknod: ., .., nlink and device encoding ----------------
    {
        const img = V5.createFilesystem(512).img;
        const devDir = V5.makeDirectory(img, "/dev");
        const root = V5.readInode(img, V5.ROOT_INODE);
        assert.strictEqual(root.nlink, 3,
            "adding a subdirectory bumps the parent link count");
        const dirIno = V5.readInode(img, devDir.number);
        assert.ok(V5.isDirectory(dirIno));
        assert.strictEqual(dirIno.nlink, 2);
        assert.strictEqual(dirIno.size, 2 * V5.DIRENT_SIZE);
        assert.deepStrictEqual(
            V5.readDirectory(img, dirIno).map((e) => [e.inum, e.name]),
            [[devDir.number, "."], [V5.ROOT_INODE, ".."]]);

        const chr = V5.makeDevice(img, "/dev/ttyx", "c", 0, 2);
        const chrIno = V5.readInode(img, chr.number);
        assert.ok(V5.isCharDevice(chrIno));
        assert.strictEqual(chrIno.mode,
            V5.MODE_ALLOC | V5.MODE_IFCHR | 0o666);
        assert.strictEqual(chrIno.addr[0], 2, "device = (major << 8) | minor");
        assert.strictEqual(chrIno.size, 0);

        const blk = V5.makeDevice(img, "/dev/rk0", "b", 1, 0);
        const blkIno = V5.readInode(img, blk.number);
        assert.ok(V5.isBlockDevice(blkIno));
        assert.strictEqual(blkIno.mode,
            V5.MODE_ALLOC | V5.MODE_IFBLK | 0o666);
        assert.strictEqual(blkIno.addr[0], 256);

        const freeBefore = V5.freeBlockCount(img);
        V5.unlinkPath(img, "/dev/ttyx");
        assert.strictEqual(V5.freeBlockCount(img), freeBefore,
            "removing a device node must not free its encoded device number");
        assert.strictEqual(V5.resolvePath(img, "/dev/ttyx"), null);
        assert.strictEqual(V5.lookup(img, V5.readInode(img, devDir.number),
            "rk0").inum, blk.number);

        assert.throws(() => V5.makeDirectory(img, "/dev"), /already exists/);
        assert.throws(() => V5.makeDevice(img, "/dev/rk0", "b", 1, 0),
            /already exists/);
        assert.throws(() => V5.makeDevice(img, "/dev/bad", "x", 1, 0),
            /device type/);
        assert.throws(() => V5.writeFileAt(img, "/" + "x".repeat(15),
            Buffer.from("a")), /name too long/);
        assert.throws(() => V5.unlinkPath(img, "/dev"), /is a directory/);
    }

    // ---- directory growth beyond one block + mass unlink ----------------
    {
        const created = V5.createFilesystem(512);
        const img = created.img;
        const count = 40;
        for (let i = 0; i < count; i++) {
            V5.writeFileAt(img, "/f" + i, Buffer.from("value " + i));
        }
        const root = V5.readInode(img, V5.ROOT_INODE);
        assert.strictEqual(root.size, (2 + count) * V5.DIRENT_SIZE,
            "directory size is entry-granular in V5");
        assert.strictEqual(V5.dataBlocks(img, root).length, 2,
            "41+ entries must spill into a second directory block");
        for (let i = 0; i < count; i++) {
            assert.strictEqual(V5.readPathBytes(img, "/f" + i).toString(),
                "value " + i);
        }
        for (let i = 0; i < count; i += 2) V5.unlinkPath(img, "/f" + i);
        const active = V5.readDirectory(img, V5.readInode(img, V5.ROOT_INODE))
            .filter((e) => e.inum !== 0);
        assert.strictEqual(active.length, 2 + count / 2);
        for (let i = 1; i < count; i += 2) {
            assert.strictEqual(V5.readPathBytes(img, "/f" + i).toString(),
                "value " + i);
        }
        assert.strictEqual(V5.freeBlockCount(img),
            created.freeBlocks - (count + 1) + count / 2,
            "the extra directory block stays allocated, removed files free theirs");
    }

    // ---- modifying a copy of the real image keeps it consistent --------
    {
        const stock = V5.loadImage(path.join(ROOT, "media", "unix-v5-ttys.dsk.zst"));
        const before = V5.readPathBytes(stock, "/unix");
        const freeBefore = V5.freeBlockCount(stock);
        const add = V5.writeFileAt(stock, "/newfile", Buffer.from("extra\n"));
        assert.ok(add.inode > V5.ROOT_INODE);
        assert.strictEqual(V5.readPathBytes(stock, "/newfile").toString(), "extra\n");
        assert.ok(V5.readPathBytes(stock, "/unix").equals(before),
            "existing files must not move when a new one is added");
        assert.strictEqual(V5.freeBlockCount(stock), freeBefore - 1);
        const sb = V5.readSuperblock(stock);
        assert.ok(!sb.inodeCache.slice(0, sb.ninode).includes(add.inode),
            "an allocated inode must not stay in the superblock free cache");
        V5.unlinkPath(stock, "/newfile");
        assert.strictEqual(V5.freeBlockCount(stock), freeBefore);
        assert.ok(V5.readPathBytes(stock, "/unix").equals(before));
    }

    // ---- CLI: create, mkdir, cp, add, mknod, stat, find, rm, delete -----
    {
        const dir = tmpdir();
        const image = path.join(dir, "cli.dsk");
        const host = path.join(dir, "host.txt");
        const hostData = Buffer.from("from the host\n");
        fs.writeFileSync(host, hostData);

        let r = cli(["create", image, "512"]);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.ok(fs.existsSync(image));
        assert.notStrictEqual(cli(["create", image, "512"]).status, 0,
            "create must refuse an existing file");

        r = cli(["mkdir", image, "/data"]);
        assert.strictEqual(r.status, 0, r.stderr);
        r = cli(["cp", image, "in", host, "/data/in.txt"]);
        assert.strictEqual(r.status, 0, r.stderr);

        r = cli(["cat", image, "/data/in.txt"]);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.strictEqual(r.stdout, hostData.toString());

        const out = path.join(dir, "out.txt");
        r = cli(["cp", image, "out", "/data/in.txt", out]);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.ok(fs.readFileSync(out).equals(hostData));

        r = cli(["extract", image, "/data/in.txt", path.join(dir, "out2.txt")]);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.ok(fs.readFileSync(path.join(dir, "out2.txt")).equals(hostData));

        const host2 = path.join(dir, "second.txt");
        fs.writeFileSync(host2, "second\n");
        r = cli(["add", image, host2, "--dest", "/data"]);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.strictEqual(cli(["add", image, host2, "--dest", "/data"]).status, 1,
            "add refuses to replace an existing file");
        assert.strictEqual(cli(["cat", image, "/data/second.txt"]).stdout,
            "second\n");

        r = cli(["mknod", image, "/data/lp", "c", "5", "0"]);
        assert.strictEqual(r.status, 0, r.stderr);
        r = cli(["stat", image, "/data/lp"]);
        assert.strictEqual(r.status, 0, r.stderr);
        const st = JSON.parse(r.stdout);
        assert.strictEqual(st.charDevice, true);
        assert.deepStrictEqual(st.device, { major: 5, minor: 0 });

        r = cli(["find", image, "in.txt"]);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.ok(r.stdout.includes("/data/in.txt"));

        r = cli(["ls", image, "data"]);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.ok(r.stdout.includes("in.txt"));
        assert.strictEqual(cli(["dir", image, "data"]).status, 0,
            "dir is an alias for ls");

        r = cli(["rm", image, "/data/in.txt"]);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.strictEqual(cli(["cat", image, "/data/in.txt"]).status, 1);
        r = cli(["delete", image, "/data/second.txt"]);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.strictEqual(cli(["rm", image, "/data/missing"]).status, 1,
            "rm of a missing path must fail");

        // The image written by the CLI must still parse as a valid V5 fs.
        const img = V5.loadImage(image);
        assert.strictEqual(V5.resolvePath(img, "/data/lp") !== null, true);
        assert.strictEqual(V5.resolvePath(img, "/data/in.txt"), null);
        assert.ok(V5.freeBlockCount(img) > 0);

        assert.notStrictEqual(cli(["nonsense", image]).status, 0);
        assert.strictEqual(cli(["--help"]).status, 0);
        fs.rmSync(dir, { recursive: true, force: true });
    }

    // ---- writing through a .zst image keeps a readable zstd frame ------
    {
        const dir = tmpdir();
        const created = V5.createFilesystem(512);
        const zstPath = path.join(dir, "packed.dsk.zst");
        fs.writeFileSync(zstPath, MediaZst.compressBytes(created.img));
        const host = path.join(dir, "into-zst.txt");
        fs.writeFileSync(host, "zst payload\n");

        let r = cli(["cp", zstPath, "in", host, "/packed.txt"]);
        assert.strictEqual(r.status, 0, r.stderr);
        const stored = fs.readFileSync(zstPath);
        assert.ok(MediaZst.isZstdFrame(stored),
            "a rewritten .zst must remain a zstd frame");
        assert.ok(V5.readPathBytes(V5.loadImage(zstPath), "/packed.txt")
            .equals(Buffer.from("zst payload\n")));
        r = cli(["cat", zstPath, "/packed.txt"]);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.strictEqual(r.stdout, "zst payload\n");
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

run();
console.log("PASS v5fs-util reads and writes Unix V5 images (raw and .zst)");
