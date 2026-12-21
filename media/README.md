# yaPDP Media

Some of the emulator media images in the media folder are in compressed format (ZST) to keep github file sizes below limits.

Files of type .dsk are disk images, .tap are magnetic tape images, and .ptap are paper tape images.

File names for disk and tape images start with two character names matching the devices they attach to. For example rk is is used for the RK05 disk drives with rk1.dsk attaching to RK05 disk drive unit 1. Similarly rp4.dsk would attach to unit 4 of the RP04/RP06 disk controller.

```
.DSK  disk images
.TAP  magnetic tape images
.PTAP paper tape images
```

The emulator main page lists what PDP 11 operating system is loaded on each of the available media files.

## Compressing an image

The .zst files are zstd frames, and the emulator unpacks them with fzstd (assets/vendor/fzstd.js), so a media .zst has to be a real zstd frame and not gzip or something else with a .zst name. Machine states are the one exception: the page has no zstd compressor, so a snapshot exported in the browser is gzip (states/\*.state.zst), which src/snapshots.js reads with the platform's own decompressor. tools/media-zst.js takes either container for a .state.zst and keeps refusing gzip for an image. No external compressor is needed - Node 22.15+/23+ ships zstd in zlib, and tools/media-zst.js decodes every frame it writes back with the same fzstd build the browser loads before it lands on disk. A Node without zstd (the CI matrix still runs 20) gets a valid but uncompressed frame instead of an error, and the tool says so:

```
npm run media:compress -- media/ra0.tap        -> media/ra0.tap.zst
npm run media:unpack   -- media/ra0.tap.zst    -> media/ra0.tap
node tools/media-zst.js check media/ra0.tap.zst     decode and report, writes nothing
node tools/media-zst.js check states/rk0-ready.state.zst    a state may be zstd or gzip
npm run media:repack   -- states/rk0-ready.state.zst        gzip -> zstd, in place
```

The repo keeps its states in one frame, zstd: a snapshot exported from the browser is gzip and larger, so `repack` canonicalises it in place, and `node tools/media-zst.js check --canonical <file>` fails one that has not been repacked.

The compressed file keeps the whole original name (ra0.tap becomes ra0.tap.zst), because the loaders strip only the trailing .zst. An existing file is never replaced without --force. After adding or replacing an image, run `npm run manifest` so the quick-boot picker and the Info page see it.

## Working with a Unix V5 disk image

tools/v5fs-util.js reads and writes the Unix V5 filesystem of a disk image directly (uncompressed or .zst, decoded the way the emulator reads it), without booting a guest. It creates empty V5 volumes and adds, extracts, removes, makes directories and device nodes, in addition to listing directories, printing inode fields, catting files and searching the whole tree:

```
npm run media:v5fs-util -- ls      media/unix-v5-ttys.dsk.zst        list the root directory
npm run media:v5fs-util -- dir     media/unix-v5-ttys.dsk.zst etc    list a subdirectory (alias of ls)
npm run media:v5fs-util -- stat    media/unix-v5-ttys.dsk.zst unix   print one inode
npm run media:v5fs-util -- cat     media/unix-v5-ttys.dsk.zst etc/ttys
npm run media:v5fs-util -- find    media/unix-v5-ttys.dsk.zst unix   search every directory

npm run media:v5fs-util -- create  new-v5.dsk 4872       make an empty V5 filesystem (mkfs)
npm run media:v5fs-util -- add     new-v5.dsk hello.c [--dest etc]
npm run media:v5fs-util -- cp      new-v5.dsk in  hello.c /etc/hello.c
npm run media:v5fs-util -- cp      new-v5.dsk out /unix ./unix
npm run media:v5fs-util -- extract new-v5.dsk /etc/ttys ./ttys
npm run media:v5fs-util -- mkdir   new-v5.dsk /dev
npm run media:v5fs-util -- mknod   new-v5.dsk /dev/lp c 5 0
npm run media:v5fs-util -- rm      new-v5.dsk /etc/ttys
npm run media:v5fs-util -- delete  new-v5.dsk /etc/ttys   alias of rm
```

`create` (alias `mkfs`) makes a fresh filesystem with the V5 superblock, i-node table, root directory and chained free-block/free-inode lists; `[blocks]` defaults to a full 4872-block RK05 and `[mode]` on `mknod` is octal (default 666). Device numbers are stored in `i_addr[0]` as `(major << 8) | minor`. Files larger than eight blocks become V5 large files (`ILARG`), whose indirect block lives in `i_addr[0]`. Write commands recompress a `.zst` target with tools/media-zst.js, so a processed image stays a zstd frame the emulator loads.

Paths are resolved from the filesystem root with or without a leading `/` (Git Bash rewrites "/etc" into a Windows path, so the examples omit the slash). `ls` and `find` show only active entries: a slot whose inode is 0 is free, and V5 keeps the stale name bytes of a removed file in it (that is what the guest's own rm/mv writes).

## Building a magnetic tape

A magnetic tape can be built out of ordinary files and read back, in either of the two archive layouts a PDP-11 Unix guest expects:

```
npm run tape:pack   -- out.tap a.c b.c            Unix V5 tp: up to 12 files, names up to 32 characters
npm run tape:pack   -- out.tap a.c b.c --format tar    v7 tar stream instead
npm run tape:unpack -- out.tap                    the files come out next to the tape
node tools/tape-archive.js list out.tap           print the contents, write nothing
```

The image is a SIMH .tap: every record is [length][data][length] with a zero length as the tape mark, which is what the emulated TM11 walks both ways, and each block goes on the tape as its own 512-byte record. The payload is either the tp directory in block 0 (twelve 40-byte entries: name, mode, size in bytes, first block) or a v7 tar stream (512-byte headers, no magic, two zero blocks at the end). unpack and list work out which one they are looking at by themselves. Mount the result as tm0.tap.
