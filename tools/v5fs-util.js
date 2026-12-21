#!/usr/bin/env node
/**
 * yaPDP — Unix V5 filesystem utility.
 *
 * Reads and writes the raw Unix V5 filesystem inside a disk image (RK05 or any
 * 512-byte-block volume) without mounting it in the emulator. Useful for
 * inspecting or preparing an image (kernel names, inodes, directory entries,
 * files, device nodes) before or after a guest-side change. The image may be
 * uncompressed or a .zst; a .zst is decoded/encoded with tools/media-zst.js,
 * the same reader the emulator uses.
 *
 * Unix V5 on-disk layout assumed here:
 *   block 0            boot block
 *   block 1            superblock:
 *                        +0   s_isize         inode-list blocks (word)
 *                        +2   s_fsize         filesystem size in blocks (word)
 *                        +4   s_nfree         free-block count (word)
 *                        +6   s_free[100]     free block list (words)
 *                        +206 s_ninode        free-inode cache count (word)
 *                        +208 s_inode[100]    free-inode cache (words)
 *   blocks 2..1+isize  inode table: 32-byte inodes, 16 per 512-byte block
 *   the rest           data blocks (first data block = 2 + s_isize)
 *
 * The free-block list is the V5 linked scheme: the superblock holds the top
 * 100 entries; when that list empties, free[0] is the block whose contents
 * carry the next chunk (word 0 = count, words 1..100 = block numbers). The
 * last chunk starts with the 0 sentinel. The free-inode cache in the
 * superblock is a stack the guest refills by scanning the inode table.
 *
 * Inode (32 bytes, little-endian 16-bit words):
 *   +0  i_mode     +2 i_nlink  +3 i_uid  +4 i_gid  +5 i_size0 (high byte)
 *   +6  i_size1    +8 i_addr[8]  +24 i_atime  +28 i_mtime
 * A directory is a run of 16-byte entries: 2-byte inode, 14-byte NUL-padded
 * name; an entry with inode 0 is a free slot. V5 keeps the stale name bytes in
 * a freed slot.
 *
 * V5 large files (ILARG) carry ALL their data through the indirect block in
 * i_addr[0] (up to 256 blocks); a small file stores up to 8 direct block
 * numbers in i_addr[0..7]. (V6/V7 moved the indirect pointer to i_addr[7];
 * Unix V5 does not — see V5 bmap().)
 *
 * Usage:
 *   node tools/v5fs-util.js ls      <image[.zst]> [path]   list a directory (default /)
 *   node tools/v5fs-util.js dir     <image[.zst]> [path]   alias for ls
 *   node tools/v5fs-util.js stat    <image[.zst]> <path>   print one inode
 *   node tools/v5fs-util.js cat     <image[.zst]> <path>   write a file's bytes to stdout
 *   node tools/v5fs-util.js find    <image[.zst]> <name>   search every directory
 *   node tools/v5fs-util.js extract <image[.zst]> <path> <host-file>
 *   node tools/v5fs-util.js add     <image[.zst]> <host-file> [more...] [--dest <dir>]
 *   node tools/v5fs-util.js cp      <image[.zst]> in  <host-file> <path>
 *   node tools/v5fs-util.js cp      <image[.zst]> out <path> <host-file>
 *   node tools/v5fs-util.js rm      <image[.zst]> <path> [more...]
 *   node tools/v5fs-util.js delete  <image[.zst]> <path> [more...]   alias for rm
 *   node tools/v5fs-util.js mkdir   <image[.zst]> <path>
 *   node tools/v5fs-util.js mknod   <image[.zst]> <path> <c|b> <major> <minor> [mode]
 *   node tools/v5fs-util.js create  <image.dsk> [blocks]   make an empty V5 filesystem
 *   node tools/v5fs-util.js mkfs    <image.dsk> [blocks]   alias for create
 *
 * Paths are resolved from the filesystem root whether or not they start with
 * '/', so `ls <image> etc` works in shells that rewrite a leading slash
 * (Git Bash turns "/etc" into "C:/Program Files/Git/etc").
 *
 * npm script: `npm run media:v5fs-util -- ls media/unix-v5-ttys.dsk.zst`
 */
"use strict";

const fs = require("fs");
const nodePath = require("path");
const MediaZst = require("./media-zst.js");

const BLOCK_SIZE = 512;
const DIRENT_SIZE = 16;
const DIRENT_NAME_MAX = 14;
const INODE_SIZE = 32;
const INODES_PER_BLOCK = BLOCK_SIZE / INODE_SIZE;   // 16
const SUPERBLOCK_BLOCK = 1;
const INODE_BASE_BLOCK = 2;
const ROOT_INODE = 1;
const FREE_LIST_MAX = 100;
const FREE_INODE_MAX = 100;
const LARGE_BLOCKS_MAX = BLOCK_SIZE / 2;            // 256 indirect entries
const ADDR_COUNT = 8;
const DEFAULT_BLOCKS = 4872;                        // RK05 pack

// Superblock byte offsets.
const SB_OFF_ISIZE = 0;
const SB_OFF_FSIZE = 2;
const SB_OFF_NFREE = 4;
const SB_OFF_FREE = 6;
const SB_OFF_NINODE = 206;                          // after s_free[100]
const SB_OFF_INODE = 208;                           // s_inode[100]

const MODE_ALLOC = 0o100000;
const MODE_IFMT = 0o60000;
const MODE_IFDIR = 0o40000;
const MODE_IFCHR = 0o20000;
const MODE_IFBLK = 0o60000;
const MODE_ILARG = 0o10000;

function isAllocated(ino) { return (ino.mode & MODE_ALLOC) !== 0; }
function isDirectory(ino) { return (ino.mode & MODE_IFMT) === MODE_IFDIR; }
function isCharDevice(ino) {
    return isAllocated(ino) && (ino.mode & MODE_IFMT) === MODE_IFCHR;
}
function isBlockDevice(ino) {
    return isAllocated(ino) && (ino.mode & MODE_IFMT) === MODE_IFBLK;
}
function isRegularFile(ino) {
    return isAllocated(ino) && (ino.mode & MODE_IFMT) === 0;
}
function isLarge(ino) { return (ino.mode & MODE_ILARG) !== 0; }

function nowSeconds() {
    return Math.floor(Date.now() / 1000) >>> 0;
}

// --- image + filesystem primitives ------------------------------------------

function loadImage(file) {
    if (!fs.existsSync(file)) {
        throw new Error("Image " + file + " not found.");
    }
    const stored = fs.readFileSync(file);
    return /\.zst$/i.test(file)
        ? Buffer.from(MediaZst.decompressBytes(stored))
        : stored;
}

// Write an image back. A .zst name is re-encoded with tools/media-zst.js, so
// the result is the same zstd frame the emulator loads.
function saveImage(file, img) {
    if (/\.zst$/i.test(file)) {
        fs.writeFileSync(file, MediaZst.compressBytes(img));
    } else {
        fs.writeFileSync(file, img);
    }
}

function readSuperblock(img) {
    const sb = img.subarray(SUPERBLOCK_BLOCK * BLOCK_SIZE,
        (SUPERBLOCK_BLOCK + 1) * BLOCK_SIZE);
    return {
        isize: sb.readUInt16LE(SB_OFF_ISIZE),
        fsize: sb.readUInt16LE(SB_OFF_FSIZE),
        nfree: sb.readUInt16LE(SB_OFF_NFREE),
        free: Array.from({ length: FREE_LIST_MAX },
            (_, i) => sb.readUInt16LE(SB_OFF_FREE + i * 2)),
        ninode: sb.readUInt16LE(SB_OFF_NINODE),
        inodeCache: Array.from({ length: FREE_INODE_MAX },
            (_, i) => sb.readUInt16LE(SB_OFF_INODE + i * 2)),
    };
}

function writeSuperblock(img, sb) {
    const base = SUPERBLOCK_BLOCK * BLOCK_SIZE;
    img.fill(0, base, base + BLOCK_SIZE);
    img.writeUInt16LE(sb.isize & 0xFFFF, base + SB_OFF_ISIZE);
    img.writeUInt16LE(sb.fsize & 0xFFFF, base + SB_OFF_FSIZE);
    img.writeUInt16LE(sb.nfree & 0xFFFF, base + SB_OFF_NFREE);
    for (let i = 0; i < FREE_LIST_MAX; i++) {
        img.writeUInt16LE((sb.free[i] || 0) & 0xFFFF,
            base + SB_OFF_FREE + i * 2);
    }
    img.writeUInt16LE(sb.ninode & 0xFFFF, base + SB_OFF_NINODE);
    for (let i = 0; i < FREE_INODE_MAX; i++) {
        img.writeUInt16LE((sb.inodeCache[i] || 0) & 0xFFFF,
            base + SB_OFF_INODE + i * 2);
    }
}

function inodeOffset(number) {
    if (!Number.isInteger(number) || number < 1) {
        throw new Error("invalid inode number " + number);
    }
    return INODE_BASE_BLOCK * BLOCK_SIZE + (number - 1) * INODE_SIZE;
}

function readInode(img, number) {
    const offset = inodeOffset(number);
    if (offset + INODE_SIZE > img.length) {
        throw new Error("inode " + number + " is past the end of the image");
    }
    const b = img.subarray(offset, offset + INODE_SIZE);
    return {
        number,
        offset,
        mode: b.readUInt16LE(0),
        nlink: b[2],
        uid: b[3],
        gid: b[4],
        size: (b[5] << 16) | b.readUInt16LE(6),
        addr: Array.from({ length: ADDR_COUNT }, (_, k) => b.readUInt16LE(8 + k * 2)),
        atime: b.readUInt32LE(24),
        mtime: b.readUInt32LE(28),
    };
}

function writeInode(img, ino) {
    const b = img.subarray(ino.offset, ino.offset + INODE_SIZE);
    b.writeUInt16LE(ino.mode & 0xFFFF, 0);
    b[2] = ino.nlink & 0xFF;
    b[3] = ino.uid & 0xFF;
    b[4] = ino.gid & 0xFF;
    b[5] = Math.floor(ino.size / 0x10000) & 0xFF;
    b.writeUInt16LE(ino.size & 0xFFFF, 6);
    for (let k = 0; k < ADDR_COUNT; k++) {
        b.writeUInt16LE((ino.addr[k] || 0) & 0xFFFF, 8 + k * 2);
    }
    b.writeUInt32LE(ino.atime >>> 0, 24);
    b.writeUInt32LE(ino.mtime >>> 0, 28);
}

function zeroBlock(img, blockNo) {
    if (!Number.isInteger(blockNo) || blockNo < 0 ||
        (blockNo + 1) * BLOCK_SIZE > img.length) {
        throw new Error("block " + blockNo + " is outside the image");
    }
    img.fill(0, blockNo * BLOCK_SIZE, (blockNo + 1) * BLOCK_SIZE);
}

// V5 large files (ILARG) carry ALL their data through the indirect block in
// i_addr[0] (up to 256 blocks); a small file stores up to 8 direct block
// numbers in i_addr[0..7]. (V6/V7 moved the indirect pointer to i_addr[7];
// Unix V5 does not — see V5 bmap().)
function dataBlocks(img, ino) {
    if (!isAllocated(ino)) return [];
    if (isLarge(ino)) {
        const indirect = ino.addr[0];
        if (!indirect) return [];
        const sec = img.subarray(indirect * BLOCK_SIZE,
            (indirect + 1) * BLOCK_SIZE);
        const blocks = [];
        for (let k = 0; k < LARGE_BLOCKS_MAX; k++) {
            const block = sec.readUInt16LE(k * 2);
            if (block) blocks.push(block);
        }
        return blocks;
    }
    return ino.addr.filter(Boolean);
}

// Every slot of a directory, free ones included (inum === 0), with its exact
// byte offset in the image so a tool can tell an active entry from a slot the
// kernel has freed (V5 unlink keeps the stale name bytes in the free slot).
function readDirectory(img, dirInode) {
    if (!isDirectory(dirInode)) {
        throw new Error("inode " + dirInode.number + " is not a directory");
    }
    const entries = [];
    let remaining = dirInode.size;
    for (const block of dataBlocks(img, dirInode)) {
        if (remaining <= 0) break;
        const take = Math.min(BLOCK_SIZE, remaining);
        const base = block * BLOCK_SIZE;
        for (let o = 0; o + DIRENT_SIZE <= take; o += DIRENT_SIZE) {
            const inum = img.readUInt16LE(base + o);
            const raw = img.subarray(base + o + 2, base + o + DIRENT_SIZE);
            let end = raw.indexOf(0);
            if (end < 0) end = DIRENT_SIZE - 2;
            const name = raw.subarray(0, end).toString("latin1");
            entries.push({ inum, name, offset: base + o });
        }
        remaining -= take;
    }
    return entries;
}

function lookup(img, dirInode, name) {
    for (const entry of readDirectory(img, dirInode)) {
        if (entry.inum !== 0 && entry.name === name) return entry;
    }
    return null;
}

// Resolve a path (with or without a leading '/'; always relative to the
// filesystem root) to an inode number, or null.
function resolvePath(img, path) {
    let current = ROOT_INODE;
    const parts = String(path || "/").split("/").filter(Boolean);
    for (const part of parts) {
        const ino = readInode(img, current);
        if (!isDirectory(ino)) return null;
        const entry = lookup(img, ino, part);
        if (!entry) return null;
        current = entry.inum;
    }
    return current;
}

function readFileBytes(img, ino) {
    if (!isAllocated(ino) || !isRegularFile(ino)) {
        throw new Error("inode " + ino.number + " is not a regular file");
    }
    const chunks = [];
    let remaining = ino.size;
    for (const block of dataBlocks(img, ino)) {
        if (remaining <= 0) break;
        const take = Math.min(BLOCK_SIZE, remaining);
        chunks.push(img.subarray(block * BLOCK_SIZE, block * BLOCK_SIZE + take));
        remaining -= take;
    }
    return Buffer.concat(chunks);
}

function readPathBytes(img, path) {
    const inum = resolvePath(img, path);
    if (inum === null) throw new Error("no such path: " + path);
    const ino = readInode(img, inum);
    if (!isRegularFile(ino)) {
        throw new Error(path + " is not a regular file");
    }
    return readFileBytes(img, ino);
}

// Walk the whole tree and return every active entry with the given name.
function findByName(img, target) {
    const found = [];
    const visited = new Set();
    const walk = (dirNumber, prefix) => {
        if (visited.has(dirNumber)) return;
        visited.add(dirNumber);
        const dirIno = readInode(img, dirNumber);
        for (const entry of readDirectory(img, dirIno)) {
            if (entry.inum === 0) continue;
            if (entry.name === "." || entry.name === "..") continue;
            const full = prefix + "/" + entry.name;
            if (entry.name === target) {
                found.push({ path: full, inum: entry.inum });
            }
            const child = readInode(img, entry.inum);
            if (isDirectory(child)) walk(entry.inum, full);
        }
    };
    walk(ROOT_INODE, "");
    return found;
}

// --- free block list --------------------------------------------------------

function allocBlock(img) {
    const sb = readSuperblock(img);
    if (sb.nfree <= 0) throw new Error("filesystem is full (no free blocks)");
    const bno = sb.free[--sb.nfree];
    if (!bno) throw new Error("filesystem is full (no free blocks)");
    if (bno <= 0 || bno >= sb.fsize) {
        throw new Error("free list contains an invalid block number: " + bno);
    }
    if (sb.nfree <= 0) {
        // The block just taken is a free-list chunk: load its contents as the
        // next list before the caller overwrites the block with data.
        const base = bno * BLOCK_SIZE;
        if ((bno + 1) * BLOCK_SIZE > img.length) {
            throw new Error("free-list chunk " + bno + " is outside the image");
        }
        const count = img.readUInt16LE(base);
        if (count > FREE_LIST_MAX) {
            throw new Error("free-list chunk " + bno + " has " + count + " entries");
        }
        sb.free = Array.from({ length: FREE_LIST_MAX },
            (_, i) => img.readUInt16LE(base + 2 + i * 2));
        sb.nfree = count;
    }
    writeSuperblock(img, sb);
    return bno;
}

function freeBlock(img, bno) {
    if (!bno) return;
    if (bno <= 0) throw new Error("invalid block number " + bno);
    const sb = readSuperblock(img);
    if (sb.nfree >= FREE_LIST_MAX) {
        // The top list is full: store it in the block being freed and start a
        // new list whose first (link) entry is that block.
        zeroBlock(img, bno);
        const base = bno * BLOCK_SIZE;
        img.writeUInt16LE(sb.nfree, base);
        for (let i = 0; i < FREE_LIST_MAX; i++) {
            img.writeUInt16LE((sb.free[i] || 0) & 0xFFFF, base + 2 + i * 2);
        }
        sb.free = new Array(FREE_LIST_MAX).fill(0);
        sb.nfree = 0;
    }
    sb.free[sb.nfree++] = bno;
    writeSuperblock(img, sb);
}

// Count the real free blocks by walking the superblock list and its chunks.
function freeBlockCount(img) {
    const sb = readSuperblock(img);
    const seen = new Set();
    const chunks = new Set();
    let total = 0;
    let list = sb.free;
    let nfree = sb.nfree;
    for (;;) {
        const count = Math.min(nfree, FREE_LIST_MAX);
        for (let i = 0; i < count; i++) {
            const b = list[i];
            if (!b) continue;
            if (seen.has(b)) throw new Error("free list loops on block " + b);
            seen.add(b);
            total++;
        }
        if (count <= 0) break;
        const next = list[0];
        if (!next) break;
        if (chunks.has(next)) throw new Error("free-list chunk loop at " + next);
        chunks.add(next);
        const base = next * BLOCK_SIZE;
        if (base + BLOCK_SIZE > img.length) {
            throw new Error("free-list chunk " + next + " is outside the image");
        }
        nfree = img.readUInt16LE(base);
        list = Array.from({ length: FREE_LIST_MAX },
            (_, i) => img.readUInt16LE(base + 2 + i * 2));
    }
    return total;
}

// --- inode allocation -------------------------------------------------------

function allocInode(img) {
    const sb = readSuperblock(img);
    const maxInode = sb.isize * INODES_PER_BLOCK;
    const seen = new Set();
    const clean = [];
    for (let i = 0; i < sb.ninode && i < FREE_INODE_MAX; i++) {
        const n = sb.inodeCache[i];
        if (n < 1 || n > maxInode || seen.has(n)) continue;
        if (readInode(img, n).mode !== 0) continue;
        seen.add(n);
        clean.push(n);
    }
    let number = null;
    if (clean.length) {
        number = clean.pop();
    } else {
        for (let n = 1; n <= maxInode; n++) {
            if (readInode(img, n).mode === 0) { number = n; break; }
        }
    }
    if (number === null) throw new Error("no free inodes");
    sb.inodeCache = clean.concat(new Array(FREE_INODE_MAX - clean.length).fill(0));
    sb.ninode = clean.length;
    writeSuperblock(img, sb);
    const ino = readInode(img, number);
    img.fill(0, ino.offset, ino.offset + INODE_SIZE);
    const now = nowSeconds();
    return {
        number,
        offset: ino.offset,
        mode: MODE_ALLOC,
        nlink: 1,
        uid: 0,
        gid: 0,
        size: 0,
        addr: new Array(ADDR_COUNT).fill(0),
        atime: now,
        mtime: now,
    };
}

function releaseInode(img, ino) {
    img.fill(0, ino.offset, ino.offset + INODE_SIZE);
    ino.mode = 0;
    ino.nlink = 0;
    ino.uid = 0;
    ino.gid = 0;
    ino.size = 0;
    ino.addr = new Array(ADDR_COUNT).fill(0);
    ino.atime = 0;
    ino.mtime = 0;
    const sb = readSuperblock(img);
    const cache = sb.inodeCache.slice(0, sb.ninode);
    if (sb.ninode < FREE_INODE_MAX && !cache.includes(ino.number)) {
        cache.push(ino.number);
        sb.inodeCache = cache.concat(
            new Array(FREE_INODE_MAX - cache.length).fill(0));
        sb.ninode = cache.length;
        writeSuperblock(img, sb);
    }
}

function freeInodeBlocks(img, ino) {
    if (!isAllocated(ino)) return;
    // A device node keeps its major/minor in addr[0], not a block number.
    if (!isRegularFile(ino) && !isDirectory(ino)) return;
    if (isLarge(ino)) {
        const indirect = ino.addr[0];
        if (indirect) {
            const sec = img.subarray(indirect * BLOCK_SIZE,
                (indirect + 1) * BLOCK_SIZE);
            for (let k = 0; k < LARGE_BLOCKS_MAX; k++) {
                const b = sec.readUInt16LE(k * 2);
                if (b) freeBlock(img, b);
            }
            freeBlock(img, indirect);
        }
    } else {
        for (const b of ino.addr) if (b) freeBlock(img, b);
    }
    ino.addr = new Array(ADDR_COUNT).fill(0);
    ino.mode &= ~MODE_ILARG;
    ino.size = 0;
}

// --- path + directory helpers ----------------------------------------------

function splitPath(path) {
    return String(path || "/").split("/").filter(Boolean);
}

function validateName(name) {
    if (!name) throw new Error("empty file name");
    if (name.length > DIRENT_NAME_MAX) {
        throw new Error("name too long for Unix V5 (max " + DIRENT_NAME_MAX +
            "): " + name);
    }
    if (name.includes("/") || name.includes("\0")) {
        throw new Error("invalid character in file name: " + name);
    }
}

function getParent(img, path) {
    const parts = splitPath(path);
    if (!parts.length) throw new Error("path names the root directory");
    const name = parts[parts.length - 1];
    validateName(name);
    const parentPath = "/" + parts.slice(0, -1).join("/");
    const parentNumber = resolvePath(img, parentPath);
    if (parentNumber === null) {
        throw new Error("no such directory: " + parentPath);
    }
    const parent = readInode(img, parentNumber);
    if (!isDirectory(parent)) {
        throw new Error(parentPath + " is not a directory");
    }
    return { parent, name, entry: lookup(img, parent, name) };
}

function writeDirent(img, offset, inum, name) {
    validateName(name);
    img.writeUInt16LE(inum & 0xFFFF, offset);
    const nameBytes = Buffer.from(name, "latin1");
    nameBytes.copy(img, offset + 2);
    img.fill(0, offset + 2 + nameBytes.length, offset + DIRENT_SIZE);
}

// Add one data block to a file/directory inode, promoting a small inode to
// ILARG when the eight direct slots are exhausted.
function appendBlockToInode(img, ino, block) {
    if (!isLarge(ino)) {
        const slot = ino.addr.indexOf(0);
        if (slot >= 0) {
            ino.addr[slot] = block;
            return;
        }
        const indirect = allocBlock(img);
        zeroBlock(img, indirect);
        const sec = img.subarray(indirect * BLOCK_SIZE,
            (indirect + 1) * BLOCK_SIZE);
        for (let k = 0; k < ADDR_COUNT; k++) {
            sec.writeUInt16LE((ino.addr[k] || 0) & 0xFFFF, k * 2);
        }
        sec.writeUInt16LE(block & 0xFFFF, ADDR_COUNT * 2);
        ino.mode |= MODE_ILARG;
        ino.addr = new Array(ADDR_COUNT).fill(0);
        ino.addr[0] = indirect;
        return;
    }
    const indirect = ino.addr[0];
    if (!indirect) {
        throw new Error("large inode " + ino.number + " has no indirect block");
    }
    const sec = img.subarray(indirect * BLOCK_SIZE,
        (indirect + 1) * BLOCK_SIZE);
    for (let k = 0; k < LARGE_BLOCKS_MAX; k++) {
        if (sec.readUInt16LE(k * 2) === 0) {
            sec.writeUInt16LE(block & 0xFFFF, k * 2);
            return;
        }
    }
    throw new Error("file too large: indirect block is full");
}

function addDirEntry(img, dirIno, name, inum) {
    if (!isDirectory(dirIno)) {
        throw new Error("inode " + dirIno.number + " is not a directory");
    }
    validateName(name);
    if (lookup(img, dirIno, name)) {
        throw new Error(name + " already exists");
    }
    const free = readDirectory(img, dirIno).find((e) => e.inum === 0);
    if (free) {
        writeDirent(img, free.offset, inum, name);
        dirIno.mtime = nowSeconds();
        return;
    }
    // V5 appends directory entries one 16-byte slot at a time and only
    // allocates a new block when the current one runs out.
    const offset = dirIno.size;
    const blockIndex = Math.floor(offset / BLOCK_SIZE);
    const blocks = dataBlocks(img, dirIno);
    if (blockIndex > blocks.length) {
        throw new Error("directory layout is not contiguous");
    }
    if (blockIndex === blocks.length) {
        const newBlock = allocBlock(img);
        zeroBlock(img, newBlock);
        appendBlockToInode(img, dirIno, newBlock);
        blocks.push(newBlock);
    }
    const offInBlock = offset % BLOCK_SIZE;
    if (offInBlock + DIRENT_SIZE > BLOCK_SIZE) {
        throw new Error("directory size is not entry-aligned");
    }
    writeDirent(img, blocks[blockIndex] * BLOCK_SIZE + offInBlock, inum, name);
    dirIno.size = offset + DIRENT_SIZE;
    dirIno.mtime = nowSeconds();
}

// --- file / directory / device operations ----------------------------------

function writeFileData(img, ino, bytes, now) {
    const blocksNeeded = Math.ceil(bytes.length / BLOCK_SIZE);
    if (blocksNeeded > LARGE_BLOCKS_MAX) {
        throw new Error("file too large for Unix V5 (" + bytes.length +
            " bytes; max " + (LARGE_BLOCKS_MAX * BLOCK_SIZE) + ")");
    }
    const blocks = [];
    for (let i = 0; i < blocksNeeded; i++) {
        const block = allocBlock(img);
        zeroBlock(img, block);
        const start = i * BLOCK_SIZE;
        bytes.subarray(start, Math.min(bytes.length, start + BLOCK_SIZE))
            .copy(img, block * BLOCK_SIZE);
        blocks.push(block);
    }
    ino.addr = new Array(ADDR_COUNT).fill(0);
    if (blocks.length > ADDR_COUNT) {
        const indirect = allocBlock(img);
        zeroBlock(img, indirect);
        const sec = img.subarray(indirect * BLOCK_SIZE,
            (indirect + 1) * BLOCK_SIZE);
        for (let k = 0; k < blocks.length; k++) {
            sec.writeUInt16LE(blocks[k] & 0xFFFF, k * 2);
        }
        ino.addr[0] = indirect;
        ino.mode |= MODE_ILARG;
    } else {
        for (let k = 0; k < blocks.length; k++) ino.addr[k] = blocks[k];
        ino.mode &= ~MODE_ILARG;
    }
    ino.size = bytes.length;
    ino.mtime = now;
    return blocks;
}

// Create or replace a regular file. `opts.overwrite: false` makes an existing
// path an error (used by `add`, like rt11-util's add command).
function writeFileAt(img, path, data, opts) {
    const options = opts || {};
    const overwrite = options.overwrite !== false;
    const mode = options.mode !== undefined ? options.mode : 0o644;
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const { parent, name, entry } = getParent(img, path);
    const now = nowSeconds();
    if (entry) {
        if (!overwrite) {
            throw new Error((options.label || path) + " already exists");
        }
        const ino = readInode(img, entry.inum);
        if (!isRegularFile(ino)) {
            throw new Error(path + " is not a regular file");
        }
        freeInodeBlocks(img, ino);
        writeFileData(img, ino, bytes, now);
        writeInode(img, ino);
        return { inode: ino.number, bytes: bytes.length, created: false };
    }
    const ino = allocInode(img);
    ino.mode = MODE_ALLOC | (mode & 0o7777);
    ino.nlink = 1;
    ino.uid = 0;
    ino.gid = 0;
    ino.atime = now;
    ino.mtime = now;
    writeFileData(img, ino, bytes, now);
    writeInode(img, ino);
    addDirEntry(img, parent, name, ino.number);
    parent.mtime = now;
    writeInode(img, parent);
    return { inode: ino.number, bytes: bytes.length, created: true };
}

function makeDirectory(img, path, perm) {
    const mode = perm !== undefined ? perm : 0o755;
    const { parent, name, entry } = getParent(img, path);
    if (entry) throw new Error(path + " already exists");
    const now = nowSeconds();
    const ino = allocInode(img);
    ino.mode = MODE_ALLOC | MODE_IFDIR | (mode & 0o7777);
    ino.nlink = 2;
    ino.uid = 0;
    ino.gid = 0;
    ino.size = 2 * DIRENT_SIZE;
    ino.atime = now;
    ino.mtime = now;
    const dataBlock = allocBlock(img);
    zeroBlock(img, dataBlock);
    ino.addr[0] = dataBlock;
    writeDirent(img, dataBlock * BLOCK_SIZE, ino.number, ".");
    writeDirent(img, dataBlock * BLOCK_SIZE + DIRENT_SIZE, parent.number, "..");
    writeInode(img, ino);
    addDirEntry(img, parent, name, ino.number);
    parent.nlink += 1;
    parent.mtime = now;
    writeInode(img, parent);
    return ino;
}

function makeDevice(img, path, type, major, minor, perm) {
    if (type !== "c" && type !== "b") {
        throw new Error("device type must be c or b");
    }
    if (!Number.isInteger(major) || major < 0 || major > 255 ||
        !Number.isInteger(minor) || minor < 0 || minor > 255) {
        throw new Error("major and minor must be integers in 0..255");
    }
    const mode = perm !== undefined ? perm : 0o666;
    const { parent, name, entry } = getParent(img, path);
    if (entry) throw new Error(path + " already exists");
    const now = nowSeconds();
    const ino = allocInode(img);
    ino.mode = MODE_ALLOC | (type === "b" ? MODE_IFBLK : MODE_IFCHR) |
        (mode & 0o7777);
    ino.nlink = 1;
    ino.uid = 0;
    ino.gid = 0;
    ino.size = 0;
    // V5 packs a device number as (major << 8) | minor in i_addr[0].
    ino.addr = new Array(ADDR_COUNT).fill(0);
    ino.addr[0] = ((major & 0xFF) << 8) | (minor & 0xFF);
    ino.atime = now;
    ino.mtime = now;
    writeInode(img, ino);
    addDirEntry(img, parent, name, ino.number);
    parent.mtime = now;
    writeInode(img, parent);
    return ino;
}

function unlinkPath(img, path) {
    const { parent, name, entry } = getParent(img, path);
    if (!entry) throw new Error("no such file: " + path);
    const child = readInode(img, entry.inum);
    if (isDirectory(child)) {
        throw new Error(path + " is a directory");
    }
    // Free the directory slot; V5 keeps the stale name bytes, only the inode
    // number is cleared.
    img.writeUInt16LE(0, entry.offset);
    const now = nowSeconds();
    parent.mtime = now;
    writeInode(img, parent);
    child.nlink = Math.max(0, (child.nlink || 1) - 1);
    if (child.nlink === 0) {
        freeInodeBlocks(img, child);
        releaseInode(img, child);
    } else {
        writeInode(img, child);
    }
    return { inode: child.number, name };
}

// --- mkfs -------------------------------------------------------------------

// Build a fresh Unix V5 filesystem buffer: superblock, inode area, root
// directory and a full free-block chain. Block 0 stays zero (boot code is a
// separate artefact, as with the real V5 mkfs).
function createFilesystem(blocks) {
    const total = blocks === undefined ? DEFAULT_BLOCKS : blocks;
    if (!Number.isInteger(total) || total < 32 || total > 65535) {
        throw new Error("block count must be an integer in 32..65535");
    }
    let isize = Math.max(2, Math.floor(total / 50));
    if (2 + isize >= total - 1) {
        isize = Math.max(2, Math.floor((total - 4) / 2));
    }
    const dataStart = 2 + isize;
    if (dataStart >= total) {
        throw new Error("filesystem too small for the inode table");
    }
    const img = Buffer.alloc(total * BLOCK_SIZE, 0);
    const sb = {
        isize,
        fsize: total,
        nfree: 1,
        free: new Array(FREE_LIST_MAX).fill(0),
        ninode: 0,
        inodeCache: new Array(FREE_INODE_MAX).fill(0),
    };
    // A fresh V5 superblock has one sentinel entry in its free list; pushing
    // every data block on top builds the exact chunked chain allocBlock expects.
    writeSuperblock(img, sb);
    for (let b = total - 1; b >= dataStart; b--) freeBlock(img, b);

    const now = nowSeconds();
    const rootBlock = allocBlock(img);
    zeroBlock(img, rootBlock);
    writeDirent(img, rootBlock * BLOCK_SIZE, ROOT_INODE, ".");
    writeDirent(img, rootBlock * BLOCK_SIZE + DIRENT_SIZE, ROOT_INODE, "..");
    const root = {
        number: ROOT_INODE,
        offset: inodeOffset(ROOT_INODE),
        mode: MODE_ALLOC | MODE_IFDIR | 0o755,
        nlink: 2,
        uid: 0,
        gid: 0,
        size: 2 * DIRENT_SIZE,
        addr: new Array(ADDR_COUNT).fill(0),
        atime: now,
        mtime: now,
    };
    root.addr[0] = rootBlock;
    writeInode(img, root);
    return {
        img,
        blocks: total,
        isize,
        dataStart,
        rootBlock,
        freeBlocks: freeBlockCount(img),
    };
}

function createImageFile(imagePath, blocks) {
    if (fs.existsSync(imagePath)) {
        throw new Error("File " + imagePath + " already exists.");
    }
    const result = createFilesystem(blocks);
    saveImage(imagePath, result.img);
    return result;
}

// --- CLI --------------------------------------------------------------------

const USAGE = [
    "usage:",
    "  node tools/v5fs-util.js ls      <image[.zst]> [path]   list a directory (default /)",
    "  node tools/v5fs-util.js dir     <image[.zst]> [path]   alias for ls",
    "  node tools/v5fs-util.js stat    <image[.zst]> <path>   print one inode",
    "  node tools/v5fs-util.js cat     <image[.zst]> <path>   write a file's bytes to stdout",
    "  node tools/v5fs-util.js find    <image[.zst]> <name>   search every directory",
    "  node tools/v5fs-util.js extract <image[.zst]> <path> <host-file>",
    "  node tools/v5fs-util.js add     <image[.zst]> <host-file> [more...] [--dest <dir>]",
    "  node tools/v5fs-util.js cp      <image[.zst]> in  <host-file> <path>",
    "  node tools/v5fs-util.js cp      <image[.zst]> out <path> <host-file>",
    "  node tools/v5fs-util.js rm      <image[.zst]> <path> [more...]",
    "  node tools/v5fs-util.js delete  <image[.zst]> <path> [more...]   alias for rm",
    "  node tools/v5fs-util.js mkdir   <image[.zst]> <path>",
    "  node tools/v5fs-util.js mknod   <image[.zst]> <path> <c|b> <major> <minor> [mode]",
    "  node tools/v5fs-util.js create  <image.dsk> [blocks]   make an empty V5 filesystem",
    "  node tools/v5fs-util.js mkfs    <image.dsk> [blocks]   alias for create",
    "",
    "  Read commands work on raw images and .zst; write commands recompress a",
    "  .zst target with tools/media-zst.js so the emulator can load it back.",
    "  Paths are resolved from the filesystem root with or without a leading '/'.",
].join("\n");

function formatMode(ino) {
    return ino.mode.toString(8);
}

function listDir(img, dirPath) {
    const inum = resolvePath(img, dirPath || "/");
    if (inum === null) throw new Error("no such directory: " + (dirPath || "/"));
    const dir = readInode(img, inum);
    if (!isDirectory(dir)) throw new Error((dirPath || "/") + " is not a directory");
    for (const entry of readDirectory(img, dir)) {
        if (entry.inum === 0) continue;   // free slot
        if (entry.name === "." || entry.name === "..") continue;
        const ino = readInode(img, entry.inum);
        let kind = "-";
        if (isDirectory(ino)) kind = "d";
        else if (isCharDevice(ino)) kind = "c";
        else if (isBlockDevice(ino)) kind = "b";
        console.log(String(entry.inum).padStart(6), kind,
            formatMode(ino).padStart(6), String(ino.size).padStart(8),
            entry.name);
    }
}

function statPath(img, path) {
    const inum = resolvePath(img, path);
    if (inum === null) throw new Error("no such path: " + path);
    const ino = readInode(img, inum);
    const info = {
        path,
        inode: ino.number,
        mode: ino.mode.toString(8),
        directory: isDirectory(ino),
        large: isLarge(ino),
        nlink: ino.nlink,
        uid: ino.uid,
        gid: ino.gid,
        size: ino.size,
        addr: ino.addr,
    };
    if (isCharDevice(ino) || isBlockDevice(ino)) {
        info.charDevice = isCharDevice(ino);
        info.blockDevice = isBlockDevice(ino);
        info.device = { major: (ino.addr[0] >> 8) & 0xFF, minor: ino.addr[0] & 0xFF };
    }
    console.log(JSON.stringify(info, null, 2));
}

function extractToHost(img, v5Path, hostPath) {
    const data = readPathBytes(img, v5Path);
    fs.mkdirSync(nodePath.dirname(nodePath.resolve(hostPath)), { recursive: true });
    fs.writeFileSync(hostPath, data);
    console.log(`  → ${hostPath}  (${data.length} bytes from ${v5Path})`);
    return data;
}

function addHostFiles(img, hostFiles, destDir) {
    const destNumber = resolvePath(img, destDir || "/");
    if (destNumber === null) throw new Error("no such directory: " + (destDir || "/"));
    const dest = readInode(img, destNumber);
    if (!isDirectory(dest)) {
        throw new Error((destDir || "/") + " is not a directory");
    }
    for (const src of hostFiles) {
        if (!fs.existsSync(src)) throw new Error("Source file " + src + " not found.");
        const base = nodePath.basename(src);
        validateName(base);
        const v5Path = (destDir && destDir !== "/" ? destDir.replace(/\/+$/, "") : "") +
            "/" + base;
        const data = fs.readFileSync(src);
        writeFileAt(img, v5Path, data, { overwrite: false, label: v5Path });
        console.log(`  + ${v5Path}  (${data.length} bytes)`);
    }
}

function copyIn(img, hostFile, v5Path) {
    if (!fs.existsSync(hostFile)) {
        throw new Error("Source file " + hostFile + " not found.");
    }
    const data = fs.readFileSync(hostFile);
    const result = writeFileAt(img, v5Path, data, { overwrite: true });
    console.log(`  + ${v5Path}  (${data.length} bytes${result.created ? "" : ", replaced"})`);
    return result;
}

function parseOctalMode(text) {
    if (text === undefined) return 0o666;
    if (!/^[0-7]{1,4}$/.test(text)) throw new Error("mode must be octal: " + text);
    return parseInt(text, 8);
}

function main(argv) {
    const command = argv[0];
    if (!command || command === "--help" || command === "-h") {
        console.log(USAGE);
        return;
    }
    if (command === "create" || command === "mkfs") {
        const image = argv[1];
        if (!image) throw new Error("create needs an image path\n\n" + USAGE);
        let blocks;
        if (argv[2] !== undefined) {
            if (!/^\d+$/.test(argv[2])) {
                throw new Error("block count must be a decimal integer: " + argv[2]);
            }
            blocks = Number(argv[2]);
        }
        const info = createImageFile(image, blocks);
        console.log(`✅ Created ${image} — Unix V5, ${info.blocks} blocks, ` +
            `${info.isize} i-list blocks (${info.freeBlocks} free)`);
        return;
    }

    const aliases = { dir: "ls", delete: "rm" };
    const cmd = aliases[command] || command;
    const image = argv[1];
    if (!image) throw new Error("missing image argument\n\n" + USAGE);

    if (cmd === "ls") {
        listDir(loadImage(image), argv[2] || "/");
        return;
    }
    if (cmd === "stat" || cmd === "cat") {
        const path = argv[2];
        if (!path) throw new Error(cmd + " needs a path");
        const img = loadImage(image);
        if (cmd === "cat") {
            process.stdout.write(readPathBytes(img, path));
        } else {
            statPath(img, path);
        }
        return;
    }
    if (cmd === "find") {
        const name = argv[2];
        if (!name) throw new Error("find needs a name");
        const img = loadImage(image);
        for (const hit of findByName(img, name)) {
            console.log(String(hit.inum).padStart(6), hit.path);
        }
        return;
    }
    if (cmd === "extract") {
        if (argv.length < 4) throw new Error("extract needs <path> <host-file>");
        extractToHost(loadImage(image), argv[2], argv[3]);
        return;
    }
    if (cmd === "cp") {
        const direction = argv[2];
        if (direction !== "in" && direction !== "out") {
            throw new Error("cp needs direction 'in' or 'out'\n\n" + USAGE);
        }
        if (argv.length < 5) throw new Error("cp " + direction + " needs two paths");
        const img = loadImage(image);
        if (direction === "in") {
            copyIn(img, argv[3], argv[4]);
        } else {
            extractToHost(img, argv[3], argv[4]);
            return;
        }
        saveImage(image, img);
        console.log(`✅ ${image} updated`);
        return;
    }
    if (cmd === "add") {
        const rest = argv.slice(2);
        let destDir = "/";
        const hostFiles = [];
        for (let i = 0; i < rest.length; i++) {
            const a = rest[i];
            if (a === "--dest") {
                if (rest[i + 1] === undefined) throw new Error("--dest needs a directory");
                destDir = rest[++i];
            } else if (a.startsWith("--")) {
                throw new Error("unknown option " + a);
            } else {
                hostFiles.push(a);
            }
        }
        if (!hostFiles.length) throw new Error("add needs at least one host file");
        const img = loadImage(image);
        addHostFiles(img, hostFiles, destDir);
        saveImage(image, img);
        console.log(`✅ ${image} updated (${hostFiles.length} file(s))`);
        return;
    }
    if (cmd === "rm") {
        const paths = argv.slice(2);
        if (!paths.length) throw new Error("rm needs at least one path");
        const img = loadImage(image);
        let removed = 0;
        for (const p of paths) {
            try {
                unlinkPath(img, p);
                console.log(`  - ${p}`);
                removed++;
            } catch (err) {
                console.error("❌ " + (err && err.message ? err.message : err));
            }
        }
        if (!removed) throw new Error("Nothing deleted.");
        saveImage(image, img);
        console.log(`✅ ${image} updated (${removed} path(s) removed)`);
        return;
    }
    if (cmd === "mkdir") {
        const path = argv[2];
        if (!path) throw new Error("mkdir needs a path");
        const img = loadImage(image);
        makeDirectory(img, path);
        saveImage(image, img);
        console.log(`  + ${path}/`);
        console.log(`✅ ${image} updated`);
        return;
    }
    if (cmd === "mknod") {
        if (argv.length < 6) {
            throw new Error("mknod needs <path> <c|b> <major> <minor> [mode]");
        }
        const path = argv[2];
        const type = argv[3];
        const major = Number(argv[4]);
        const minor = Number(argv[5]);
        const mode = parseOctalMode(argv[6]);
        if (!Number.isInteger(major) || !Number.isInteger(minor)) {
            throw new Error("major and minor must be integers");
        }
        const img = loadImage(image);
        makeDevice(img, path, type, major, minor, mode);
        saveImage(image, img);
        console.log(`  + ${path}  (${type} ${major},${minor})`);
        console.log(`✅ ${image} updated`);
        return;
    }

    throw new Error("unknown command " + command + "\n\n" + USAGE);
}

if (require.main === module) {
    try {
        main(process.argv.slice(2));
    } catch (err) {
        console.error("v5fs-util: " + (err && err.message ? err.message : err));
        process.exit(1);
    }
}

module.exports = {
    BLOCK_SIZE,
    DIRENT_SIZE,
    DIRENT_NAME_MAX,
    INODE_SIZE,
    ROOT_INODE,
    DEFAULT_BLOCKS,
    MODE_ALLOC,
    MODE_IFMT,
    MODE_IFDIR,
    MODE_IFCHR,
    MODE_IFBLK,
    MODE_ILARG,
    isAllocated,
    isDirectory,
    isCharDevice,
    isBlockDevice,
    isRegularFile,
    isLarge,
    loadImage,
    saveImage,
    readSuperblock,
    writeSuperblock,
    inodeOffset,
    readInode,
    writeInode,
    dataBlocks,
    readDirectory,
    lookup,
    resolvePath,
    readFileBytes,
    readPathBytes,
    findByName,
    allocBlock,
    freeBlock,
    freeBlockCount,
    allocInode,
    releaseInode,
    freeInodeBlocks,
    appendBlockToInode,
    addDirEntry,
    writeFileData,
    writeFileAt,
    makeDirectory,
    makeDevice,
    unlinkPath,
    createFilesystem,
    createImageFile,
    main,
};
