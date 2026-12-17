## Storage (paper tape, disk & tape images)

The Storage page manages every kind of storage media. It has three tabs — **Images**, **Drive
Assignments** and **Paper Tapes** — because the workflows are completely different. An image is a
whole device imported once and kept in the library; a drive assignment row mounts an image into the
machine and is remembered between sessions; a paper tape is a stream of bytes that the reader walks
through from the first frame to the end.

![The Storage page — Images tab](assets/images/manual/storage.png){.shot}

The Storage page, Images tab: the image library and its actions.{.shot-caption}

**Images tab:**

- **Import image.** Drop or pick a disk or tape image here — `.dsk`, `.tap`, `.ptap` and their `.zst`-compressed forms are supported. While the Storage page is active you can also drop a file anywhere over the window: a full-window drop target appears. A .zst file is a zstd frame and the browser unwraps it on the fly, so a downloaded image needs no unpacking first. For a `.dsk` or `.tap`, importing only stores the image in the library; it is loaded into the machine when a Drive Assignment row mounts it. A `.ptap` is different: dropping one stores it in this browser and adds it straight to the paper-tape reader file list on the **Paper Tapes** tab, not to the Images library.
- **Create empty image.** Press **New image…** to create a blank disk without an imported file. Pick the **Type** — RK05, RL01, RL02, RP04, RP06 or RA81; the geometry line under the form shows the chosen model's geometry and capacity. **Name** is pre-filled with a free family name (`rk0.dsk`, `rl0.dsk`, …) and may be edited; the name determines the logical URL a guest boots with (`boot rkN`), and an existing or shipped name is refused so a local copy never shadows a published resource. Creation waits for the shipped-media inventory to load before validating the name. A disk is created as a flat, zero-filled file of exactly the geometry size (the guest formats it itself), stored uncompressed in this browser's storage like an imported image. Above 100 MB (RP04, RP06, RA81) the form warns that the whole zeroed pack is stored and is not sparse. Magnetic tapes are not created here: the emulated TM11 has no guest write command, so a blank tape could not be used as a writable medium. Mounting the new image is a **Drive Assignments** action: creation only adds it to the image library and never binds a drive.
- **The file name is the device name.** An image keeps the device URL taken from the file itself: `RP1.DSK.ZST` becomes `rp1.dsk`, which is why the guest boots it with `boot rp1`. Rename the file to the unit you want to use — or leave the name alone and bind the image to a drive afterwards (see below). The table below maps every device to its drive, its controller and its boot command.
- **Image — the library list.** The list holds every image stored in this browser plus every image the machine currently holds — including one the machine auto-loaded and you never imported, as long as it carries saved guest writes; it stays complete after Unmount and after a reload. The counter beside it follows that list. The line under the list shows the full name, the image size when it is known, and how many blocks the guest has changed, and whether the image came from your own import or the build. **Delete** erases an image you imported from this browser after a confirmation (guest writes included, with an **Export first** shortcut) and is offered only for imported images — detach an image from its drive first. **Download** is offered only when there is something to save — guest writes, or an image you imported; a pristine bundled image is served fresh from the server instead.
- **Image actions.** **Download** saves the selected image — guest-OS writes included — to your machine; only an image with something to save can be downloaded. **Reset image** discards the saved guest writes of the selected image (and drops the live drive cache, so a running guest re-reads the pristine image instead of flushing the old blocks straight back), **Reset all** discards them for every image, returning the media to its pristine state. Saved writes are overlaid on the base image on the next launch: only the blocks the guest actually wrote are kept, and a saved block always wins over the pristine one.
![The Storage page — Drive Assignments tab](assets/images/manual/storage-assign.png){.shot}

The Storage page, Drive Assignments tab: the mount, unmount and boot rows.{.shot-caption}

**Drive Assignments tab:**

- **Three compact slots.** Each picks an **Image** and a **Device** (rk0-rk7, rl0-rl3, rp0-rp4, ra0-ra3, tm0-tm2). The **Image** list groups what you already hold (**Library**) and the pristine media this build ships (**Shipped** — rk0.dsk, rl0.dsk, rp0.dsk and the like), so a bundled disk can be assigned before it was ever booted; the machine streams it on the first read. **Mount** binds the image to the device and loads it (e.g. rp1.dsk → RP1); while a row holds a binding its Image and Device selectors are locked, so a live drive cannot be re-pointed by accident. **Unmount** appears while the row holds a binding and releases the drive: it drops the binding and takes the medium out of the machine (the image stays in the library), so the drive falls back to its file-name convention on the next boot. **Eject** appears for an image that is loaded in the machine but bound to no drive (a boot medium or a streamed disk) and just takes it out, without touching any binding. **Boot** restarts the machine from the chosen device and switches to the console so you can watch it boot. An image already bound in another row cannot be selected, and an image whose size does not fit the controller (an RP06 image on an RK05-only RK11) is refused unless you press **Assign anyway** (the override is remembered: a persisted assignment is not asked again after a reload). An image whose file name is a drive's own name (`rk0.dsk`, `rp2.dsk`) is the medium that drive reads even with no binding at all, so mounting it on another drive would put one cartridge in two drives; the row says so and leaves that deliberate choice to **Assign anyway**. A device used by two rows is refused with an explanation. Mounted images live in browser storage (IndexedDB) and are re-mounted automatically on the next launch. When a QuickBoot scenario starts on a drive that already holds another image's assignment, the wizard first shows a **Replace the drive assignment?** prompt with **Cancel** and **Replace and boot**; the latter mounts the scenario's image on that drive and keeps the new binding.

**Which file is which device:**

| Image            | Drive                     | Controller | Boot it with                           |
| ---------------- | ------------------------- | ---------- | -------------------------------------- |
| rk0 … rk5{.disk} | RK05 disk cartridge       | RK11       | `boot rkN`                             |
| rl0 … rl3{.disk} | RL01 / RL02 cartridge     | RL11       | `boot rlN`                             |
| rp0 … rp4{.disk} | RP04 / RP06 disk pack     | RP11       | `boot rpN`                             |
| ra0 … ra2{.disk} | RA80 / RA81 (MSCP)        | UDA50      | `boot raN`                             |
| tm0 … tm2{.disk} | 9-track magnetic tape     | TM11       | `boot tmN` (RSTS restores with ROLLIN) |
| *.ptap{.disk}    | Paper tape reader / punch | PTR11      | `boot pr`                              |

![The Storage page — Paper Tapes tab](assets/images/manual/storage-tapes.png){.shot}

The Storage page, Paper Tapes tab: the reader file selector, the tape-image
actions, a `.ptap` drop zone and the punch-tape export.{.shot-caption}

**Paper Tapes tab:**

- **Paper tape reader file.** A selector for the reader (`#ptr`) holding the tapes this build ships — BASIC-11 V007A, ODT-11X-V004A, ED-11-V004B, [Lunar Lander](#vt11) and the bootstrap loader — plus any.ptap you dropped. Load one and boot it with `BOOT PR`.
- **Rewind tape and the tape state.** The indicator beside the button says whether a tape is loaded and how far the reader has moved through it; **Rewind tape** puts it back to the first frame, which is what a guest does when it restarts a read.
- **Paper tape image.** Two actions for the tape selected in the reader file list. **Download tape** saves its whole image as a `.ptap` file named after the tape — a tape shipped with the build is fetched fresh and a tape you imported is saved byte for byte as it was stored; the image is the pristine tape, not the reader position. **Delete tape** erases a tape you imported from this browser's storage after a confirmation whose **Export first** button saves the `.ptap` first; it is offered only for imported tapes, so on a tape shipped with the build the button stays disabled and its tooltip says the tape cannot be deleted. Erasing a tape that is currently loaded in the reader unloads the reader. This image action is separate from the punch buffer: **Export paper tape** below saves what the punch produced, not a tape from the reader list.
- **Import paper tape.** A small drop zone accepting `.ptap` and `.ptap.zst` — dropped tapes are added to the reader file selector.
- **Export paper tape.** The punch buffer is filled by the bytes the console echoes, and the counter shows how much is on the tape. **Download** saves it as a.ptap; **Clear** empties the buffer for the next tape.

> *Note:* the paper-tape reader is driven by the console bytes — every byte echoed to the console
punches a matching row of holes on the [ASR paper tape](#console).
