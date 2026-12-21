#!/usr/bin/env node
/**
 * Headless regression: Unix V5 with the 2dl kernel (installed as /unix).
 *
 * media/unix-v5-ttys.dsk.zst carries /etc/ttys with getty enabled on the two
 * extra DL11 lines (tty9/ttya) and the LP11 printer in the kernel config. It
 * must be booted with userTerminals: 2 and printer: true, otherwise the kernel
 * traps on the missing CSR. The test proves the image really boots to login:
 * and logs in as root, and that both extra DL11 lines get their own getty.
 *
 * Run with:  node tests/unix-v5-ttys-boot.test.js
 */
"use strict";

const assert = require("assert");
const { bootHeadless } = require("../tools/headless-machine.js");

(async () => {
  const r = await bootHeadless({
    image: "media/unix-v5-ttys.dsk.zst",
    urlName: "rk0.dsk",
    userTerminals: 2,
    printer: true,
    steps: [
      { send: "boot rk0", waitFor: "@" },
      { send: "unix", waitFor: "login:" },
      { send: "root", waitFor: "#" },
    ],
    timeoutMs: 90000,
  });

  const out = r.getOut();
  assert.ok(out.indexOf("unix") !== -1,
    "the secondary bootstrap loaded the unix kernel");
  assert.ok(out.indexOf("login:") !== -1,
    "the kernel reached the login prompt:\n" + out);
  const afterLogin = out.slice(out.lastIndexOf("login:"));
  assert.ok(afterLogin.indexOf("#") !== -1,
    "root login reached the shell '#' prompt:\n" + out);

  // Both extra DL11 lines (tty9/ttya) must have started getty; a missing card
  // would trap the kernel before any of the prompts above.
  assert.ok(r.getTtyOut(1).indexOf("login:") !== -1,
    "the first extra DL11 line printed login:");
  assert.ok(r.getTtyOut(2).indexOf("login:") !== -1,
    "the second extra DL11 line printed login:");

  assert.ok(r.machine.findDevice("tty1"), "tty1 DL11 installed");
  assert.ok(r.machine.findDevice("tty2"), "tty2 DL11 installed");
  assert.ok(r.machine.findDevice("lp11"), "LP11 installed");

  const runState = r.evalIn("CPU.runState");
  assert.notStrictEqual(runState, r.evalIn("STATE_HALT"),
    "CPU not halted at the root shell (runState=" + runState + ")");

  console.log("PASS unix-v5-ttys boots to login: and root '#' with 2 DL11 + LP11");
  process.exit(0);
})().catch((err) => {
  console.error("FAIL:", err.message);
  process.exit(1);
});
