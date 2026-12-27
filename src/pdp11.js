// Javascript PDP 11/70 Emulator v4.0
// written by Paul Nankervis
// Please send suggestions, fixes and feedback to paulnank@hotmail.com
//
// This code may be used freely provided the original author name is acknowledged in any modified source code
//
//
// This code emulates the function of a PDP 11/70 CPU.
//
//

// I/O Base Addresses
const IOBASE_VIRT    = 0o160000;
const IOBASE_18BIT   = 0o760000;
const IOBASE_UNIBUS  = 0o17000000;
const IOBASE_22BIT   = 0o17760000;
const MAX_MEMORY     = IOBASE_UNIBUS - 16384; // BSD 2.9 boot requires less memory

// MMU Flags
const MMU_READ          = 16;  // Access type: read
const MMU_WRITE         = 32;  // Access type: write
const MMU_LENGTH_MASK   = 0xf; // Operand length mask
const MMU_LENGTH_EVEN   = 0xe; // SP operand length (must be even)
const MMU_BYTE          = 1;   // Byte length
const MMU_WORD          = 2;   // Word length

// MMU Combined Flags
const MMU_BYTE_READ     = MMU_READ | MMU_BYTE;
const MMU_WORD_READ     = MMU_READ | MMU_WORD;
const MMU_BYTE_WRITE    = MMU_WRITE | MMU_BYTE;
const MMU_WORD_WRITE    = MMU_WRITE | MMU_WORD;
const MMU_BYTE_MODIFY   = MMU_READ | MMU_WRITE | MMU_BYTE;
const MMU_WORD_MODIFY   = MMU_READ | MMU_WRITE | MMU_WORD;

// CPU States
const CPU_STATE = {
  RUN:   0,
  RESET: 1,
  WAIT:  2,
  HALT:  3,
  STEP:  4
};

const
    STATE_RUN = 0, // Define legal values for CPU.runState (run, reset, wait, halt)
    STATE_RESET = 1,
    STATE_WAIT = 2,
    STATE_HALT = 3,
    STATE_STEP = 4;
	
// PSW definitions
const PSW_ADDRESS          = 0o17777776;
const PSW_REGISTER_SET_BIT = 0x0800;
const PSW_MODE_BITS        = 0xc000;
const PSW_PRIORITY_MASK    = 0xe0;
const PSW_CLEAR_FLAGS_MASK = 0xf8ff;
const PSW_FLAG_N = 0x8;
const PSW_FLAG_Z = 0x4;
const PSW_FLAG_V = 0x2;
const PSW_FLAG_C = 0x1;


// === PDP‑11 CPU Overview ===
//
// • Registers:
//   – 8 general registers: R0–R5 (general purpose), R6 (stack pointer), R7 (program counter).
//   – 4 condition codes: Negative (N), Zero (Z), Overflow (V), Carry (C).
//
// • Memory:
//   – Up to 28K words of main memory.
//   – Top 4K of physical memory reserved as the I/O page.
//   – Device I/O and system features (including memory management) are accessed via this I/O page.
//
// • Memory Management:
//   – Supports 3 virtual modes: Kernel, Supervisor, User.
//   – Maps 17‑bit virtual addresses (separate 16‑bit instruction and 16‑bit data spaces)
//     into 22‑bit physical bus addresses.
//   – Each program can address up to 32K words of instruction space and 32K words of data space.
//   – References via R7 (PC) use instruction space; all other accesses use data space.
//
// • I/O Page Contents:
//   – Device registers (e.g. console transmit buffer at virtual 177566 → physical 17777566).
//   – Program Status Word (PSW: priority, mode, condition codes).
//   – Memory management registers, stack limit register, program interrupt register.
//   – Separate stack pointers (R6) for each mode.
//   – Two sets of general registers, selectable via PSW.
//
// • Floating Point:
//   – Handled by a separate module.
//   – Floating point instructions invoke `executeFPP()` in fpp.js.
//
// • Traps & Interrupts:
//   – Implemented by `trap()`.
//   – A trap loads new PC and PSW from a kernel vector, then pushes old values onto the mode stack.
//   – Execution resumes via RTT/RTI instructions.
//   – Trap vectors vary by cause (e.g. 4 = odd address, 10 = invalid instruction, 20 = IOT).
//   – I/O traps occur when devices signal completion or attention.
//   – Device interrupts are managed by the machine layer, which sets `interruptRequested` to trigger
//     a priority check via `iopage.poll()`.

const CPU = {
    // --- Error & Status ---
    CPU_Error: 0,
    runState: STATE_HALT,        // Current machine state (RUN, STEP, RESET, WAIT, HALT)
    interruptRequested: 1,       // Flag to mark if an interrupt has been requested
    trapMask: 0,                 // Mask of traps to be taken at the end of the current instruction
    trapPSW: -1,                 // PSW when first trap invoked (for double trap handling)
    // Last self-initiated stop of the machine, published by notifyCpuHalt().
    // An OBJECT on purpose: captureCPU() (src/state-format.js) persists only
    // primitives and typed arrays, so this stays runtime-only and the state
    // file format does not change (see docs/STATE-FORMAT.md).
    haltReason: null,            // { reason, pc, psw, step } | null

    // --- Processor Status Word & Flags ---
    PSW: 0xf,                    // PSW (less flags C, N, V & Z)
    flagC: NaN,                  // Carry bit (when not in PSW)
    flagNZ: NaN,                 // Negative/Zero status (when not in PSW)
    flagV: 0x8000,               // Overflow bit (when not in PSW)

    // --- MMU Registers & State ---
    MMR0: 0,                     // MMU control registers
    MMR1: 0,
    MMR2: 0,
    MMR3: 0,
    mmuEnable: 0,                // MMU enable mask for MMU_READ and/or MMU_WRITE
    mmuLastPage: 0,              // Last used MMU page for MMR0
    mmuMode: 0,                  // Current memory management mode (0=kernel,1=super,2=illegal,3=user)
    mmuPageMask: 0x37,           // MMR3 I/D page mask
    mmuPAR: new Uint16Array(64), // MMU PAR registers (kernel, super, illegal, user)
    mmuPDR: new Uint16Array(64), // MMU PDR registers (kernel, super, illegal, user)
	    // --- Memory ---
    memory: new Uint16Array(MAX_MEMORY >>> 1), // Main memory (words; addresses halved for byte indexing)
    unibusMap: new Uint32Array(32),            // 32 double-word unibus mapping registers
    modifyAddress: 0,                          // Remember physical address in a modify cycle
    modifyRegister: -1,                        // Remember register index in a modify cycle

    // --- Registers ---
    registerVal: new Uint16Array(8),           // Current registers R0–R7
    registerAlt: new Uint16Array(6),           // Alternate registers R0–R5
    stackPointer: new Uint16Array(4),          // Alternate R6 (kernel, super, illegal, user)
    stackLimit: 0xff,                          // Stack overflow limit

    // --- Interrupts ---
    PIR: 0,                                    // Programmable interrupt register

    // --- Console / Display ---
    displayAddress: 0,                         // Address display for console operations
    displayBusReg: 0,                          // Bus Register display (not implemented)
    displayDataPaths: 0,                       // Console display data path
    displayMicroAdrs: 0,                       // Micro Address display (not implemented)
    displayPhysical: 0,                        // Physical address display for console operations
    displayRegister: 0,                        // Console display lights register (set by software)
    statusLights: 0x3000,                      // Console error/status lights
    switchRegister: 0                          // Console switch register
};

// Panel STEP bookkeeping: 1 while a one-instruction step batch runs. A halt
// during that batch is the operator's own doing, not a failure (see
// notifyCpuHalt). NON-ENUMERABLE on purpose: captureCPU() walks the CPU keys and
// a state file must not grow a runtime-only flag.
Object.defineProperty(CPU, "stepActive", {
    value: 0, writable: true, enumerable: false, configurable: true
});

// Interrupt service depth: one level per RECORDED hardware interrupt frame
// (device IRQ or PIR). trap() raises it when it pushes the frame, RTI/RTT
// lowers it when the frame that pushed it is left (see CPU.trapFrames below).
// The count follows the records, so it is only a coarse "an interrupt frame
// exists" signal; whether a particular feed must wait is decided per vector
// by hasInterruptHold(). The console DL11 uses that
// to hold the next input character while the guest is still inside a handler
// of its own device (see _pump() in devices/dl11.js).
// A synchronous trap (EMT/TRAP/BPT/IOT, trace, MMU fault) taken inside a
// handler pushes its own frame but owns no level, so its RTI leaves the depth
// of the outer ISR intact. NON-ENUMERABLE for the same reason as stepActive:
// captureCPU() must not persist it.
Object.defineProperty(CPU, "interruptDepth", {
    value: 0, writable: true, enumerable: false, configurable: true
});

// trapFrames — one marker per return frame trap() pushed, in push order:
// 1 = hardware interrupt frame (owns a level of interruptDepth), 0 = a
// synchronous trap frame (owns none). RTI/RTT removes the marker of the frame
// it actually leaves, so the depth follows the FRAME and not the interrupt
// source. Real guests abandon frames instead of returning from them (RT-11's
// .EXIT and its boot path reset SP and re-enter KMON, leaving EMT frames
// behind); an abandoned frame is never popped, so its marker stays at the
// bottom of the stack and cannot disturb the live levels above it. One
// PHYSICAL slot holds one record: when a later trap() overwrites a return-PC
// word that already had a record, the overwritten record is retired at push
// time (the old words no longer exist, so it can never be returned through).
Object.defineProperty(CPU, "trapFrames", {
    value: [], writable: true, enumerable: false, configurable: true
});

// trapFrameSP / trapFramePhys — for every marker in trapFrames (same index)
// the SP after both pushes (the virtual address of the return-PC word trap()
// pushed) and the physical address that word landed at. RTI/RTT reads the
// first word of the return frame and looks that frame up by its physical
// address (see the RTI/RTT case); the SP is the secondary key for a frame
// whose first word was read through another mapping. The CONTENT of the word
// is never compared: a guest that rewrites its own saved PC would otherwise
// look like a frame that can never return.
Object.defineProperty(CPU, "trapFrameSP", {
    value: [], writable: true, enumerable: false, configurable: true
});
Object.defineProperty(CPU, "trapFramePhys", {
    value: [], writable: true, enumerable: false, configurable: true
});

// trapFrameVec — the vector trap() was entered with (after the double-trap
// override). The console feed holds input only for frames of its own vector
// (the RX vector and the TX vector of the same DL11 both count), so a frame
// that belongs to another device or to the PIR line cannot stall an
// unrelated terminal.
Object.defineProperty(CPU, "trapFrameVec", {
    value: [], writable: true, enumerable: false, configurable: true
});

// FRAME_BOOK_CAP — the frame book is bounded. trap() and
// reconcileInterruptFrames() evict the OLDEST records once it grows past this
// many entries, WHATEVER their marker (hardware frames included): a guest that
// abandons frames instead of returning through them (a boot ROM command, an
// .EXIT path) can therefore never grow the book without limit. The cap is far
// above any real nesting depth.
const FRAME_BOOK_CAP = 64;

// interruptFramePending — set by Bus/iopage poll() right before it hands a
// hardware interrupt (device IRQ or PIR) to trap(), consumed at trap() entry.
// trap() cannot tell a device interrupt from a synchronous trap otherwise:
// the host call for both is (vector, errorMask).
Object.defineProperty(CPU, "interruptFramePending", {
    value: 0, writable: true, enumerable: false, configurable: true
});

// === notifyCpuHalt() ===
// Purpose:
//   Single publication point for "the machine stopped on its own" — the HALT
//   instruction and the runaway trap-recursion guard. The core stays UI-agnostic:
//   it records WHY (and where) and hands a structured event to the injectable
//   slot. pdp11-app.js maps that to an operator-facing notice; the headless
//   test stack reads CPU.haltReason directly.
//
// Notes:
//   • WAIT is NOT a stop and must never come through here: an idle guest
//     (e.g. the XXDP monitor at its prompt) sits in STATE_WAIT, and a notice
//     per prompt would be noise.
//   • A HALT executed while CPU.stepActive is set is the panel STEP switch
//     doing its job; the event says so via `step`, so the UI can stay quiet.
function notifyCpuHalt(reason) {
    "use strict";
    CPU.haltReason = {
        reason: reason,
        pc: CPU.registerVal[7] & 0xffff,
        psw: readPSW() & 0xffff,
        step: CPU.stepActive ? true : false
    };
    if (typeof window !== "undefined" &&
        typeof window.__yapdpCpuHaltHook === "function") {
        window.__yapdpCpuHaltHook(CPU.haltReason);
    }
}

// Instruction logging stuff - useful ONLY in browser debugging mode!!
var log = {
    limit: 0, // Size of instruction log (0 is off)
    debugPC: 0, // PC for debugging - used for setting browser breakpoint when the PC reaches this value
    ring: [] // Data for instruction logging (for debugging)
};

// Debug routine to print the contents of the instruction log
function log_print() {
    "use strict";
    var R = ["r0", "r1", "r2", "r3", "r4", "r5", "sp", "pc"];

    function toOct(n, l) {
        var o = n.toString(8);
        return "0".repeat((typeof l !== "undefined" ? l : 6) - o.length) + o;
    }

    function opr(pc, i, a) { // Print an operand
        var r = i & 7;
        switch ((i >>> 3) & 7) {
            case 0: //      R       Register
                return R[r];
            case 1: //      (R)     Register Deferred
                return "(" + R[r] + ")";
            case 2: //      (R)+    Autoincrement
                if (r == 7 && typeof a !== "undefined") {
                    return "#" + a.toString(8);
                } else {
                    return "(" + R[r] + ")+";
                }
            case 3: //      @(R)+   Autoincremenet Deferred
                if (r == 7 && typeof a !== "undefined") {
                    return "@#" + a.toString(8);
                } else {
                    return "@(" + R[r] + ")+";
                }
            case 4: //      -(R)    Autodecrement
                return "-(" + R[r] + ")";
            case 5: //      @-(R)   Autodecrement Deferred
                return "@-" + R[r];
            case 6: //      x(R)    Index
                if (r == 7 && typeof a !== "undefined") {
                    return ((pc + a) & 0xffff).toString(8);
                } else {
                    return (typeof a !== "undefined" ? a.toString(8) : "x") + "(" + R[r] + ")";
                }
            case 7: //      @x(R)   Index Deferred
                if (r == 7 && typeof a !== "undefined") {
                    return "@" + ((pc + a) & 0xffff).toString(8);
                } else {
                    return "@" + (typeof a !== "undefined" ? a.toString(8) : "x") + "(" + R[r] + ")";
                }
        }
    }
    console.log("Flags    PC    Instruction");
    for (let i = 0; i < log.ring.length; i++) {
        let e = log.ring[i];
        let l = toOct(e[0]) + " " + toOct((e[1] - 2) & 0xffff) + "  " + toOct(e[2]) + "  " + e[3];
        switch (e[4]) { // Instruction format...
            case 1: // xxxxSS   Single operand
                l += " " + opr(e[1], e[2], e[5]);
                break;
            case 2: // xxSSDD   Double operand
                l += " " + opr(e[1], e[2] >>> 6, e[5]) + "," + opr(e[1], e[2], e[Math.max(5, e.length - 1)]);
                break;
            case 3: // xxxxNN   Branch
                l += " " + ((e[1] + ((e[2] & 0x80 ? e[2] | 0xff00 : e[2] & 0xff) << 1)) & 0xffff).toString(8);
                break;
            case 4: // xxxRNN   SOB with branch back
                l += " " + R[(e[2] >> 6) & 7] + "," + ((e[1] - ((e[2] & 0o77) << 1)) & 0xffff).toString(8);
                break;
            case 5: // xxxxxR   Register
                l += " " + R[(e[2] >> 6) & 7];
                break;
            case 6: // xxxRSS   Register plus operand
                l += " " + R[(e[2] >> 6) & 7] + "," + opr(e[1], e[2], e[5]);
                break;
            case 7: // xxxASS   Floating accumulator plus operand
                l += " ac" + ((e[2] >> 6) & 3) + "," + opr(e[1], e[2], e[5]);
                break;
            default:
                if (e[4] & 0x100) { // xxxNNN   Literal value in instruction - eg SPL, CC codes, Mark, etc
                    l += " " + (e[2] & (e[4] & 0xff)).toString(8);
                }
        }
        console.log(l);
    }
    return "";
}

// Adds PC word to current debug log entry - eg the x in 'MOV #x,R5'
function LOG_OPERAND(pcWord) {
    "use strict";
    if (log.limit) {
        log.ring[log.ring.length - 1].push(pcWord);
    }
}

// Add an intruction log debug entry
function LOG_INSTRUCTION(instruction, name, format) {
    "use strict";
    if (log.limit) { // Only do debug stuff if there is a log limit
        log.ring.push([readPSW(), CPU.registerVal[7], instruction, name, format]);
        while (log.ring.length > log.limit) {
            log.ring.shift();
        }
        if (CPU.registerVal[7] - 2 == log.debugPC) { // Set browser breakpoint here to stop at debug PC
            console.log(readPSW().toString(8) + " " + CPU.registerVal[7].toString(8) + " " + instruction.toString(8) + " " + name);
        }
    }
}

// setMMUmode() sets the new MMU CPU mode and associated page mask.

function setMMUmode(mmuMode) {
    "use strict";
	CPU.mmuPageMask = CPU.MMR3 & (mmuMode == 1 ? 2 : 4 - mmuMode) ? 0x3f : 0x37; // I/D mask
    CPU.mmuMode = mmuMode;
}

// === Processor Status Word (PSW) Handling ===
//
// • Purpose:
//   The PSW holds the processor’s current state: mode, register set, priority,
//   trace flag, and condition codes (N, Z, V, C).
//   It should always be updated via writePSW() so that changes are tracked
//   correctly (e.g. register set swaps, mode changes).
//
// • Performance Note:
//   For efficiency, condition codes may be stored outside the PSW.
//   – CPU.flagNZ, CPU.flagV, CPU.flagC hold temporary values when not NaN.
//   – When these flags are external, PSW bits N/Z/V/C are reconstructed
//     by readPSW().
//
// • Mode Mirroring:
//   CPU.mmuMode mirrors the current processor mode (bits 14–15 of PSW).
//   This is normally synchronized by writePSW(), except when instructions
//   explicitly cross modes (MFPD, MFPI, MTPD, MTPI, or trap()).
//
// • PSW Bit Layout:
//
//   Bit:  15   14   13   12   11–8   7   6   5   4   3   2   1   0
//         CM | PM | RS | Priority | T | N | Z | V | C
//
//   – CM (bits 15–14): Current mode
//       0 = Kernel, 1 = Supervisor, 2 = Illegal, 3 = User
//   – PM (bits 13–12): Previous mode
//   – RS (bit 11): Register set select
//   – Priority (bits 10–8): Interrupt priority level
//   – T (bit 7): Trace flag
//   – N/Z/V/C (bits 3–0): Condition codes

// Update Processor Status Word (PSW)

function writePSW(newPSW) {
    "use strict";
    // Register set change?
    if ((newPSW ^ CPU.PSW) & PSW_REGISTER_SET_BIT) {
        for (let i = 0; i <= 5; i++) {
            let temp = CPU.registerVal[i];
			CPU.registerVal[i] = CPU.registerAlt[i];
			CPU.registerAlt[i] = temp;
        }
    }
    // Update MMU mode
    setMMUmode(newPSW >>> 14);
    // Mode change?
    if ((newPSW ^ CPU.PSW) & PSW_MODE_BITS) {
        CPU.stackPointer[CPU.PSW >>> 14] = CPU.registerVal[6];
        CPU.registerVal[6] = CPU.stackPointer[newPSW >>> 14];
    }
    // Priority lowered?
    if ((newPSW & PSW_PRIORITY_MASK) < (CPU.PSW & PSW_PRIORITY_MASK)) {
        CPU.interruptRequested = 1;
    }
    // Apply PSW and reset flags
    CPU.PSW = newPSW & PSW_CLEAR_FLAGS_MASK;
    CPU.flagNZ = NaN;
    CPU.flagC = NaN;
}

// === Condition Code Tests ===
// These helpers check the current state of the condition codes.
// If flags are stored externally (flagNZ/flagV/flagC not NaN),
// use those values; otherwise fall back to PSW bits.

function testN() {
    "use strict";
    // Negative flag
    return isNaN(CPU.flagNZ)
        ? (CPU.PSW & PSW_FLAG_N)
        : (CPU.flagNZ & 0x8000);
}

function testZ() {
    "use strict";
    // Zero flag
    return isNaN(CPU.flagNZ)
        ? (CPU.PSW & PSW_FLAG_Z)
        : !(CPU.flagNZ & 0xffff);
}

function testV() {
    "use strict";
    // Overflow flag
    return isNaN(CPU.flagNZ)
        ? (CPU.PSW & PSW_FLAG_V)
        : (CPU.flagV & 0x8000);
}

function testC() {
    "use strict";
    // Carry flag
    return isNaN(CPU.flagC)
        ? (CPU.PSW & PSW_FLAG_C)
        : (CPU.flagC & 0x10000);
}

function testNxV() {
    "use strict";
    // N xor V (used in signed comparisons)
    return isNaN(CPU.flagNZ)
        ? (((CPU.PSW >>> 2) ^ CPU.PSW) & PSW_FLAG_V)
        : ((CPU.flagNZ ^ CPU.flagV) & 0x8000);
}

// === readPSW() ===
// Purpose:
//   Reconstructs the condition code flags (N, Z, V, C) into the Processor Status Word (CPU.PSW).
//   This is required because, for performance reasons, flags may be stored externally
//   in CPU.flagNZ, CPU.flagV, and CPU.flagC rather than directly in the PSW.
//
// Behavior:
//   • Negative (N) and Zero (Z):
//       - Derived from CPU.flagNZ.
//       - If the low 16 bits are zero → set Z.
//       - Otherwise, if the sign bit (0x8000) is set → set N.
//   • Overflow (V):
//       - Derived from CPU.flagV (bit 0x8000).
//   • Carry (C):
//       - If CPU.flagC is NaN → C is already inside PSW, preserve it.
//       - If CPU.flagC is external → merge it into PSW, then clear CPU.flagC.
//
// After merging:
//   • CPU.flagNZ and CPU.flagV are reset to NaN (flags now live inside PSW).
//   • If CPU.flagC was external, it is also reset to NaN.
//
// Return:
//   The updated CPU.PSW value with all condition codes correctly assembled.

function readPSW() {
    "use strict";
    if (!isNaN(CPU.flagNZ)) {
        let flags = 0;
        if (CPU.flagNZ & 0xffff) { // N/Z
            if (CPU.flagNZ & 0x8000) {
				flags = PSW_FLAG_N;
			}
        } else {
            flags = PSW_FLAG_Z;
        }
        if (CPU.flagV & 0x8000) { // V
			flags |= PSW_FLAG_V;
		}
        CPU.flagNZ = NaN; // NZV now inside PSW
		if (isNaN(CPU.flagC)) { // C
            CPU.PSW = (CPU.PSW & 0xfff1) | flags;
        } else {
			if (CPU.flagC & 0x10000) {
				flags |= PSW_FLAG_C;
			}
			CPU.flagC = NaN; // C now inside PSW
			CPU.PSW = (CPU.PSW & 0xfff0) | flags;
        }
    }
    return CPU.PSW;
}

// === Condition Code Helpers ===
// All condition setting logic is abstracted here, so instruction routines
// can call these helpers directly. This enables experimentation with
// alternate flag handling approaches without touching instruction code.

// Generic flag setter: apply mask/value directly to PSW
function setFlags(mask, value) {
    "use strict";
    mask &= 0xF;
    CPU.PSW = (readPSW() & ~mask) | (value & mask);
}

// --- Zero flag helpers ---
function setZero() {
    "use strict";
    // Set Z=1, clear N/V/C
    CPU.PSW = (CPU.PSW & 0xFFF0) | PSW_FLAG_Z;
    CPU.flagNZ = NaN; // NZV now inside PSW
    CPU.flagC  = NaN; // C now inside PSW
}

// --- Word operations ---
function setNZ(result) {
    "use strict";
    // Set N/Z, clear V, leave C unchanged
    CPU.flagNZ = result;
    CPU.flagV  = 0;
}

function setNZV(result, flagV) {
    "use strict";
    // Set N/Z/V, leave C unchanged
    CPU.flagNZ = result;
    CPU.flagV  = flagV;
}

function setNZC(result) {
    "use strict";
    // Set N/Z/C, clear V
    CPU.flagNZ = CPU.flagC = result;
    CPU.flagV  = 0;
}

function setNZVC(result, flagV) {
    "use strict";
    // Set N/Z/C/V
    CPU.flagNZ = CPU.flagC  = result;
    CPU.flagV  = flagV;
}

// --- Byte operations ---
function setByteNZ(result) {
    "use strict";
    // Set N/Z, clear V, leave C unchanged (byte)
    CPU.flagNZ = result << 8;
    CPU.flagV  = 0;
}

function setByteNZV(result, flagV) {
    "use strict";
    // Set N/Z/V, leave C unchanged (byte)
    CPU.flagNZ = result << 8;
    CPU.flagV  = flagV << 8;
}

function setByteNZC(result) {
    "use strict";
    // Set N/Z/C, clear V (byte)
    CPU.flagNZ = CPU.flagC  = result << 8;
    CPU.flagV  = 0;
}

function setByteNZVC(result, flagV) {
    "use strict";
    // Set N/Z/C/V (byte)
    CPU.flagNZ = CPU.flagC  = result << 8;
    CPU.flagV  = flagV << 8;
}


/**
 * trimFrameBook() — keep CPU.trapFrames bounded at FRAME_BOOK_CAP entries by
 * dropping the OLDEST records, whatever their marker. Hardware records must go
 * too: a guest that abandons interrupt frames leaves nothing else at the front
 * of the book, and evicting only synchronous (marker 0) records left the book
 * free to grow for the rest of the session. interruptDepth is derived state, so
 * it is recomputed from the markers that survive.
 *
 * Returns the number of records evicted.
 */
function trimFrameBook() {
    "use strict";
    const frames = CPU.trapFrames;
    const drop = frames.length - FRAME_BOOK_CAP;
    if (drop <= 0) return 0;
    frames.splice(0, drop);
    CPU.trapFrameSP.splice(0, drop);
    CPU.trapFramePhys.splice(0, drop);
    CPU.trapFrameVec.splice(0, drop);
    let depth = 0;
    for (let i = 0; i < frames.length; i++) {
        if (frames[i] === 1) depth++;
    }
    CPU.interruptDepth = depth;
    return drop;
}

// === trap() ===
// Purpose:
//   Handle all trap and abort conditions. A trap occurs when the CPU must
//   transfer control to a predefined vector in kernel D space (e.g. invalid
//   instruction, odd address, I/O attention).
//
// Behavior:
//   • Reads the trap vector from kernel D space.
//   • Updates CPU mode and PSW to reflect the new state.
//   • Pushes the old PSW and PC onto the new mode stack.
//   • Returns -1 to signal that a trap/abort has occurred, terminating the
//     current instruction.
//
// Special Handling:
//   • CPU.trapPSW records the first PSW value when a trap is invoked.
//     – Used to detect double traps.
//     – Special value -2 allows console operations to propagate an abort
//       without trapping to a new vector.
//   • If a double trap is detected in kernel mode, vector is forced to 4
//     (odd address trap) and CPU.CPU_Error is updated.
//
// Side Effects:
//   • Updates MMR1/MMR2 with trap information if MMR0 is not frozen.
//   • Forces MMU mode to kernel (mode 0) for vector fetch.
//   • On double trap, resets stack pointer (R6) to 4 (red zone).
//   • Sets CPU.displayPhysical and CPU.CPU_Error flags if errorMask is provided.
//
// Summary:
//   trap() centralizes all trap/abort logic, ensuring consistent handling of
//   PSW, PC, stack, and error flags across the emulator.


function trap(vector, errorMask) {
    "use strict";
    let newPC, newPSW, doubleTrap = 0;
    // A hardware interrupt (device IRQ / PIR) marks the frame it is about to
    // push; anything else reaching trap() is a synchronous exception and
    // pushes a frame that owns no interrupt level. Captured once at entry, so
    // a recursive trap() (failed frame push) cannot inherit the mark.
    let interruptFrame = CPU.interruptFramePending ? 1 : 0;
    CPU.interruptFramePending = 0;
    if (typeof window !== "undefined" && window.__trapTrace) {
        window.__trapTrace.depth++;
        if (window.__trapTrace.depth > 8 && window.__trapTrace.depth < 12) {
            window.__trapTrace.events.push({ n: window.__trapTrace.depth, v: vector, m: errorMask, pc: CPU.registerVal[7], t: Date.now() });
        }
    }
    if (CPU.trapPSW > -2) { // console mode doesn't actually do all the regular trap stuff
        if (CPU.trapPSW < 0) {
            if (typeof window !== "undefined" && window.__trapTrace) window.__trapTrace.depth = 0;
            CPU.trapDepth = 0; // Fresh trap sequence — reset recursion guard
            CPU.trapMask = 0; // No other traps unless we cause one here
            CPU.trapPSW = readPSW(); // Remember original PSW
        } else {
            if (CPU.mmuMode < 2) { // Kernel (0) or Supervisor (1) — double trap handling
                vector = 4;
                doubleTrap = 1;
            }
            // Runaway trap-recursion guard: a trap that fires while we are
            // already trapping (e.g. stack pointer corrupted by garbage code)
            // re-enters trap() through the failed frame push. Real PDP-11
            // hardware halts on an unrecoverable double trap instead of
            // recursing, so do the same here once the nesting gets deep.
            if ((CPU.trapDepth = (CPU.trapDepth || 0) + 1) > 8) {
                CPU.trapDepth = 0;
                CPU.runState = STATE_HALT;
                // Publish through the one stop-reporting choke point; the core
                // still knows nothing about who listens (pdp11-app.js wires it
                // to the operator notice).
                notifyCpuHalt("runaway-trap");
                return -1;
            }
        }
        //LOG_INSTRUCTION(vector, "-trap-", 0x1ff);
        if (!(CPU.MMR0 & 0xe000)) {
            CPU.MMR1 = 0xf6f6; // SP modified twice
            CPU.MMR2 = vector;
        }
        setMMUmode(0); // read from kernel D space (mode 0)
        if ((newPC = readWordByVirtual(vector | 0x10000)) >= 0) {
            if ((newPSW = readWordByVirtual(((vector + 2) & 0xffff) | 0x10000)) >= 0) {
                writePSW((newPSW & 0xcfff) | ((CPU.trapPSW >>> 2) & 0x3000)); // set new CPU.PSW with previous mode
                if (doubleTrap) {
                    CPU.CPU_Error |= 4; // Double trap treated as red zone error
                    CPU.registerVal[6] = 4; // Reset stack
                    CPU.mmuEnable = 0; // Disable MMU: real PDP-11/70 does this on double trap
                }
                if (pushWord(CPU.trapPSW, doubleTrap) >= 0 && pushWord(CPU.registerVal[7], doubleTrap) >= 0) {
                    // Capture before the PC register takes the handler entry
                    // address. SP now points at the return-PC word; the
                    // physical address of that write is left in
                    // displayPhysical by mapVirtualToPhysical.
                    const frameSP = CPU.registerVal[6];
                    const framePhys = CPU.displayPhysical;
                    CPU.registerVal[7] = newPC;
                    // One physical slot holds one return frame. A guest may
                    // abandon a frame and later let another interrupt reuse
                    // the same slot: the saved PSW/PC words of the old frame
                    // no longer exist, so it can never be returned through and
                    // must not keep answering hasInterruptHold() for its own
                    // vector. Identify the slot by the physical address of the
                    // return-PC word only — the CONTENT of the saved PC is
                    // never consulted. Retire the overwritten record before
                    // the new one is added, so the book keeps the invariant
                    // "one phys — one record" and RTI/RTT finds exactly one.
                    let droppedHardware = 0;
                    for (let i = CPU.trapFrames.length - 1; i >= 0; i--) {
                        if (CPU.trapFramePhys[i] !== framePhys) continue;
                        if (CPU.trapFrames[i] === 1) droppedHardware++;
                        CPU.trapFrames.splice(i, 1);
                        CPU.trapFrameSP.splice(i, 1);
                        CPU.trapFramePhys.splice(i, 1);
                        CPU.trapFrameVec.splice(i, 1);
                    }
                    if (droppedHardware) {
                        CPU.interruptDepth = Math.max(0, (CPU.interruptDepth || 0) - droppedHardware);
                    }
                    // Record the frame we just pushed. RTI/RTT removes the
                    // marker of the frame it actually leaves and only a
                    // hardware interrupt frame releases a level of
                    // interruptDepth (see the RTI/RTT case). Counting the
                    // interrupt in poll() was asymmetric: an EMT inside an ISR
                    // pushed a frame RTI could not tell apart from the ISR's
                    // own, so the nested handler's RTI zeroed the depth of the
                    // still-running ISR and released the held console byte too
                    // early. Entries that push NO frame (double-trap runaway
                    // halt, console trapPSW === -2) record nothing.
                    CPU.trapFrames.push(interruptFrame);
                    CPU.trapFrameSP.push(frameSP);
                    CPU.trapFramePhys.push(framePhys);
                    CPU.trapFrameVec.push(vector & 0xffff);
                    if (CPU.trapFrames.length > FRAME_BOOK_CAP) {
                        // The book is over its cap: trimFrameBook() drops the
                        // oldest records (hardware ones included) and
                        // recomputes the depth, so the new frame is already
                        // counted and must not be counted twice.
                        trimFrameBook();
                    } else if (interruptFrame) {
                        CPU.interruptDepth = (CPU.interruptDepth || 0) + 1;
                    }
                }
            }
        }
        CPU.trapPSW = -1; // reset flag that we have a trap within a trap
    }
    if (errorMask) { // Check if this trap sets any CPU error flags
        CPU.displayPhysical |= 0x400000; // All CPU error flags set ADRS ERR light
        CPU.CPU_Error |= errorMask & 0xfc;
    }
    return -1; // signal that a trap has occurred
}

/**
 * reconcileInterruptFrames() — drop the frame records the guest can never
 * return through and recompute interruptDepth from what is left.
 *
 * A record is dropped only when the physical address of its return-PC word
 * lies outside main memory: the frame can never be read back. The current SP
 * is deliberately NOT a liveness test. "SP above the frame" proves nothing —
 * the guest may have switched to ANOTHER kernel stack (a context switch)
 * whose frames sit elsewhere, while the frame on the first stack is still
 * open and its own RTI/RTT will pop it later. Dropping it there lost the
 * console hold and the input order. Nothing replaces that test: a record stays
 * LIVE — owning a hold for its own vector — until its own RTI/RTT pops it or
 * its words leave memory, whatever the relative placement of the stacks. Any
 * "this frame is above/below the current one, so the guest has switched"
 * heuristic is wrong in one direction or the other: a guest may switch to a
 * kernel stack placed ABOVE or BELOW the one it leaves, hand control back, and
 * return through both frames in either order.
 *
 * Liveness is positional — the address of the return-PC word trap() pushed.
 * The CONTENT of the word is never read: a handler that rewrites its own
 * saved PC, or a slot reused with a coincidentally equal value, must not
 * change the bookkeeping. This runs between instructions (the console feed
 * calls it before it decides to hold), so it never races a push or a pop.
 *
 * Returns the number of hardware frame records removed.
 */
function reconcileInterruptFrames() {
    "use strict";
    const frames = CPU.trapFrames;
    if (!frames || frames.length === 0) return 0;
    const span = CPU.trapFrameSP;
    const phys = CPU.trapFramePhys;
    const vecs = CPU.trapFrameVec;
    const maxPhys = CPU.memory ? CPU.memory.length * 2 : 0;
    let live = 0;
    let released = 0;
    for (let i = 0; i < frames.length; i++) {
        const p = phys[i];
        if (!(p >= 0 && p < maxPhys)) {
            // The return-PC word is outside main memory: the guest can never
            // read the frame back, so the record can go.
            if (frames[i] === 1) released++;
            continue;
        }
        if (live !== i) {
            frames[live] = frames[i];
            span[live] = span[i];
            phys[live] = phys[i];
            vecs[live] = vecs[i];
        }
        live++;
    }
    frames.length = live;
    span.length = live;
    phys.length = live;
    vecs.length = live;
    // Safety net against an unbounded book: the same cap trap() applies, the
    // oldest record first, whatever its marker.
    trimFrameBook();
    // The depth is derived state: one level per hardware frame recorded.
    let depth = 0;
    for (let i = 0; i < frames.length; i++) {
        if (frames[i] === 1) depth++;
    }
    CPU.interruptDepth = depth;
    return released;
}

// The console DL11 holds input while the guest is inside a handler that
// belongs to its own vector; it reaches the reconciler through the CPU object
// it already reads (machine.host.cpu). NON-ENUMERABLE like the other
// runtime-only state so captureCPU() does not try to persist a function.
Object.defineProperty(CPU, "reconcileInterruptFrames", {
    value: reconcileInterruptFrames, writable: true, enumerable: false, configurable: true
});

/**
 * hasInterruptHold(vector) — should the feed of the device at `vector` wait?
 *
 * True while a LIVE hardware frame of this device is on the stack: one entered
 * through the device's own receive or transmit vector (the two are adjacent).
 * A frame that belongs to another device or to the PIR line owns no hold. A
 * frame is live until its own RTI/RTT pops it or its return-PC word leaves
 * memory — which stack it sits on, and where that stack is, never matters. A
 * stub CPU without the frame book (unit tests that drive a device alone) falls
 * back to "any interrupt in progress".
 */
Object.defineProperty(CPU, "hasInterruptHold", {
    value: function (vector) {
        "use strict";
        const frames = CPU.trapFrames;
        if (!frames) return (CPU.interruptDepth || 0) > 0;
        reconcileInterruptFrames();
        const vec = vector & 0xffff;
        const txVec = (vec + 4) & 0xffff; // RX and TX vectors of one DL11
        for (let i = frames.length - 1; i >= 0; i--) {
            if (frames[i] !== 1) continue;
            const fv = CPU.trapFrameVec[i];
            if (fv === vec || fv === txVec) return true;
        }
        return false;
    },
    writable: true, enumerable: false, configurable: true
});

// === Physical Memory Access (22-bit addresses) ===

// Word access
function readWordByPhysical(address) {
    "use strict";
    return (address < IOBASE_UNIBUS)
        ? CPU.memory[address >>> 1]
        : iopage.access(address, -1, 0); // IO read (word)
}

function writeWordByPhysical(address, data) {
    "use strict";
    return (address < IOBASE_UNIBUS)
        ? (CPU.memory[address >>> 1] = data)
        : iopage.access(address, data, 0); // IO write (word)
}

// Byte access
function readByteByPhysical(address) {
    "use strict";
    if (address < IOBASE_UNIBUS) {
        const index = address >>> 1;
        // Odd address → high byte, even → low byte
        return (address & 1)
            ? (CPU.memory[index] >>> 8)
            : (CPU.memory[index] & 0xFF);
    }
    return iopage.access(address, -1, 1); // IO read (byte)
}

function writeByteByPhysical(address, data) {
    "use strict";
    if (address < IOBASE_UNIBUS) {
        const index = address >>> 1;
        if (address & 1) {
            // Odd address → update high byte
            return CPU.memory[index] = (data << 8) | (CPU.memory[index] & 0xFF);
        } else {
            // Even address → update low byte
            return CPU.memory[index] = (CPU.memory[index] & 0xFF00) | data;
        }
    }
    return iopage.access(address, data, 1); // IO write (byte)
}

// === mapVirtualToPhysical() ===
// Purpose:
//   Convert a 17‑bit virtual address (Instruction/Data space) into a 22‑bit physical address.
//   This implements the PDP‑11/70 memory management unit (MMU), including traps and aborts.
//
// Access Control:
//   • The MMU can be enabled separately for read and write (diagnostic mode).
//   • CPU.mmuEnable is compared against the accessMask (MMU_READ / MMU_WRITE).
//   • If no match → virtual address is treated as a simple 16‑bit physical address.
//     – Upper page maps into I/O space.
//     – Odd address checks are performed here.
//
// Address Spaces:
//   • CPU.mmuMode selects which mapping to use:
//       0 = Kernel, 1 = Supervisor, 2 = Illegal, 3 = User.
//   • Normally set via writePSW(), but certain instructions (MFPD, MFPI, MTPD, MTPI)
//     and trap() may override temporarily.
//
// PDP‑11/70 Specifics:
//   • Highest 18‑bit space (017000000 and above) maps directly to Unibus space.
//   • This reduces maximum memory size but allows software testing of the Unibus map.
//   • Some OSes misdetect memory size because high addresses wrap back into low memory.
//
// Traps & Errors:
//   • Odd address → Trap 4 (error 0x40).
//   • Non‑existent memory → Trap 4 (error 0x20).
//   • Unibus timeout → Trap 4 (error 0x10).
//   • MMU aborts and traps are logged via MMR0/MMR1/MMR2.
//   • Trap 250 is used for MMU traps (ADRS ERR light).
//
// Page Handling:
//   • Page number = (virtualAddress >>> 13) | (mmuMode << 4), masked by CPU.mmuPageMask.
//   • Physical address = (virtual offset + PAR[page] << 6).
//   • PDR[page] defines access control (read‑only, read‑write, traps).
//   • Page length checks enforce upward/downward expansion rules.
//   • A/W bits in PDR are set when pages are accessed or written.
//
// Summary:
//   This routine centralizes all MMU mapping logic, including:
//   – Virtual → physical translation
//   – Trap/abort detection
//   – Page access control and length enforcement
//   – PDP‑11/70 Unibus quirks


function mapVirtualToPhysical(virtualAddress, accessMask) {
    "use strict";
    var physicalAddress;
    CPU.displayAddress = virtualAddress; // Remember virtual address for display purposes
    if (!(accessMask & CPU.mmuEnable)) { // This access does not require the MMU
        physicalAddress = virtualAddress & 0xffff; // virtual address without MMU is 16 bit (no I/D)
        if (physicalAddress >= IOBASE_VIRT) {
            physicalAddress |= IOBASE_22BIT;
        } else { // no max_memory check in 16 bit mode
            if ((physicalAddress & 1) && !(accessMask & MMU_BYTE)) { // odd address check
                return trap(0o4, 0x40); // Trap 4 - 0x40 Odd address error
            }
        }
    } else { // This access is mapped by the MMU
        let errorMask = 0;
		let page = ((virtualAddress >>> 13) | (CPU.mmuMode << 4) ) & CPU.mmuPageMask; // Make address into page number
        let pdr = CPU.mmuPDR[page];
        physicalAddress = ((virtualAddress & 0x1fff) + (CPU.mmuPAR[page] << 6)) & 0x3fffff;
        if (!(CPU.MMR3 & 0x10)) { // 18 bit mapping needs extra trimming
            physicalAddress &= 0x3ffff;
            if (physicalAddress >= IOBASE_18BIT) {
                physicalAddress |= IOBASE_22BIT;
            }
        }
        if (physicalAddress < MAX_MEMORY) { // Ordinary memory space only needs an odd address check
            if ((physicalAddress & 1) && !(accessMask & MMU_BYTE)) {
                return trap(0o4, 0x40); // Trap 4 - 0x40 Odd address error
            }
            CPU.mmuLastPage = page;
        } else { // Higher addresses may require unibus mapping and a check if non-existent
            if (physicalAddress < IOBASE_22BIT) {
                if (physicalAddress >= IOBASE_UNIBUS) {
                    physicalAddress = mapUnibus(physicalAddress & 0x3ffff); // 18bit unibus space
                    if (physicalAddress >= MAX_MEMORY && physicalAddress < IOBASE_22BIT) {
                        return trap(0o4, 0x10); // Trap 4 - 0x10 Unibus time-out - KB11-EM does this after ABORT handling - KB11-CM before
                    }
                } else {
                    return trap(0o4, 0x20); // Trap 4 - 0x20 Non-existent main memory
                }
            }
            if (physicalAddress !== 0o17777572 || CPU.mmuMode) { // MMR0 is 017777572 and doesn't affect MMR0 bits
                CPU.mmuLastPage = page;
            }
        }
        switch (pdr & 0x7) { // Check the Access Control Field (ACF) - really a page type
            case 0:
            case 3:
            default:
                errorMask = 0x8000; // non-resident abort
                break;
            case 1: // read-only with trap
                errorMask = 0x1000; // MMU trap - then fall thru
            case 2: // read-only
                if (accessMask & MMU_WRITE) {
                    errorMask = 0x2000; // read-only abort
                }
                CPU.mmuPDR[page] |= 0x80; // Set A bit
                break;
            case 4: // read-write with read-write trap
                errorMask = 0x1000; // MMU trap - then fall thru
            case 5: // read-write with write trap
                if (accessMask & MMU_WRITE) {
                    errorMask = 0x1000; // MMU trap - then fall thru
                }
            case 6: // read-write
                if (accessMask & MMU_WRITE) {
                    CPU.mmuPDR[page] |= 0xc0; // Set A & W bits
                } else {
                    CPU.mmuPDR[page] |= 0x80; // Set A bit
                }
                break;
        }
        switch (pdr & 0x7f08) { // check page length
            case 0x7f00: // ignore full length upward page
            case 0x0008: // ignore full length downward page
                break;
            default:
                if (pdr & 0x8) { // page expands downwards
                    if (((virtualAddress << 2) & 0x7f00) < (pdr & 0x7f00)) {
                        errorMask |= 0x4000; // page length error abort
                    }
                } else { // page expand upwards
                    if (((virtualAddress << 2) & 0x7f00) > (pdr & 0x7f00)) {
                        errorMask |= 0x4000; // page length error abort
                    }
                }
        }
        // aborts and traps: log FIRST trap and MOST RECENT abort
        if (errorMask) {
            if (errorMask & 0xe000) {
                if (CPU.trapPSW >= 0) {
                    errorMask |= 0x80; // Instruction complete
                }
                if (!(CPU.MMR0 & 0xe000)) {
                    CPU.MMR0 |= errorMask | (CPU.mmuLastPage << 1);
                }
                return trap(0o250, 0x01); // Trap 250 - 0x00 MMU trap and Set ADRS ERR light 0x01
            }
            if (!(CPU.MMR0 & 0xf000)) {
                if (physicalAddress < 0o17772200 || physicalAddress > 0o17777677) { // 017772200 - 017777677
                    CPU.MMR0 |= 0x1000; // MMU trap flag
                    if (CPU.MMR0 & 0x0200) {
                        CPU.trapMask |= 2; // MMU trap
                    }
                }
            }
        }
    }
    return (CPU.displayPhysical = physicalAddress);
}

// === Virtual Word Access ===
// Translate a 17‑bit virtual address (Instruction/Data space) into a 22‑bit physical address.
// • If mapping fails (trap/abort), a negative value is returned.
// • Otherwise, the word is read/written via physical memory access.

function readWordByVirtual(virtualAddress) {
    "use strict";
    // Map virtual → physical with read access
    const physicalAddress = mapVirtualToPhysical(virtualAddress, MMU_WORD_READ);
    // Negative return indicates a trap/abort
    if (physicalAddress < 0) {
		return physicalAddress;
	}
    // Otherwise, fetch word from physical memory
    return readWordByPhysical(physicalAddress);
}

function writeWordByVirtual(virtualAddress, data) {
    "use strict";
    // Map virtual → physical with write access
    const physicalAddress = mapVirtualToPhysical(virtualAddress, MMU_WORD_WRITE);

    // Negative return indicates a trap/abort
    if (physicalAddress < 0) {
		return physicalAddress;
	}
    // Otherwise, write word to physical memory
    return writeWordByPhysical(physicalAddress, data);
}

// === stackCheck() ===
// Purpose:
//   Verify stack pointer limits in Kernel mode (mmuMode = 0).
//   PDP‑11 distinguishes between:
//     • Red zone: hard overflow → immediate trap/abort, instruction terminated.
//     • Yellow zone: warning overflow → trap after instruction completes.
//
// Behavior:
//   • Only applies in Kernel mode.
//   • Mask virtualAddress to 16 bits for stack pointer check.
//   • If SP is below stackLimit or near top of memory (>= 0xFFFE):
//       – If SP is far below limit (>= 32 words) or at top of memory:
//           → Reset SP to 4, trigger Trap 4 (error 0x04, red zone).
//       – Otherwise:
//           → Set trapMask bit 4 (yellow zone warning).
//
// Return:
//   • Returns the original virtualAddress if no red zone trap.
//   • Returns negative trap code if red zone triggered.

function stackCheck(virtualAddress) {
    "use strict";
    if (!CPU.mmuMode) { // Kernel mode only
        const checkAddress = virtualAddress & 0xFFFF;
        // Check against stack limit or top of memory
        if (checkAddress <= CPU.stackLimit || checkAddress >= 0xFFFE) {
            // Red zone: severe overflow
            if (checkAddress + 32 <= CPU.stackLimit || checkAddress >= 0xFFFE) {
                CPU.registerVal[6] = 4; // Reset SP
                return trap(0o4, 0x04); // Trap 4 – Red zone stack limit
            }
            // Yellow zone: warning trap after instruction completes
            CPU.trapMask |= 4;
        }
    }
    return virtualAddress;
}

// === Stack Operations ===
// pushWord(data, skipLimitCheck):
//   • Decrements SP by 2 (word push).
//   • Performs stack limit check unless skipLimitCheck is true.
//   • Writes word to virtual address.
//   • Returns negative trap code if abort occurs.
//
// popWord():
//   • Reads word at current SP.
//   • Increments SP by 2 if read succeeds.
//   • Returns word value or negative trap code if trap occurs.


function pushWord(data, skipLimitCheck) {
    "use strict";
    let virtualAddress = (CPU.registerVal[6] = (CPU.registerVal[6] + 0xfffe) & 0xffff) | 0x10000;
	// Update MMR1 to track register changes if MMR0 not frozen
    if (!(CPU.MMR0 & 0xe000)) {
        CPU.MMR1 = (CPU.MMR1 << 8) | 0xf6;
    }
	// Perform stack limit check unless explicitly skipped
    if (!skipLimitCheck) {
        if ((virtualAddress = stackCheck(virtualAddress)) < 0) {
            return virtualAddress;
        }
    }
    return writeWordByVirtual(virtualAddress, data);
}

function popWord() {
    "use strict";
	// Read word at current SP (Data space)
    let data = readWordByVirtual(CPU.registerVal[6] | 0x10000);
    // If read succeeded, increment SP by 2
    if (data >= 0) {
        CPU.registerVal[6] = (CPU.registerVal[6] + 2) & 0xFFFF;
    }
    return data;
}

// === getVirtualByMode() ===
// Purpose:
//   Convert a 6‑bit instruction operand (3 bits mode + 3 bits register)
//   into a 17‑bit virtual address (Instruction/Data space).
//
// Operand Encoding:
//   • The 17th bit marks Instruction (I) vs Data (D) space.
//   • Register 7 (PC) references Instruction space; all others reference Data space.
//
// Addressing Modes (octal):
//   0: R        → Illegal (no virtual address, trap)
//   1: (R)      → Direct register reference (I if R=7, else D)
//   2: (R)+     → Autoincrement (I if R=7, else D)
//   3: @(R)+    → Indirect autoincrement (address from I/D, operand from D)
//   4: -(R)     → Autodecrement (I if R=7, else D)
//   5: @-(R)    → Indirect autodecrement (address from I/D, operand from D)
//   6: x(R)     → Displacement (x from I, operand from D)
//   7: @x(R)    → Indirect displacement (x from I, address+operand from D)
//
// Stack Limit Checks:
//   • Kernel mode stack checks apply for modes 1, 2, 4, and 6.
//   • SP is never incremented/decremented by odd (byte) amounts.
//   • Immediate mode (PC)+ always increments by 2 regardless of operand length.
//
// Access Mode:
//   • accessMode encodes both access type and operand length.
//     – Flags: MMU_READ, MMU_WRITE
//     – Length: low 4 bits (1=byte, 2=word, 4/8=FPP double/quad word)
//   • Length is required for autoincrement/decrement calculations.
//   • MMU flags are only needed if actual operand access occurs.
//
// Side Effects:
//   • CPU.MMR1 updated to track register increments/decrements.
//     – Allows OS to back out changes if a page fault occurs.
//   • PC increments by 2 when fetching displacement/immediate values.
//   • Trap() invoked for illegal modes or stack limit violations.
//
// Return:
//   • A 17‑bit virtual address (with I/D bit set).
//   • Negative value if a trap/abort occurred.

// === Constants for readability ===
const WORD_DECREMENT   = 0xFFFE;   // -2 in 16-bit wraparound
const DATA_SPACE_BIT   = 0x10000;  // I/D space selector (bit 16)
const WORD_MASK        = 0xFFFF;   // 16-bit mask

function getVirtualByMode(addressMode, accessMode) {
    "use strict";
    let virtualAddress, autoIncrement, reg = addressMode & 7;
    switch ((addressMode >>> 3) & 7) {
        case 0: // Mode 0: R Registers don't have a virtual address so trap!
            return trap(0o4, 0x00); // Trap 4 - 0x00 Illegal addressing mode
        case 1: // Mode 1: (R)
            switch (reg) {
                case 6: // (SP)
                    virtualAddress = CPU.registerVal[reg] | DATA_SPACE_BIT; // D space
                    if (accessMode & MMU_WRITE) {
                        virtualAddress = stackCheck(virtualAddress);
                        if (virtualAddress < 0) {
                            return virtualAddress;
                        }
                    }
                    break;
                case 7: // (PC)
                    virtualAddress = CPU.registerVal[reg]; // I space
                    break;
                default: // (Rx)
                    virtualAddress = CPU.registerVal[reg] | DATA_SPACE_BIT; // D space
            }
            return virtualAddress;
        case 2: // Mode 2: (R)+ including immediate operand #x
            switch (reg) {
                case 6: // (SP)+
                    autoIncrement = (accessMode + 1) & MMU_LENGTH_EVEN;
                    virtualAddress = CPU.registerVal[reg] | DATA_SPACE_BIT; // D space
                    if (accessMode & MMU_WRITE) {
                        virtualAddress = stackCheck(virtualAddress);
                        if (virtualAddress < 0) {
                            return virtualAddress;
                        }
                    }
                    break;
                case 7: // (PC)+ aka #d
                    autoIncrement = 2;
                    virtualAddress = CPU.registerVal[reg]; // I space
                    break;
                default: // (Rx)+
                    autoIncrement = accessMode & MMU_LENGTH_MASK;
                    virtualAddress = CPU.registerVal[reg] | DATA_SPACE_BIT; // D space
            }
            break;
        case 3: // Mode 3: @(R)+
            virtualAddress = readWordByVirtual(
                reg === 7 ? CPU.registerVal[7] : (CPU.registerVal[reg] | DATA_SPACE_BIT)
            );
            if (virtualAddress < 0) {
                return virtualAddress;
            }
            autoIncrement = 2;
            virtualAddress |= DATA_SPACE_BIT; // D space
            break;
        case 4: // Mode 4: -(R)
            switch (reg) {
                case 6: // -(SP)
                    autoIncrement = 0x10000 - ((accessMode + 1) & MMU_LENGTH_EVEN);
                    virtualAddress = (CPU.registerVal[6] + autoIncrement) | DATA_SPACE_BIT; // D space
                    if (accessMode & MMU_WRITE) {
                        virtualAddress = stackCheck(virtualAddress);
                        if (virtualAddress < 0) {
                            return virtualAddress;
                        }
                    }
                    break;
                case 7: // -(PC)
                    autoIncrement = WORD_DECREMENT;
                    virtualAddress = (CPU.registerVal[7] + autoIncrement) & WORD_MASK; // I space
                    break;
                default: // -(Rx)
                    autoIncrement = 0x10000 - (accessMode & MMU_LENGTH_MASK);
                    virtualAddress = (CPU.registerVal[reg] + autoIncrement) | DATA_SPACE_BIT; // D space
            }
            break;
        case 5: // Mode 5: @-(R)
            autoIncrement = WORD_DECREMENT;
            virtualAddress = (CPU.registerVal[reg] + autoIncrement) | DATA_SPACE_BIT; // D space
            virtualAddress = readWordByVirtual(reg === 7 ? (virtualAddress & WORD_MASK) : virtualAddress);
            if (virtualAddress < 0) {
                return virtualAddress;
            }
            virtualAddress |= DATA_SPACE_BIT; // D space
            break;
        case 6: // Mode 6: d(R)
            virtualAddress = readWordByVirtual(CPU.registerVal[7]); // I space
            if (virtualAddress < 0) {
                return virtualAddress;
            }
            CPU.registerVal[7] = (CPU.registerVal[7] + 2) & WORD_MASK;
            virtualAddress = (CPU.registerVal[reg] + virtualAddress) | DATA_SPACE_BIT; // D space
            if (reg === 6 && (accessMode & MMU_WRITE)) {
                virtualAddress = stackCheck(virtualAddress);
                if (virtualAddress < 0) {
                    return virtualAddress;
                }
            }
            return virtualAddress;
        case 7: // Mode 7: @d(R)
            virtualAddress = readWordByVirtual(CPU.registerVal[7]); // I space
            if (virtualAddress < 0) {
                return virtualAddress;
            }
            CPU.registerVal[7] = (CPU.registerVal[7] + 2) & WORD_MASK;
            virtualAddress = readWordByVirtual((CPU.registerVal[reg] + virtualAddress) | DATA_SPACE_BIT);
            if (virtualAddress < 0) {
                return virtualAddress;
            }
            return virtualAddress | DATA_SPACE_BIT; // @d(R) D space
    }
    CPU.registerVal[reg] = (CPU.registerVal[reg] + autoIncrement) & WORD_MASK;
    if (!(CPU.MMR0 & 0xe000)) {
        CPU.MMR1 = (((CPU.MMR1 << 5) | (autoIncrement & 0x1f)) << 3) | reg;
    }
    return virtualAddress;
}


// === mapPhysicalByMode() ===
// Purpose:
//   Convert a 6‑bit instruction operand (mode + register) into a 17‑bit virtual
//   address, then translate that into a 22‑bit physical address.
//
// Behavior:
//   • Calls getVirtualByMode() to decode the operand into a virtual address.
//   • If getVirtualByMode() returns < 0 → a trap/abort occurred, propagate that value.
//   • Otherwise, pass the virtual address to mapVirtualToPhysical() for MMU translation.
//
// Notes:
//   • Attempting to obtain a physical address for a register operand is illegal
//     and will trigger a trap in getVirtualByMode().
//   • accessMode encodes both access type (MMU_READ/MMU_WRITE) and operand length.
//
// Return:
//   • 22‑bit physical address if successful.
//   • Negative trap code if an error/abort occurred.

function mapPhysicalByMode(addressMode, accessMode) {
    "use strict";
    // Decode operand → virtual address
    const virtualAddress = getVirtualByMode(addressMode, accessMode);
    // Trap/abort: propagate negative return
    if (virtualAddress < 0) {
		return virtualAddress;
	}
    // Translate virtual → physical
    return mapVirtualToPhysical(virtualAddress, accessMode);
}

// === Operand Access Helpers (by addressing mode) ===
//
// Purpose:
//   These functions abstract the details of fetching or storing operands
//   based on the 6‑bit instruction addressing mode field. They handle both
//   register and memory references, including MMU translation and trap checks.
//
// Functions:
//   • readWordByMode(mode)      → Fetch a word operand.
//   • writeWordByMode(mode,val) → Store a word operand.
//   • modifyWordByMode(mode)    → Fetch a word operand for read‑modify‑write.
//   • modifyWord(val)           → Complete the write‑back for modify cycle.
//   • readByteByMode(mode)      → Fetch a byte operand.
//   • writeByteByMode(mode,val) → Store a byte operand.
//   • modifyByteByMode(mode)    → Fetch a byte operand for read‑modify‑write.
//   • modifyByte(val)           → Complete the write‑back for modify cycle.
//
// Behavior:
//   • If mode specifies a register (addressMode & 0o70 == 0):
//       – Operands are taken directly from CPU.registerVal.
//   • Otherwise:
//       – mapPhysicalByMode() is used to translate the operand into a physical address.
//       – read/write functions then access memory via physical address helpers.
//   • modify* functions remember the last register or physical address accessed,
//     so the second call can update the same location.
//
// Error Handling:
//   • Any negative return value indicates a trap/abort (e.g. illegal mode,
//     non‑existent memory, odd address).
//   • Instruction execution should terminate immediately if a trap is returned.
//
// Notes:
//   • These helpers centralize operand access logic, so instruction routines
//     don’t need to duplicate MMU, trap, or register handling.
//   • Byte vs word access is fully supported, with correct masking and sign extension.
//   • Read‑modify‑write cycles are split into two calls to allow computation
//     between fetch and store.

function readWordByMode(addressMode) {
    "use strict";
    if (!(addressMode & 0o70)) { // Register mode → direct value
        return CPU.registerVal[addressMode & 7];
    } else {
        const physicalAddress = mapPhysicalByMode(addressMode, MMU_WORD_READ);
        if (physicalAddress < 0) {
			return physicalAddress;
		}
        return readWordByPhysical(physicalAddress);
        //if ((addressMode & 0o77) == 0o27) { LOG_OPERAND(data); }
    }
}

function writeWordByMode(addressMode, data) {
    "use strict";
    if (!(addressMode & 0o70)) { // Register mode → direct write
        CPU.registerVal[addressMode & 7] = data & 0xFFFF;
        return CPU.registerVal[addressMode & 7];
    } else {
        const physicalAddress = mapPhysicalByMode(addressMode, MMU_WORD_WRITE);
        if (physicalAddress < 0) {
			return physicalAddress;
		}
        return writeWordByPhysical(physicalAddress, data & 0xFFFF);
    }
}

function modifyWordByMode(addressMode) {
    "use strict";
    if (!(addressMode & 0o70)) { // Register mode → remember register
        CPU.modifyRegister = addressMode & 7;
        return CPU.registerVal[CPU.modifyRegister];
    } else {
        const physicalAddress = mapPhysicalByMode(addressMode, MMU_WORD_MODIFY);
        if (physicalAddress < 0) {
			return physicalAddress;
		}
        CPU.modifyRegister = -1;              // Mark physical access
        CPU.modifyAddress = physicalAddress;  // Remember address
        return readWordByPhysical(physicalAddress);
    }
}

function modifyWord(data) {
    "use strict";
    if (CPU.modifyRegister >= 0) { // Register modify
        CPU.registerVal[CPU.modifyRegister] = data & 0xFFFF;
        return CPU.registerVal[CPU.modifyRegister];
    } else { // Physical modify
        return writeWordByPhysical(CPU.modifyAddress, data & 0xFFFF);
    }
}

function readByteByMode(addressMode) {
    "use strict";
    if (!(addressMode & 0o70)) { // Register mode → direct value
        return CPU.registerVal[addressMode & 7] & 0xFF;
    } else {
        const physicalAddress = mapPhysicalByMode(addressMode, MMU_BYTE_READ);
        if (physicalAddress < 0) {
			return physicalAddress;
		}
        return readByteByPhysical(physicalAddress);
        //if ((addressMode & 0o77) == 0o27) { LOG_OPERAND(data); }
    }
}

function writeByteByMode(addressMode, data) {
    "use strict";
    if (!(addressMode & 0o70)) { // Register mode → direct write
        const reg = addressMode & 7;
        CPU.registerVal[reg] = (CPU.registerVal[reg] & 0xFF00) | (data & 0xFF);
        return CPU.registerVal[reg];
    } else {
        const physicalAddress = mapPhysicalByMode(addressMode, MMU_BYTE_WRITE);
        if (physicalAddress < 0) {
			return physicalAddress;
		}
        return writeByteByPhysical(physicalAddress, data & 0xFF);
    }
}

function modifyByteByMode(addressMode) {
    "use strict";
    if (!(addressMode & 0o70)) { // Register mode → remember register
        CPU.modifyRegister = addressMode & 7;
        return CPU.registerVal[CPU.modifyRegister] & 0xFF;
    } else {
        const physicalAddress = mapPhysicalByMode(addressMode, MMU_BYTE_MODIFY);
        if (physicalAddress < 0) {
			return physicalAddress;
		}
        CPU.modifyRegister = -1;              // Mark physical access
        CPU.modifyAddress = physicalAddress;  // Remember address
        return readByteByPhysical(physicalAddress);
    }
}

function modifyByte(data) {
    "use strict";
    if (CPU.modifyRegister >= 0) { // Register modify
        CPU.registerVal[CPU.modifyRegister] =
            (CPU.registerVal[CPU.modifyRegister] & 0xFF00) | (data & 0xFF);
        return CPU.registerVal[CPU.modifyRegister];
    } else { // Physical modify
        return writeByteByPhysical(CPU.modifyAddress, data & 0xFF);
    }
}

// === branch() ===
// Purpose:
//   Apply an 8‑bit signed branch offset to the Program Counter (PC = R7).
//
// Behavior:
//   • The offset is taken from the low 8 bits of the instruction.
//   • If bit 7 (0x80) is set, the offset is sign‑extended (negative branch).
//   • Offset is multiplied by 2 (word addressing).
//   • Result is added to the current PC and masked to 16 bits.

function branch(instruction) {
    "use strict";
    CPU.registerVal[7] = (CPU.registerVal[7] + ((instruction & 0x80 ? instruction | 0xff00 : instruction & 0xff) << 1)) & 0xffff;
}

// === Operand Access Patterns ===
//
// Purpose:
//   Explain how instruction operands are accessed via ByMode helpers,
//   how traps/aborts are signaled, and how condition codes are managed.
//
// --- Read Operations ---
// • Use readWordByMode() or readByteByMode().
// • Return value >= 0 → operand fetched successfully.
// • Return value < 0 → trap/abort occurred, instruction must terminate.
//
// Example:
//   const src = readWordByMode(instruction >>> 6);
//   if (src >= 0) {
//       // use src
//   }
//
// --- Write Operations ---
// • Use writeWordByMode() or writeByteByMode().
// • Return value >= 0 → write succeeded.
// • Return value < 0 → failure (non‑existent memory, page fault, device error).
//
// Example:
//   if (writeWordByMode(instruction, data) >= 0) {
//       // continue instruction
//   }
//
// --- Read‑Modify‑Write Cycle ---
// • Two‑step process: fetch with modify*ByMode(), then update with modify*().
// • First call remembers register/physical address.
// • Second call writes back the updated value.
// • Any negative return → trap/abort.
//
// Example:
//   const dst = modifyByteByMode(instruction);
//   if (dst >= 0) {
//       const result = someComputation(dst);
//       if (modifyByte(result) >= 0) {
//           // continue processing
//       }
//   }
//
// --- Address‑Only Instructions ---
// • Some instructions (JMP, JSR, MTPx) require the operand address, not the value.
// • Use getVirtualByMode() with operand length specified.
// • No MMU_READ/MMU_WRITE flags needed.
//
// Example:
//   const vAddr = getVirtualByMode(instruction, MMU_WORD);
//   if (vAddr >= 0) {
//       // use address
//   }
//
// --- Condition Codes ---
// • Flags (N, Z, V, C) stored outside PSW for performance.
// • Use readPSW() to reassemble into PSW.
// • Always update PSW via writePSW() to track register set, mode, priority.
// • Helpers like setNZVC() and testC() abstract flag logic.
//
// --- Traps & Aborts ---
// • All traps go through trap().
// • trap() returns -1, propagated upward to terminate current instruction.
//
// --- Instruction Execution ---
// • pdp11Processor() executes instructions in batches.
// • JavaScript requires periodic yielding to allow timers, screen updates, etc.


// Return the machine's monotonic clock. Hosts expose the same clock used by
// device deadlines; the fallback keeps standalone/legacy CPU harnesses working.
function pdp11MonotonicNow() {
    if (typeof iopage !== "undefined" && iopage &&
        typeof iopage.now === "function") {
        return iopage.now();
    }
    if (typeof performance !== "undefined" && performance &&
        typeof performance.now === "function") {
        return performance.now();
    }
    return Date.now();
}

// Tracks the guest-visible RESET interval using a monotonic clock. Host pause
// freezes the remaining duration; completion is observed by the CPU scheduler.
function createResetDelayController(nowFn) {
    const clock = (typeof nowFn === "function") ? nowFn : function () {
        return (typeof performance !== "undefined" && performance &&
            typeof performance.now === "function")
            ? performance.now() : Date.now();
    };
    let deadline = null;
    let remaining = 0;
    let paused = false;

    function start(durationMs) {
        remaining = Math.max(0, Number(durationMs) || 0);
        deadline = paused ? null : clock() + remaining;
    }

    function pause() {
        if (paused) return;
        paused = true;
        if (deadline !== null) {
            remaining = Math.max(0, deadline - clock());
            deadline = null;
        }
    }

    function resume() {
        if (!paused) return;
        paused = false;
        if (remaining > 0) deadline = clock() + remaining;
    }

    function clear() {
        deadline = null;
        remaining = 0;
    }

    function isDue() {
        return !paused && deadline !== null && clock() >= deadline;
    }

    function getRemainingMs() {
        return deadline === null ? remaining : Math.max(0, deadline - clock());
    }

    return { start, pause, resume, clear, isDue, getRemainingMs };
}

var resetDelayController = createResetDelayController();

// The host scheduler owns only the pending wake-up handle. The CPU loop
// remains here and is invoked synchronously by the injected host callback.
// Keep the inline fallback for legacy harnesses that load pdp11.js alone.
var pdp11ProcessorTimer = null;
var pdp11HostScheduler = (typeof window !== "undefined" &&
    window.yapdpCore && typeof window.yapdpCore.createHostScheduler === "function")
    ? window.yapdpCore.createHostScheduler({
        setTimeout: function (fn, delay) { return setTimeout(fn, delay); },
        clearTimeout: function (handle) { clearTimeout(handle); },
        isPaused: function () {
            return typeof EmulationControl !== "undefined" && EmulationControl.isPaused();
        },
        onWake: function () { pdp11Processor(); }
    })
    : null;

function schedulePdp11Processor(delay) {
    if (pdp11HostScheduler) {
        pdp11HostScheduler.schedule(delay);
        return;
    }
    if (typeof EmulationControl !== "undefined" && EmulationControl.isPaused()) return;
    if (pdp11ProcessorTimer !== null) return;
    pdp11ProcessorTimer = setTimeout(function () {
        pdp11ProcessorTimer = null;
        pdp11Processor();
    }, delay);
}

function cancelPdp11Processor() {
    if (pdp11HostScheduler) {
        pdp11HostScheduler.cancel();
        return;
    }
    if (pdp11ProcessorTimer !== null) {
        clearTimeout(pdp11ProcessorTimer);
        pdp11ProcessorTimer = null;
    }
}

function pdp11Processor() {
    "use strict";
    if (typeof EmulationControl !== "undefined" && EmulationControl.isPaused()) return;

    // Apply guest RESET completion only from the CPU scheduler's safe point.
    if (CPU.runState === STATE_RESET && resetDelayController.isDue()) {
        resetDelayController.clear();
        CPU.runState = STATE_RUN;
    }

    let dst, instruction, src, reg, result, virtualAddress;
    let loopTime, loopCount;

    // Arm/disarm the STEP marker for this batch: STATE_STEP runs one
    // instruction and leaves the CPU halted by design (see notifyCpuHalt).
    CPU.stepActive = (CPU.runState === STATE_STEP) ? 1 : 0;
    // Resuming clears the "last stop" record, whichever control did it
    // (panel CONT/START, boot, state restore) — no caller has to remember.
    if (CPU.runState === STATE_RUN && CPU.haltReason) CPU.haltReason = null;

    // Deliver due device deadlines (shared queue) before the state switch, so
    // a deadline that matures while the CPU waits or halts can still wake it
    // (the loop re-arms every 4 ms in every state). Adapters without the
    // method — older test builds — are tolerated, and an empty queue costs
    // one length check.
    if (typeof iopage !== 'undefined' && typeof iopage.processPendingTimers === 'function') {
        iopage.processPendingTimers();
    }

    // Async disk I/O completions must also make progress while the guest is
    // waiting. Dispatch them here, in the CPU scheduler context and after
    // device deadlines, but do not run queued guest callbacks in HALT/RESET.
    // A controller completion may change WAIT to RUN; the same pass then
    // enters the normal instruction loop below.
    if (CPU.runState === STATE_WAIT &&
        typeof iopage !== 'undefined' &&
        typeof iopage.processPendingCallbacks === 'function') {
        iopage.processPendingCallbacks();
    }

    switch (CPU.runState) {
        case STATE_STEP:
            CPU.runState = STATE_HALT; // fall through to execute one instruction then halt
        case STATE_RUN:
            loopTime = pdp11MonotonicNow() + 12;
            loopCount = 2000;
            dst = 0;
            do {
                // Process pending diskIO callbacks (from async fetch completion).
                // Guard against the machine layer not being loaded yet (e.g. slow/async
                // script loading) so the CPU loop never throws a ReferenceError.
                if (typeof iopage !== 'undefined') {
                    iopage.processPendingCallbacks();
                }
                // Deliver due device deadlines once per instruction — ~1 ms
                // granularity inside the batch loop, independent of the batch
                // size. Same guard: the adapter may lack the method.
                if (typeof iopage !== 'undefined' && typeof iopage.processPendingTimers === 'function') {
                    iopage.processPendingTimers();
                }
                // check if an interrupt has been requested - with a one instruction delay after SPL (!)
                if (CPU.interruptRequested) {
                    if (!(--CPU.interruptRequested)) {
                        iopage.poll();
                    }
                }
                // Check if previous instruction has outstanding post instruction traps
                if (CPU.trapMask) {
                    if (CPU.trapMask & 2) { // MMU trap 250 has priority..
                        trap(0o250, 0x01); // Trap 250 - 0x00 MMU trap and Set ADRS ERR light 0x01
                    } else {
                        if (CPU.trapMask & 4) { // then yellow zone..
                            trap(0o4, 0x08); // Trap 4 - 0x08 Yellow zone stack limit
                        } else {
                            if (CPU.trapMask & 8) {
                                trap(0o244, 0x00); // Trap 244 - 0x00 FPP floating point exception
                            } else {
                                if (CPU.trapMask & 0x10) { // same bit as T bit trap in PSW
                                    trap(0o14, 0x00); // Trap 14 - 0x00 T-bit trap
                                }
                            }
                        }
                    }
                }
                // At start of instruction cycle set MMR state unless it is frozen
                if (!(CPU.MMR0 & 0xe000)) {
                    CPU.MMR1 = 0;
                    CPU.MMR2 = CPU.registerVal[7];
                }
                // Remember if T-bit trap required at the end of this instruction
                CPU.trapMask = CPU.PSW & 0x10;
                if ((instruction = readWordByVirtual(CPU.registerVal[7])) >= 0) {
                    //if (CPU.registerVal[7] == 0o30214) { // DDEEBBUUGG
                    //  console.log("@" + CPU.registerVal[7].toString(8) + ": " + instruction.toString(8) + " r0: " + CPU.registerVal[0].toString(8) + " r4: " + CPU.registerVal[4].toString(8) + " psw: " + readPSW().toString(8));
                    //}
                    if (typeof window !== "undefined" && window.__tracePC) {
                        const tpc = window.__tracePC;
                        const tpcPc = CPU.registerVal[7];
                        for (let ti = 0; ti < tpc.length; ti++) {
                            if (tpcPc >= tpc[ti][0] && tpcPc <= tpc[ti][1]) {
                                console.log("TRACE " + tpcPc.toString(8) + ": " + instruction.toString(8) +
                                    " r0=" + CPU.registerVal[0].toString(8) + " r1=" + CPU.registerVal[1].toString(8) +
                                    " r2=" + CPU.registerVal[2].toString(8) + " r3=" + CPU.registerVal[3].toString(8) +
                                    " r4=" + CPU.registerVal[4].toString(8) + " r5=" + CPU.registerVal[5].toString(8) +
                                    " sp=" + CPU.registerVal[6].toString(8) + " psw=" + readPSW().toString(8));
                                break;
                            }
                        }
                    }
                    CPU.registerVal[7] = (CPU.registerVal[7] + 2) & 0xffff;
                    switch (instruction >>> 12) { // xxSSDD Mostly double operand instructions
                        case 0: // 00xxxx mixed group
                            switch (instruction >>> 8) { // 00xxxx 8 bit instructions first (branch & JSR)
                                case 0: // 000xXX Misc zero group
                                    switch (instruction >>> 6) { // 000xDD group (4 case full decode)
                                        case 0: // 0000xx group
                                            switch (instruction) { // 0000xx no operands
                                                case 0: // HALT 000000
                                                    //LOG_INSTRUCTION(instruction, "halt", 0);
                                                    if (CPU.mmuMode) {
                                                        trap(0o4, 0x80); // Trap 4 - 0x80 Illegal halt
                                                    } else {
                                                        CPU.runState = STATE_HALT; // halt
                                                        // console.log stays: the developer channel. The operator
                                                        // channel is the published event below.
                                                        console.log("HALT at " + CPU.registerVal[7].toString(8) + " PSW: " + readPSW().toString(8));
                                                        notifyCpuHalt("halt-instruction");
                                                    }
                                                    break;
                                                case 1: // WAIT 000001
                                                    //LOG_INSTRUCTION(instruction, "wait", 0);
                                                    if (!iopage.poll()) {
                                                        if (CPU.runState !== STATE_HALT) { // Halt means we are instruction stepping
                                                            CPU.runState = STATE_WAIT; // WAIT; // Go to wait state and exit loop
                                                        }
                                                    }
                                                    break;
                                                case 3: // BPT  000003
                                                    //LOG_INSTRUCTION(instruction, "bpt", 0);
                                                    trap(0o14, 0x00); // Trap 14 - 0x00 BPT Instruction
                                                    break;
                                                case 4: // IOT  000004
                                                    //LOG_INSTRUCTION(instruction, "iot", 0);
                                                    trap(0o20, 0x00); // Trap 20 - 0x00 IOT instruction
                                                    break;
                                                case 5: // RESET 000005
                                                    //LOG_INSTRUCTION(instruction, "reset", 0);
                                                    if (!CPU.mmuMode) {
                                                        iopage.reset();
                                                        if (CPU.runState !== STATE_HALT) { // halt means instruction stepping
                                                            CPU.runState = STATE_RESET; // enter reset state for 60ms
                                                            resetDelayController.start(60);
                                                        }
                                                    }
                                                    break;
                                                case 2: // RTI 000002
                                                case 6: // RTT 000006
                                                    //LOG_INSTRUCTION(instruction, "rtt", 0);
                                                    // Read BOTH words of the return frame before
                                                    // touching the frame bookkeeping: popWord()
                                                    // itself may take a synchronous trap (MMU
                                                    // fault, non-existent memory, odd address), and
                                                    // trap() has then already pushed its own frame
                                                    // on top of this one. The RTI is aborted, so
                                                    // this frame was NOT left and its record must
                                                    // survive (see the address match below).
                                                    {
                                                    const entrySP = CPU.registerVal[6] & 0xffff;
                                                    if ((dst = popWord()) >= 0) { // new PC
                                                        // Physical address of the return-PC word
                                                        // just read — the frame's positional key.
                                                        const retPhys = CPU.displayPhysical;
                                                        if ((result = popWord()) >= 0) { // get new PSW
                                                            // Both words left the stack: this return
                                                            // really leaves a frame. Find it by
                                                            // ADDRESS (youngest match first), never by
                                                            // content — a handler may rewrite its own
                                                            // saved PC and a reused slot may hold a
                                                            // coincidentally equal value. The SP the
                                                            // RTI started from is the secondary key for
                                                            // a frame whose first word was read through
                                                            // a different mapping. Only kernel mode
                                                            // matches: trap() always enters the kernel
                                                            // stack bank, so an RTI in user/super must
                                                            // not disturb the kernel's book.
                                                            if (CPU.mmuMode === 0) {
                                                                const frames = CPU.trapFrames;
                                                                const spans = CPU.trapFrameSP;
                                                                const phys = CPU.trapFramePhys;
                                                                const vecs = CPU.trapFrameVec;
                                                                let hit = -1;
                                                                for (let i = frames.length - 1; i >= 0; i--) {
                                                                    if (phys[i] === retPhys) { hit = i; break; }
                                                                }
                                                                if (hit < 0) {
                                                                    for (let i = frames.length - 1; i >= 0; i--) {
                                                                        if (spans[i] === entrySP) { hit = i; break; }
                                                                    }
                                                                }
                                                                if (hit >= 0) {
                                                                    // Remove ONLY the record of the frame
                                                                    // this RTI actually left. A younger
                                                                    // record is not necessarily dead: the
                                                                    // guest may have taken it on ANOTHER
                                                                    // kernel stack and handed control back,
                                                                    // and its own RTI/RTT will remove it
                                                                    // later. Dropping younger records by
                                                                    // "they sit above the returned frame"
                                                                    // broke exactly that case whenever the
                                                                    // other stack lay elsewhere in memory.
                                                                    frames.splice(hit, 1);
                                                                    spans.splice(hit, 1);
                                                                    phys.splice(hit, 1);
                                                                    vecs.splice(hit, 1);
                                                                    // The depth follows the records left,
                                                                    // so a frame-less RTI (restored state,
                                                                    // abnormal return) changes nothing.
                                                                    let depth = 0;
                                                                    for (let i = 0; i < frames.length; i++) {
                                                                        if (frames[i] === 1) depth++;
                                                                    }
                                                                    CPU.interruptDepth = depth;
                                                                }
                                                            }
                                                            result &= 0xf8ff;
                                                            if (CPU.mmuMode) { // user / super restrictions
                                                                // keep SPL and allow lower only for modes and register set
                                                                result = (result & 0xf81f) | (CPU.PSW & 0xf8e0);
                                                            }
                                                            CPU.registerVal[7] = dst;
                                                            writePSW(result);
                                                            CPU.trapMask &= ~0x10; // turn off Trace trap
                                                            if (instruction === 2) {
                                                                CPU.trapMask |= CPU.PSW & 0x10; // RTI enables immediate trace
                                                            }
                                                        }
                                                    }
                                                    }
                                                    break;
                                                    //case 7: // MFPT 000007
                                                    //    //LOG_INSTRUCTION(instruction, "mfpt", 0);
                                                    //    CPU.registerVal[0] = 1;
                                                    //    break; // Exists on pdp 11/44 & KB11-EM
                                                default: // We don't know this 0000xx instruction
                                                    //LOG_INSTRUCTION(instruction, "-unknown-", 0);
                                                    trap(0o10, 0x00); // Trap 10 - 0x00 Illegal instruction
                                                    break;
                                            }
                                            break;
                                        case 1: // JMP 0001DD
                                            //LOG_INSTRUCTION(instruction, "jmp", 1);
                                            if ((virtualAddress = getVirtualByMode(instruction, MMU_WORD)) >= 0) {
                                                CPU.registerVal[7] = virtualAddress & 0xffff;
                                            }
                                            break;
                                        case 2: // 00002xR single register group
                                            switch ((instruction >>> 3) & 7) { // 00002xR register or CC
                                                case 0: // RTS 00020R
                                                    //LOG_INSTRUCTION(instruction, "rts", 5);
                                                    if ((dst = popWord()) >= 0) {
                                                        CPU.registerVal[7] = CPU.registerVal[reg = instruction & 7];
                                                        CPU.registerVal[reg] = dst;
                                                    }
                                                    break;
                                                case 3: // SPL 00023N
                                                    //LOG_INSTRUCTION(instruction, "spl", 0x107);
                                                    if (!CPU.mmuMode) {
                                                        writePSW((readPSW() & 0xf81f) | ((instruction & 7) << 5));
                                                        CPU.interruptRequested = 2; // Skip next interrupt request review
                                                    }
                                                    break;
                                                case 4: // CLR CC 00024C Part 1 without N
                                                case 5: // CLR CC 00025C Part 2 with N
                                                    //LOG_INSTRUCTION(instruction, "clr", 0x10f);
                                                    setFlags(instruction, 0);
                                                    break;
                                                case 6: // SET CC 00026C Part 1 without N
                                                case 7: // SET CC 00027C Part 2 with N
                                                    //LOG_INSTRUCTION(instruction, "set", 0x10f);
                                                    setFlags(instruction, 0xf);
                                                    break;
                                                default: // We don't know this 00002xR instruction
                                                    //LOG_INSTRUCTION(instruction, "-unknown-", 0);
                                                    trap(0o10, 0x00); // Trap 10 - 0x00 Illegal instruction
                                                    break;
                                            }
                                            break;
                                        case 3: // SWAB 0003DD
                                            //LOG_INSTRUCTION(instruction, "swab", 1);
                                            if ((dst = modifyWordByMode(instruction)) >= 0) {
                                                if (modifyWord((dst << 8) | (dst >>> 8)) >= 0) {
                                                    setNZC(dst & 0xff00);
                                                }
                                            }
                                            break;
                                    }
                                    break;
                                case 1: // BR 0004 offset
                                    //LOG_INSTRUCTION(instruction, "br", 3);
                                    branch(instruction);
                                    break;
                                case 2: // BNE 0010 offset
                                    //LOG_INSTRUCTION(instruction, "bne", 3);
                                    if (!testZ()) {
                                        branch(instruction);
                                    }
                                    break;
                                case 3: // BEQ 0014 offset
                                    //LOG_INSTRUCTION(instruction, "beq", 3);
                                    if (testZ()) {
                                        branch(instruction);
                                    }
                                    break;
                                case 4: // BGE 0020 offset
                                    //LOG_INSTRUCTION(instruction, "bge", 3);
                                    if (!testNxV()) {
                                        branch(instruction);
                                    }
                                    break;
                                case 5: // BLT 0024 offset
                                    //LOG_INSTRUCTION(instruction, "blt", 3);
                                    if (testNxV()) {
                                        branch(instruction);
                                    }
                                    break;
                                case 6: // BGT 0030 offset
                                    //LOG_INSTRUCTION(instruction, "bgt", 3);
                                    if (!testZ() && !testNxV()) {
                                        branch(instruction);
                                    }
                                    break;
                                case 7: // BLE 0034 offset
                                    //LOG_INSTRUCTION(instruction, "ble", 3);
                                    if (testZ() || testNxV()) {
                                        branch(instruction);
                                    }
                                    break;
                                case 8: // JSR 004RDD In two parts
                                case 9: // JSR 004RDD continued (9 bit instruction so use 2 x 8 bit slots)
                                    //LOG_INSTRUCTION(instruction, "jsr", 6);
                                    if ((virtualAddress = getVirtualByMode(instruction, MMU_WORD)) >= 0) {
                                        if (pushWord(CPU.registerVal[reg = (instruction >>> 6) & 7], 0) >= 0) {
                                            CPU.registerVal[reg] = CPU.registerVal[7];
                                            CPU.registerVal[7] = virtualAddress & 0xffff;
                                        }
                                    }
                                    break;
                                default: // Remaining 0o00xxxx instructions where xxxx >= 05000
                                    switch (instruction >>> 6) { // 00xxDD
                                        case 0o50: // CLR 0050DD
                                            //LOG_INSTRUCTION(instruction, "clr", 1);
                                            if (writeWordByMode(instruction, 0) >= 0) {
                                                setZero();
                                            }
                                            break;
                                        case 0o51: // COM 0051DD
                                            //LOG_INSTRUCTION(instruction, "com", 1);
                                            if ((dst = modifyWordByMode(instruction)) >= 0) {
                                                if (modifyWord(~dst) >= 0) {
                                                    setNZC(~dst);
                                                }
                                            }
                                            break;
                                        case 0o52: // INC 0052DD
                                            //LOG_INSTRUCTION(instruction, "inc", 1);
                                            if ((dst = modifyWordByMode(instruction)) >= 0) {
                                                result = dst + 1;
                                                if (modifyWord(result) >= 0) {
                                                    setNZV(result, result & ~dst);
                                                }
                                            }
                                            break;
                                        case 0o53: // DEC 0053DD
                                            //LOG_INSTRUCTION(instruction, "dec", 1);
                                            if ((dst = modifyWordByMode(instruction)) >= 0) {
                                                result = dst + 0xffff;
                                                if (modifyWord(result) >= 0) {
                                                    setNZV(result, dst & ~result);
                                                }
                                            }
                                            break;
                                        case 0o54: // NEG 0054DD
                                            //LOG_INSTRUCTION(instruction, "neg", 1);
                                            if ((dst = modifyWordByMode(instruction)) >= 0) {
                                                result = -dst;
                                                if (modifyWord(result) >= 0) {
                                                    setNZVC(result, result & dst);
                                                }
                                            }
                                            break;
                                        case 0o55: // ADC 0055DD
                                            //LOG_INSTRUCTION(instruction, "adc", 1);
                                            if ((dst = modifyWordByMode(instruction)) >= 0) {
                                                result = 0;
                                                if (testC()) {
                                                    result = ~dst;
                                                    result &= ++dst;
                                                }
                                                if (modifyWord(dst) >= 0) {
                                                    setNZVC(dst, result);
                                                }
                                            }
                                            break;
                                        case 0o56: // SBC 0056DD
                                            //LOG_INSTRUCTION(instruction, "sbc", 1);
                                            if ((dst = modifyWordByMode(instruction)) >= 0) {
                                                result = 0;
                                                if (testC()) {
                                                    result = dst--;
                                                    result &= ~dst;
                                                }
                                                if (modifyWord(dst) >= 0) {
                                                    setNZVC(dst, result);
                                                }
                                            }
                                            break;
                                        case 0o57: // TST 0057DD
                                            //LOG_INSTRUCTION(instruction, "tst", 1);
                                            if ((dst = readWordByMode(instruction)) >= 0) {
                                                setNZC(dst);
                                            }
                                            break;
                                        case 0o60: // ROR 0060DD
                                            //LOG_INSTRUCTION(instruction, "ror", 1);
                                            if ((dst = modifyWordByMode(instruction)) >= 0) {
                                                result = (dst << 16) | (dst >>> 1);
                                                if (testC()) {
                                                    result |= 0x8000;
                                                }
                                                if (modifyWord(result) >= 0) {
                                                    setNZVC(result, result ^ (result >>> 1));
                                                }
                                            }
                                            break;
                                        case 0o61: // ROL 0061DD
                                            //LOG_INSTRUCTION(instruction, "rol", 1);
                                            if ((dst = modifyWordByMode(instruction)) >= 0) {
                                                result = dst << 1;
                                                if (testC()) {
                                                    result |= 1;
                                                }
                                                if (modifyWord(result) >= 0) {
                                                    setNZVC(result, result ^ dst);
                                                }
                                            }
                                            break;
                                        case 0o62: // ASR 0062DD
                                            //LOG_INSTRUCTION(instruction, "asr", 1);
                                            if ((dst = modifyWordByMode(instruction)) >= 0) {
                                                result = (dst << 16) | (dst & 0x8000) | (dst >>> 1);
                                                if (modifyWord(result) >= 0) {
                                                    setNZVC(result, result ^ (result >>> 1));
                                                }
                                            }
                                            break;
                                        case 0o63: // ASL 0063DD
                                            //LOG_INSTRUCTION(instruction, "asl", 1);
                                            if ((dst = modifyWordByMode(instruction)) >= 0) {
                                                result = dst << 1;
                                                if (modifyWord(result) >= 0) {
                                                    setNZVC(result, result ^ dst);
                                                }
                                            }
                                            break;
                                        case 0o64: // MARK 0064nn
                                            //LOG_INSTRUCTION(instruction, "mark", 0x13f);
                                            virtualAddress = (CPU.registerVal[7] + ((instruction & 0o77) << 1)) & 0xffff;
                                            if ((dst = readWordByVirtual(virtualAddress | 0x10000)) >= 0) {
                                                CPU.registerVal[7] = CPU.registerVal[5];
                                                CPU.registerVal[5] = dst;
                                                CPU.registerVal[6] = (virtualAddress + 2) & 0xffff;
                                            }
                                            break;
                                        case 0o65: // MFPI 0065SS
                                            //LOG_INSTRUCTION(instruction, "mfpi", 1);
                                            if (!(instruction & 0o70)) {
                                                reg = instruction & 7;
                                                if (reg !== 6 || ((CPU.PSW >>> 12) & 3) === CPU.mmuMode) {
                                                    dst = CPU.registerVal[reg];
                                                } else {
                                                    dst = CPU.stackPointer[(CPU.PSW >>> 12) & 3];
                                                }
                                                if (pushWord(dst, 0) >= 0) {
                                                    setNZ(dst);
                                                }
                                            } else {
                                                if ((virtualAddress = getVirtualByMode(instruction, MMU_WORD)) >= 0) {
                                                    if ((CPU.PSW & 0xf000) !== 0xf000) {
                                                        virtualAddress &= 0xffff;
                                                    }
                                                    setMMUmode((CPU.PSW >>> 12) & 3); // Use PM
                                                    if ((dst = readWordByVirtual(virtualAddress)) >= 0) {
                                                        setMMUmode(CPU.PSW >>> 14); // Restore CM
                                                        if (pushWord(dst, 0) >= 0) {
                                                            setNZ(dst);
                                                        }
                                                    }
                                                }
                                            }
                                            break;
                                        case 0o66: // MTPI 0066DD
                                            //LOG_INSTRUCTION(instruction, "mtpi", 1);
                                            if ((dst = popWord()) >= 0) {
                                                if (!(CPU.MMR0 & 0xe000)) {
                                                    CPU.MMR1 = 0o26;
                                                }
                                                if (!(instruction & 0o70)) {
                                                    reg = instruction & 7;
                                                    if (reg !== 6 || ((CPU.PSW >>> 12) & 3) === CPU.mmuMode) {
                                                        CPU.registerVal[reg] = dst;
                                                    } else {
                                                        CPU.stackPointer[(CPU.PSW >>> 12) & 3] = dst;
                                                    }
                                                    setNZ(dst);
                                                } else { // Must extract virtual address before mode change...
                                                    if ((virtualAddress = getVirtualByMode(instruction, MMU_WORD)) >= 0) {
                                                        setMMUmode((CPU.PSW >>> 12) & 3); // Use previous mode
                                                        if (writeWordByVirtual(virtualAddress & 0xffff, dst) >= 0) {
                                                            setMMUmode(CPU.PSW >>> 14); // Restore CM
                                                            setNZ(dst);
                                                        }
                                                    }
                                                }
                                            }
                                            break;
                                        case 0o67: // SXT 0067DD
                                            //LOG_INSTRUCTION(instruction, "sxt", 1);
                                            dst = 0;
                                            if (testN()) {
                                                dst = 0xffff;
                                            }
                                            if (writeWordByMode(instruction, dst) >= 0) {
                                                setNZ(dst);
                                            }
                                            break;
                                        default: // We don't know this 0o00xxDD instruction
                                            //LOG_INSTRUCTION(instruction, "-unknown-", 0);
                                            trap(0o10, 0x00); // Trap 10 - 0x00 Illegal instruction
                                            break;
                                    }
                            }
                            break;
                        case 1: // MOV  01SSDD
                            //LOG_INSTRUCTION(instruction, "mov", 2);
                            if ((dst = readWordByMode(instruction >>> 6)) >= 0) {
                                if (writeWordByMode(instruction, dst) >= 0) {
                                    setNZ(dst);
                                }
                            }
                            break;
                        case 2: // CMP 02SSDD
                            //LOG_INSTRUCTION(instruction, "cmp", 2);
                            if ((src = readWordByMode(instruction >>> 6)) >= 0) {
                                if ((dst = readWordByMode(instruction)) >= 0) {
                                    result = src - dst;
                                    setNZVC(result, (result ^ src) & (src ^ dst));
                                }
                            }
                            break;
                        case 3: // BIT 03SSDD
                            //LOG_INSTRUCTION(instruction, "bit", 2);
                            if ((src = readWordByMode(instruction >>> 6)) >= 0) {
                                if ((dst = readWordByMode(instruction)) >= 0) {
                                    setNZ(src & dst);
                                }
                            }
                            break;
                        case 4: // BIC 04SSDD
                            //LOG_INSTRUCTION(instruction, "bic", 2);
                            if ((src = readWordByMode(instruction >>> 6)) >= 0) {
                                if ((dst = modifyWordByMode(instruction)) >= 0) {
                                    dst &= ~src;
                                    if (modifyWord(dst) >= 0) {
                                        setNZ(dst);
                                    }
                                }
                            }
                            break;
                        case 5: // BIS 05SSDD
                            //LOG_INSTRUCTION(instruction, "bis", 2);
                            if ((src = readWordByMode(instruction >>> 6)) >= 0) {
                                if ((dst = modifyWordByMode(instruction)) >= 0) {
                                    dst |= src;
                                    if (modifyWord(dst) >= 0) {
                                        setNZ(dst);
                                    }
                                }
                            }
                            break;
                        case 6: // ADD 06SSDD
                            //LOG_INSTRUCTION(instruction, "add", 2);
                            if ((src = readWordByMode(instruction >>> 6)) >= 0) {
                                if ((dst = modifyWordByMode(instruction)) >= 0) {
                                    result = src + dst;
                                    if (modifyWord(result) >= 0) {
                                        setNZVC(result, (result ^ src) & (result ^ dst));
                                    }
                                }
                            }
                            break;
                        case 7: // 07xRSS instructions
                            switch ((instruction >>> 9) & 7) { // 07xRSS
                                case 0: // MUL 070RSS
                                    //LOG_INSTRUCTION(instruction, "mul", 6);
                                    if ((src = readWordByMode(instruction)) >= 0) {
                                        reg = (instruction >>> 6) & 7;
                                        dst = CPU.registerVal[reg];
                                        if (src & 0x8000) {
                                            src -= 0x10000;
                                        }
                                        if (dst & 0x8000) {
                                            dst -= 0x10000;
                                        }
                                        dst = src * dst;
                                        CPU.registerVal[reg] = (dst >>> 16) & 0xffff;
                                        CPU.registerVal[reg | 1] = dst & 0xffff;
                                        setNZC(dst ? ((dst < 0 ? 0x8000 : 1) | (dst < -32768 || dst > 32767 ? 0x10000 : 0)) : 0);
                                    }
                                    break;
                                case 1: // DIV 071RSS
                                    //LOG_INSTRUCTION(instruction, "div", 6);
                                    if ((src = readWordByMode(instruction)) >= 0) {
                                        if (!src) { // divide by zero
                                            setNZVC(0x10000, 0x8000);
                                        } else {
                                            reg = (instruction >>> 6) & 7;
                                            dst = (CPU.registerVal[reg] << 16) | CPU.registerVal[reg | 1];
                                            if (src & 0x8000) {
                                                src -= 0x10000;
                                            }
                                            if (dst & 0x80000000) {
                                                dst = (dst & 0x7fffffff) - 0x80000000;
                                            }
                                            result = ~~(dst / src);
                                            if (result >= -32768 && result <= 32767) {
                                                CPU.registerVal[reg] = result & 0xffff;
                                                CPU.registerVal[reg | 1] = (dst - (result * src)) & 0xffff;
                                                setNZC(result ? (result < 0 ? 0x8000 : 1) : 0);
                                            } else {
                                                setNZVC(((dst >>> 16) & 0x8000) | (result ? 1 : 0), 0x8000); // Bad result
                                                if (!(result & 0x7fffffff)) setFlags(4, 4); // Set zero flag
                                                if (src === -1 && CPU.registerVal[reg] === 0xfffe) {
                                                    CPU.registerVal[reg] = CPU.registerVal[reg | 1] = 1;
                                                }
                                            }
                                        }
                                    }
                                    break;
                                case 2: // ASH 072RSS
                                    //LOG_INSTRUCTION(instruction, "ash", 6);
                                    if ((src = readWordByMode(instruction)) >= 0) {
                                        reg = (instruction >> 6) & 7;
                                        dst = CPU.registerVal[reg];
                                        src &= 0x3f;
                                        if (!src) {
                                            setNZC(dst);
                                        } else {
                                            if (src & 0x20) { // ASH right (negative 1-32)
                                                src = 64 - src; // Make into count
                                                if (src > 16) {
                                                    src = 16;
                                                }
                                                if (dst & 0x8000) {
                                                    dst |= 0xffff0000; // sign extend
                                                }
                                                result = dst << (17 - src); // position C
                                                dst = (dst >> src) & 0xffff;
                                                setNZC((result & 0x10000) | dst);
                                            } else { // ASH left (1-31)
                                                if (src > 17) {
                                                    src = 17;
                                                }
                                                dst <<= src;
                                                result = dst & 0xffff8000;
                                                if (result && result !== ((0xffff << src) & 0xffff8000)) { // Check if sign bit changed
                                                    setNZVC(dst, 0x8000); // Set V if any sign bit change
                                                } else {
                                                    setNZC(dst);
                                                }
                                            }
                                            CPU.registerVal[reg] = dst & 0xffff;
                                        }
                                    }
                                    break;
                                case 3: // ASHC 073RSS
                                    //LOG_INSTRUCTION(instruction, "ashc", 6);
                                    if ((src = readWordByMode(instruction)) >= 0) {
                                        reg = (instruction >>> 6) & 7;
                                        dst = (CPU.registerVal[reg] << 16) | CPU.registerVal[reg | 1];
                                        src &= 0x3f;
                                        if (!src) { // 0 shift special case
                                            setNZC(dst ? (dst < 0 ? 0x8000 : 1) : 0);
                                        } else {
                                            if (src & 0x20) { // ASHC right (negative 1-32)
                                                src = 64 - src; // Make positive
                                                if (src < 17) { // position C
                                                    result = dst << (17 - src);
                                                } else {
                                                    result = dst >>> (src - 17);
                                                }
                                                dst = dst >> src; // *Signed shift to get result
                                                setNZC((result & 0x10000) | (dst ? (dst < 0 ? 0x8000 : 1) : 0));
                                            } else { // ASHC left (0-31)
                                                if (src < 16) { // position C & N
                                                    result = dst >>> (16 - src);
                                                } else {
                                                    result = dst << (src - 16);
                                                }
                                                if (((dst << src) >> src) !== dst) { // *Signed shift bit change check
                                                    dst = dst << src;
                                                    setNZVC((result & 0x18000) | (dst ? 1 : 0), 0x8000); // Set V if any sign
                                                } else {
                                                    dst = dst << src;
                                                    setNZC((result & 0x18000) | (dst ? 1 : 0));
                                                }
                                            }
                                            CPU.registerVal[reg] = (dst >>> 16) & 0xffff;
                                            CPU.registerVal[reg | 1] = dst & 0xffff;
                                        }
                                    }
                                    break;
                                case 4: // XOR 074RSS
                                    //LOG_INSTRUCTION(instruction, "xor", 6);
                                    src = CPU.registerVal[(instruction >>> 6) & 7]; // Always fetch src before dst! :-(
                                    if ((dst = modifyWordByMode(instruction)) >= 0) {
                                        dst ^= src;
                                        if (modifyWord(dst) >= 0) {
                                            setNZ(dst);
                                        }
                                    }
                                    break;
                                case 7: // SOB 077Rnn
                                    //LOG_INSTRUCTION(instruction, "sob", 4);
                                    reg = (instruction >>> 6) & 7;
                                    if ((CPU.registerVal[reg] = ((CPU.registerVal[reg] - 1) & 0xffff))) {
                                        CPU.registerVal[7] = (CPU.registerVal[7] - ((instruction & 0o77) << 1)) & 0xffff;
                                    }
                                    break;
                                default: // We don't know this 07xRSS instruction
                                    //LOG_INSTRUCTION(instruction, "-unknown-", 0);
                                    trap(0o10, 0x00); // Trap 10 - 0x00 Illegal instruction
                                    break;
                            }
                            break;
                        case 8: // 10xxxx instructions
                            switch ((instruction >>> 8) & 0xf) { // 10xxxx 8 bit instructions first
                                case 0: // BPL 1000 offset
                                    //LOG_INSTRUCTION(instruction, "bpl", 3);
                                    if (!testN()) {
                                        branch(instruction);
                                    }
                                    break;
                                case 1: // BMI 1004 offset
                                    //LOG_INSTRUCTION(instruction, "bmi", 3);
                                    if (testN()) {
                                        branch(instruction);
                                    }
                                    break;
                                case 2: // BHI 1010 offset
                                    //LOG_INSTRUCTION(instruction, "bhi", 3);
                                    if (!testC() && !testZ()) {
                                        branch(instruction);
                                    }
                                    break;
                                case 3: // BLOS 1014 offset
                                    //LOG_INSTRUCTION(instruction, "blos", 3);
                                    if (testC() || testZ()) {
                                        branch(instruction);
                                    }
                                    break;
                                case 4: // BVC 1020 offset
                                    //LOG_INSTRUCTION(instruction, "bvc", 3);
                                    if (!testV()) {
                                        branch(instruction);
                                    }
                                    break;
                                case 5: // BVS 1024 offset
                                    //LOG_INSTRUCTION(instruction, "bvs", 3);
                                    if (testV()) {
                                        branch(instruction);
                                    }
                                    break;
                                case 6: // BCC 1030 offset
                                    //LOG_INSTRUCTION(instruction, "bcc", 3);
                                    if (!testC()) {
                                        branch(instruction);
                                    }
                                    break;
                                case 7: // BCS 1034 offset (aka BLO)
                                    //LOG_INSTRUCTION(instruction, "bcs", 3);
                                    if (testC()) {
                                        branch(instruction);
                                    }
                                    break;
                                case 8: // EMT 1040 operand
                                    //LOG_INSTRUCTION(instruction, "emt", 0);
                                    trap(0o30, 0x00); // Trap 30 - 0x00 EMT instruction
                                    break;
                                case 9: // TRAP 1044 operand
                                    //LOG_INSTRUCTION(instruction, "trap", 0);
                                    trap(0o34, 0x00); // Trap 34 - 0x00 TRAP instruction
                                    break;
                                default: // Remaining 10xxxx instructions where xxxx >= 05000
                                    switch ((instruction >>> 6) & 0o77) { // 10xxDD group
                                        case 0o50: // CLRB 1050DD
                                            //LOG_INSTRUCTION(instruction, "clrb", 1);
                                            if (writeByteByMode(instruction, 0) >= 0) {
                                                setZero();
                                            }
                                            break;
                                        case 0o51: // COMB 1051DD
                                            //LOG_INSTRUCTION(instruction, "comb", 1);
                                            if ((dst = modifyByteByMode(instruction)) >= 0) {
                                                if (modifyByte(~dst) >= 0) {
                                                    setByteNZC(~dst);
                                                }
                                            }
                                            break;
                                        case 0o52: // INCB 1052DD
                                            //LOG_INSTRUCTION(instruction, "incb", 1);
                                            if ((dst = modifyByteByMode(instruction)) >= 0) {
                                                result = dst + 1;
                                                if (modifyByte(result) >= 0) {
                                                    setByteNZV(result, result & ~dst);
                                                }
                                            }
                                            break;
                                        case 0o53: // DECB 1053DD
                                            //LOG_INSTRUCTION(instruction, "decb", 1);
                                            if ((dst = modifyByteByMode(instruction)) >= 0) {
                                                result = dst + 0xffff;
                                                if (modifyByte(result) >= 0) {
                                                    setByteNZV(result, dst & ~result);
                                                }
                                            }
                                            break;
                                        case 0o54: // NEGB 1054DD
                                            //LOG_INSTRUCTION(instruction, "negb", 1);
                                            if ((dst = modifyByteByMode(instruction)) >= 0) {
                                                result = -dst;
                                                if (modifyByte(result) >= 0) {
                                                    setByteNZVC(result, result & dst);
                                                }
                                            }
                                            break;
                                        case 0o55: // ADCB 01055DD
                                            //LOG_INSTRUCTION(instruction, "adcb", 1);
                                            if ((dst = modifyByteByMode(instruction)) >= 0) {
                                                result = 0;
                                                if (testC()) {
                                                    result = ~dst;
                                                    result &= ++dst;
                                                }
                                                if (modifyByte(dst) >= 0) {
                                                    setByteNZVC(dst, result);
                                                }
                                            }
                                            break;
                                        case 0o56: // SBCB 01056DD
                                            //LOG_INSTRUCTION(instruction, "sbcb", 1);
                                            if ((dst = modifyByteByMode(instruction)) >= 0) {
                                                result = 0;
                                                if (testC()) {
                                                    result = dst--;
                                                    result &= ~dst;
                                                }
                                                if (modifyByte(dst) >= 0) {
                                                    setByteNZVC(dst, result);
                                                }
                                            }
                                            break;
                                        case 0o57: // TSTB 1057DD
                                            //LOG_INSTRUCTION(instruction, "tstb", 1);
                                            if ((dst = readByteByMode(instruction)) >= 0) {
                                                setByteNZC(dst);
                                            }
                                            break;
                                        case 0o60: // RORB 1060DD
                                            //LOG_INSTRUCTION(instruction, "rorb", 1);
                                            if ((dst = modifyByteByMode(instruction)) >= 0) {
                                                result = (dst << 8) | (dst >>> 1);
                                                if (testC()) {
                                                    result |= 0x80;
                                                }
                                                if (modifyByte(result) >= 0) {
                                                    setByteNZVC(result, result ^ (result >>> 1));
                                                }
                                            }
                                            break;
                                        case 0o61: // ROLB 1061DD
                                            //LOG_INSTRUCTION(instruction, "rolb", 1);
                                            if ((dst = modifyByteByMode(instruction)) >= 0) {
                                                result = dst << 1;
                                                if (testC()) {
                                                    result |= 1;
                                                }
                                                if (modifyByte(result) >= 0) {
                                                    setByteNZVC(result, result ^ dst);
                                                }
                                            }
                                            break;
                                        case 0o62: // ASRB 1062DD
                                            //LOG_INSTRUCTION(instruction, "asrb", 1);
                                            if ((dst = modifyByteByMode(instruction)) >= 0) {
                                                result = (dst << 8) | (dst & 0x80) | (dst >>> 1);
                                                if (modifyByte(result) >= 0) {
                                                    setByteNZVC(result, result ^ (result >>> 1));
                                                }
                                            }
                                            break;
                                        case 0o63: // ASLB 1063DD
                                            //LOG_INSTRUCTION(instruction, "aslb", 1);
                                            if ((dst = modifyByteByMode(instruction)) >= 0) {
                                                result = dst << 1;
                                                if (modifyByte(result) >= 0) {
                                                    setByteNZVC(result, result ^ dst);
                                                }
                                            }
                                            break;
                                            //case 0o64: // MTPS 1064SS
                                            //    //LOG_INSTRUCTION(instruction, "mtps", 1);
                                            //    if ((dst = readByteByMode(instruction)) >= 0) {
                                            //        writePSW((CPU.PSW & 0xff00) | (dst & 0xef));
                                            //    } // Temporary PDP 11/34A
                                            //    break;
                                        case 0o65: // MFPD 1065DD
                                            //LOG_INSTRUCTION(instruction, "mfpd", 1);
                                            if (!(instruction & 0o70)) {
                                                reg = instruction & 7;
                                                if (reg !== 6 || ((CPU.PSW >>> 12) & 3) === CPU.mmuMode) {
                                                    dst = CPU.registerVal[reg];
                                                } else {
                                                    dst = CPU.stackPointer[(CPU.PSW >>> 12) & 3];
                                                }
                                                if (pushWord(dst, 0) >= 0) {
                                                    setNZ(dst);
                                                }
                                            } else {
                                                if ((virtualAddress = getVirtualByMode(instruction, MMU_WORD)) >= 0) {
                                                    setMMUmode((CPU.PSW >>> 12) & 3); // Use PM
                                                    if ((dst = readWordByVirtual(virtualAddress | 0x10000)) >= 0) {
                                                        setMMUmode(CPU.PSW >>> 14); // Restore CM
                                                        if (pushWord(dst, 0) >= 0) {
                                                            setNZ(dst);
                                                        }
                                                    }
                                                }
                                            }
                                            break;
                                        case 0o66: // MTPD 1066DD
                                            //LOG_INSTRUCTION(instruction, "mtpd", 1);
                                            if ((dst = popWord()) >= 0) {
                                                if (!(CPU.MMR0 & 0xe000)) {
                                                    CPU.MMR1 = 0o26;
                                                }
                                                if (!(instruction & 0o70)) {
                                                    reg = instruction & 7;
                                                    if (reg !== 6 || ((CPU.PSW >>> 12) & 3) === CPU.mmuMode) {
                                                        CPU.registerVal[reg] = dst;
                                                    } else {
                                                        CPU.stackPointer[(CPU.PSW >>> 12) & 3] = dst;
                                                    }
                                                    setNZ(dst);
                                                } else { // Must extract virtual address before mode change...
                                                    if ((virtualAddress = getVirtualByMode(instruction, MMU_WORD)) >= 0) {
                                                        setMMUmode((CPU.PSW >>> 12) & 3); // Use PM
                                                        if (writeWordByVirtual(virtualAddress | 0x10000, dst) >= 0) {
                                                            setMMUmode(CPU.PSW >>> 14); // Restore CM
                                                            setNZ(dst);
                                                        }
                                                    }
                                                }
                                            }
                                            break;
                                            //case 0o67: // MTFS 1064SS
                                            //    //LOG_INSTRUCTION(instruction, "mfps", 1);
                                            //    dst = readPSW() & 0xff;
                                            //    if (!(instruction & 0o70)) {
                                            //        if (dst & 0o200) {
                                            //            dst |= 0xff00;
                                            //        }
                                            //        CPU.registerVal[instruction & 7] = dst;
                                            //        setByteNZ(dst);
                                            //    } else {
                                            //        if (writeByteByMode(instruction, dst) >= 0) {
                                            //            setByteNZ(dst);
                                            //        }
                                            //    } // Temporary PDP 11/34A
                                            //    break;
                                        default: // We don't know this 0o10xxDD instruction
                                            //LOG_INSTRUCTION(instruction, "-unknown-", 0);
                                            trap(0o10, 0x00); // Trap 10 - 0x00 Illegal instruction
                                            break;
                                    }
                                    break;
                            }
                            break;
                        case 9: // MOVB 11SSDD
                            //LOG_INSTRUCTION(instruction, "movb", 2);
                            if ((dst = readByteByMode(instruction >>> 6)) >= 0) {
                                if (!(instruction & 0o70)) { // Need sign extension when writing to a register
                                    if (dst & 0o200) {
                                        dst |= 0xff00; // Special case: movb sign extends register to word size
                                    }
                                    CPU.registerVal[instruction & 7] = dst;
                                    setByteNZ(dst);
                                } else {
                                    if (writeByteByMode(instruction, dst) >= 0) {
                                        setByteNZ(dst);
                                    }
                                }
                            }
                            break;
                        case 10: // CMPB 12SSDD
                            //LOG_INSTRUCTION(instruction, "cmpb", 2);
                            if ((src = readByteByMode(instruction >>> 6)) >= 0) {
                                if ((dst = readByteByMode(instruction)) >= 0) {
                                    result = src - dst;
                                    setByteNZVC(result, (result ^ src) & (src ^ dst));
                                }
                            }
                            break;
                        case 11: // BITB 13SSDD
                            //LOG_INSTRUCTION(instruction, "bitb", 2);
                            if ((src = readByteByMode(instruction >>> 6)) >= 0) {
                                if ((dst = readByteByMode(instruction)) >= 0) {
                                    setByteNZ(src & dst);
                                }
                            }
                            break;
                        case 12: // BICB 14SSDD
                            //LOG_INSTRUCTION(instruction, "bicb", 2);
                            if ((src = readByteByMode(instruction >>> 6)) >= 0) {
                                if ((dst = modifyByteByMode(instruction)) >= 0) {
                                    dst &= ~src;
                                    if (modifyByte(dst) >= 0) {
                                        setByteNZ(dst);
                                    }
                                }
                            }
                            break;
                        case 13: // BISB 15SSDD
                            //LOG_INSTRUCTION(instruction, "bisb", 2);
                            if ((src = readByteByMode(instruction >>> 6)) >= 0) {
                                if ((dst = modifyByteByMode(instruction)) >= 0) {
                                    dst |= src;
                                    if (modifyByte(dst) >= 0) {
                                        setByteNZ(dst);
                                    }
                                }
                            }
                            break;
                        case 14: // SUB 16SSDD
                            //LOG_INSTRUCTION(instruction, "sub", 2);
                            if ((src = readWordByMode(instruction >>> 6)) >= 0) {
                                if ((dst = modifyWordByMode(instruction)) >= 0) {
                                    result = dst - src;
                                    if (modifyWord(result) >= 0) {
                                        setNZVC(result, (result ^ dst) & (src ^ dst));
                                    }
                                }
                            }
                            break;
                        default: // 15  17xxxx FPP instructions
                            if (executeFPP !== undefined) {
                                executeFPP(instruction);
                            } else { // Say we don't know this instruction
                                //LOG_INSTRUCTION(instruction, "-unknown-", 0);
                                trap(0o10, 0x00); // Trap 10 - 0x00 Illegal instruction
                            }
                            break;
                    }
                }
                if (--loopCount <= 0) {
                    if (pdp11MonotonicNow() >= loopTime) {
                        break;
                    }
                    loopCount = 2000;
                }
            } while (CPU.runState === STATE_RUN);

            CPU.displayBusReg = CPU.PSW;
            CPU.displayMicroAdrs = instruction; // Fill in some dummy display info;
            if (CPU.runState === STATE_RUN) {
                CPU.displayDataPaths = dst & 0xffff;
                CPU.displayAddress &= 0xffff;
            } else {
                CPU.displayDataPaths = CPU.registerVal[0];
                CPU.displayAddress = CPU.registerVal[7];
            }
    }

    // Wake on the next device deadline instead of the fixed 4 ms idle tick:
    // a WAITing guest gets its DL11 DONE interrupt from the shared queue, so
    // a slower tick would pace console output at a fraction of 9600 baud.
    // A due time that is already closer only shortens this idle wait.
    let nextTick = 4;
    if (typeof iopage !== 'undefined' && typeof iopage.nextTimerDelay === 'function') {
        const due = iopage.nextTimerDelay();
        if (typeof due === 'number' && due >= 0 && due < nextTick) nextTick = due;
    }
    schedulePdp11Processor(nextTick);
    updateLights();
}


var panel = {
    LIGHTS_MODE: [0x10, 0x20, 0, 0x40], // Kernel, Super, Undefined, User -> Kernel, Super, User lights
    LIGHTS_STATE: [0x280, 0x300, 0x200, 0x80], // RUN, RESET, WAIT, HALT -> RUN, MASTER, PAUSE lights
    addressId: [], // DOM id's for addressLights
    addressLights: 0, // lamps the DOM shows lit right now (a0-a21); set by initPanel()
    autoIncr: 0, // panel auto increment
    displayId: [], // DOM id's for displayLights
    displayLights: 0, // lamps the DOM shows lit right now (d0-d15); set by initPanel()
    halt: 0, // halt switch position
    lampTest: 0, // lamp switch test position
    powerSwitch: 0, // -1 off, 0 run, 1 locked
    rotary0: 0, // rotary switch 0 position
    rotary1: 0, // rotary switch 1 position
    statusId: [], //  DOM id's for statusLights
    statusLights: 0, // lamps the DOM shows lit right now (s0-s25); set by initPanel()
    step: 0 // S Inst / S Bus switch position
};

function initPanel(idArray, idName, idCount) {
    "use strict";
    let id, elementId;
    for (id = 0; id < idCount; id++) {
        if ((elementId = document.getElementById(idName + id))) {
            idArray[id] = elementId; // updateLights() toggles .lit on the element
        } else {
            idArray[id] = {}; // If element not present make a dummy
        }
    }
    // The returned mask is "which lamps the DOM shows lit right now", and the CSS
    // starts every lens DARK (.mainLed is the unlit shade until .lit is set).
    // updateLights() only writes the lamps whose bit differs from that mask, so an
    // all-ones start would silently skip every lamp that is already supposed to be
    // lit — and, with the class as the only way to light a lamp, those lamps would
    // stay dark for good (the DATA PATHS lamp was the visible casualty).
    return 0;
}

// There are three groups of lights (LEDs/Globes):-
//  addressLights (a0-a21) which show either a virtual or physical memory address depending on switch rotary0
//  displayLights (d0-d15) shows current data depending on switch rotary1
//  statusLights (s0-s25) all else from MMU status, CPU mode, Bus status, parity, and position of rotary switches
// The updateLights() function runs frequently to calculate the three light bit mask values and then switch each lamp
// on or off. A lamp is never hidden: on a real panel the lens is always visible, so only its colour changes (.lit).
//
// statusLights:         25 24 23 22 21 20 19 18 17 16 15 14 13 12 11 10  9  8  7  6  5  4  3  2  1  0
//                      |  rotary1  |       rotary0         | PAR |PE AE Rn Pa Ma Us Su Ke Da 16 18 22
// The PDP 11/45 does not have all of the same lights as a PDP 11/70 - thus some must be dummied out in initPanel()

// Switch one panel lamp on or off. The lamp element carries the .lit class while
// it is lit (see .mainLed / .rotaryLed in css/pdp11.css). initPanel() hands over
// the element itself; its dummy sink (used when the element is absent, i.e. in a
// DOM-less run) has no classList, so that call still cannot throw here.
function setLamp(lamp, lit) {
    "use strict";
    if (!lamp) return;
    if (lamp.classList) {
        lamp.classList.toggle('lit', lit);
    } else {
        lamp.lit = lit;
    }
}

function updateLights() {
    "use strict";
    let addressLights, displayLights, statusLights;

    function updatePanel(oldMask, newMask, idArray) { // Update lights to match newMask
        let mask = newMask ^ oldMask; // difference mask
        for (let id = 0; mask; id++, mask >>>= 1) {
            while (!(mask & 1)) {
                id++;
                mask >>>= 1;
            }
            setLamp(idArray[id], (newMask & (1 << id)) !== 0);
        }
    }
    if (panel.powerSwitch < 0) {
        addressLights = 0;
        displayLights = 0;
        statusLights = 0;
    } else {
        if (panel.lampTest) {
            addressLights = 0x3fffff;
            displayLights = 0xffff;
            statusLights = 0x3ffffff;
        } else {
            if (panel.rotary0 === 1) {
                addressLights = CPU.displayPhysical & 0x3fffff; // Set by memory management
            } else {
                addressLights = CPU.displayAddress; // Set by memory management virtual address OR by console operations
            }
            switch (panel.rotary1) {
                case 0:
                    displayLights = CPU.displayDataPaths; // Approximated by random result calculations
                    break;
                case 1:
                    displayLights = CPU.displayMicroAdrs; // Dummy micro address fpp/cpu display
                    break;
                case 2:
                    displayLights = CPU.displayRegister; // Set by software write to @#17777570
                    break;
                case 3:
                    displayLights = CPU.displayBusReg; // Dummy bus register display
                    break;
            }
            // rotary1 rotary0 PAR PE AE Rn Pa Ma Us Su Ke Da 16 18 22
            statusLights = (0x400000 << panel.rotary1) | (0x4000 << panel.rotary0) | 0x3000 |
                (CPU.mmuEnable ? ((CPU.MMR3 & 0x10) ? 1 : 2) : 4) | (CPU.mmuLastPage & 8) | // MMU lights & Data light
                panel.LIGHTS_STATE[CPU.runState] | // Run Pause and Master lights
                panel.LIGHTS_MODE[CPU.mmuMode] | // User Super and Kernel lights
                ((CPU.displayPhysical & 0x400000) >>> 12);
        }
    }

    if (addressLights !== panel.addressLights) {
        updatePanel(panel.addressLights, addressLights, panel.addressId);
        panel.addressLights = addressLights;
    }
    if (displayLights !== panel.displayLights) {
        updatePanel(panel.displayLights, displayLights, panel.displayId);
        panel.displayLights = displayLights;
    }
    if (statusLights !== panel.statusLights) {
        updatePanel(panel.statusLights, statusLights, panel.statusId);
        panel.statusLights = statusLights;
    }
}

// Reset processor, copy bootcode into memory, jump to start of bootcode

function boot(opts) {
    "use strict";

    // A wizard (QuickBoot.launch) drives the interactive ROM itself — it types
    // the boot command — so it must NOT trigger the 'last' preset.
    var forceInteractive = !!(opts && opts.interactive);

    // Remember whatever the ROM booted last. The ROM writes the device it
    // boots (2-char code + unit) to the BootMailbox register in the I/O page
    // (src/boot-mailbox.js) — NOT to RAM, which the guest overwrites. This
    // catches a MANUAL "BOOT RK1" typed at the '@' prompt, which never goes
    // through the wizard. Read ONCE per start — no console monitoring.
    if (typeof BootMailbox !== "undefined" && BootMailbox.take &&
        typeof LastBoot !== "undefined" && LastBoot.remember) {
        var recorded = BootMailbox.take();
        if (recorded) LastBoot.remember(recorded);
    }

    // Emulated Boot ROM socket. With bootDevice 'last' the board in the socket
    // is a device-specific PROM: it boots the medium the operator loaded most
    // recently (from the OS gallery, the Games carousel, a teleport link or a
    // manual BOOT at the '@' prompt) with no '@' prompt. The emulator presets
    // the device NAME at the fixed cell 0o1000, and boot.mac
    // (macro-asm/boot.mac: bootsel) calls its own boot routine when that cell
    // is non-zero. Any other setting, a missing board or a medium that is not
    // a real scenario leaves the cell zero, so the same ROM prints '@' and
    // waits — the interactive loader (which the wizard forces with
    // opts.interactive).
    var bootToken = "";
    var bootTape = null;
    // Explicit device from the caller — the Storage page's Drive Assignments
    // rows boot the device they name. This is the only per-device path: with
    // no opts.device the decision below is byte-for-byte what it always was.
    var explicitDevice = (opts && opts.device) ? String(opts.device).trim() : "";
    if (explicitDevice) {
        var explicit = explicitDevice.toUpperCase();
        if (/^[A-Z]{2}[0-7]?$/.test(explicit)) {
            bootToken = explicit.length === 2 ? explicit + "0" : explicit;
        }
        // A caller-chosen device (Drive Assignments row, Quick Boot) is a real
        // start too: remember its device key so CONFIG bootDevice 'last'
        // replays THIS medium, not a stale manual BOOT that the mailbox
        // promotion above may have just stored. A scenario variant key
        // (rk1vt52, rk1tty) resolves to its underlying device, mirroring the
        // normalisation of the 'last' branch below.
        if (typeof LastBoot !== "undefined" && LastBoot.remember) {
            var explicitKey = bootToken.toLowerCase();
            if (!explicitKey && typeof OSBoot !== "undefined" &&
                OSBoot.scenarioFor) {
                var explicitScenario = OSBoot.scenarioFor(explicitDevice);
                if (explicitScenario) {
                    var scenarioDev = String(explicitScenario.bootDev ||
                        explicitScenario.device).toUpperCase();
                    if (/^[A-Z]{2}[0-7]?$/.test(scenarioDev)) {
                        explicitKey = (scenarioDev.length === 2 ?
                            scenarioDev + "0" : scenarioDev).toLowerCase();
                    }
                }
            }
            if (explicitKey) LastBoot.remember(explicitKey);
        }
    }
    if (!bootToken && !forceInteractive &&
        typeof Config !== "undefined" && Config.get &&
        Config.get().bootDevice === "last" &&
        typeof LastBoot !== "undefined" && LastBoot.get &&
        typeof OSBoot !== "undefined" && OSBoot.scenarioFor) {
        var lastKey = LastBoot.get();
        var scenario = lastKey ? OSBoot.scenarioFor(lastKey) : null;
        if (scenario) {
            if (scenario.paperTape) {
                // A PR boot reads whatever tape is loaded; the scenario names
                // which one — selected and rewound below.
                bootToken = "PR0";
                bootTape = scenario.paperTape;
            } else {
                // The scenario's medium ("rk1", "tm0", ...), upper-cased for
                // the ROM's device-name parser.
                bootToken = String(scenario.bootDev || scenario.device).toUpperCase();
            }
        } else {
            // A raw device key the ROM recorded for a manual boot ("rk1",
            // "pr0"): scenarioFor() has no entry, but the ROM can boot it.
            var dev = String(lastKey || "").toUpperCase();
            if (/^[A-Z]{2}[0-7]?$/.test(dev)) {
                bootToken = dev.length === 2 ? dev + "0" : dev;
            }
        }
    }

    // Virtual power cycle: every piece of processor state returns to the
    // value it has when the machine is switched on, and main memory alone is
    // preserved — exactly like the real 11/70, where core memory kept its
    // contents across a power cycle (erasing it took deliberate effort).
    //
    // Leaving the state behind broke the SECOND boot in a tab: the first
    // guest left PSW = 0x17 and the MMU programmed by its kernel, the next
    // boot inherited both, and the machine either halted through vector 2
    // ("HALT at 2 PSW: 17") or ran on with mmuEnable = 0 because the new
    // kernel saw an MMU that looked already configured.
    CPU.CPU_Error = 0;
    CPU.trapMask = 0;
    CPU.trapPSW = -1;              // -1 means "no trap in progress"
    CPU.interruptRequested = 1;
    CPU.interruptDepth = 0;        // no interrupt handler survives a power cycle
    // ...and no pushed frame is left to return to (guarded: boot() also runs
    // against a bare CPU object in tests/tools that has no frame stack).
    if (CPU.trapFrames) CPU.trapFrames.length = 0;
    if (CPU.trapFrameSP) CPU.trapFrameSP.length = 0;
    if (CPU.trapFramePhys) CPU.trapFramePhys.length = 0;
    if (CPU.trapFrameVec) CPU.trapFrameVec.length = 0;
    CPU.interruptFramePending = 0;
    CPU.haltReason = null;         // a clean start carries no previous stop

    CPU.flagC = NaN;
    CPU.flagNZ = NaN;
    CPU.flagV = 0x8000;

    // MMU: back to its power-up state (off, empty tables).
    CPU.MMR0 = 0;
    CPU.MMR1 = 0;
    CPU.MMR2 = 0;
    CPU.MMR3 = 0;
    CPU.mmuEnable = 0;
    CPU.mmuLastPage = 0;
    CPU.mmuPageMask = 0x37;
    CPU.mmuPAR.fill(0);
    CPU.mmuPDR.fill(0);
    CPU.unibusMap.fill(0);
    CPU.modifyAddress = 0;
    CPU.modifyRegister = -1;

    // Registers: both banks, the per-mode stack pointers and the console
    // switches.
    CPU.registerVal.fill(0);
    CPU.registerAlt.fill(0);
    CPU.stackPointer.fill(0);
    CPU.stackLimit = 0xff;
    CPU.switchRegister = 0;

    // Console display lights.
    CPU.displayAddress = 0;
    CPU.displayBusReg = 0;
    CPU.displayDataPaths = 0;
    CPU.displayMicroAdrs = 0;
    CPU.displayPhysical = 0;
    CPU.displayRegister = 0;
    CPU.statusLights = 0x3000;

    CPU.PIR = 0;

    // writePSW(0) also sets mmuMode through setMMUmode().
    writePSW(0);
    CPU.runState = STATE_RESET;    // as after the RESET instruction

    // The bootstrap goes into memory WITHOUT clearing it: the accelerator
    // start (console switches place an address written by the DEC boot ROM
    // into a vector and transfer control) and the guest both rely on RAM
    // surviving a reboot.
    for (let i = 0; i < bootcode.length; i++) {
        CPU.memory[(BOOTBASE >>> 1) + i] = bootcode[i];
    }

    // Preset (or clear) the ROM's boot-device cell (macro-asm/boot.mac:
    // bootsel = 1000): two words hold the ASCII name little-endian. The cell is
    // zeroed for the interactive loader so a stale preset cannot survive a
    // reboot into '@'.
    var bootCell = 0o1000 >>> 1;
    if (bootToken.length >= 3) {
        CPU.memory[bootCell] = (bootToken.charCodeAt(0) & 0xff) |
            ((bootToken.charCodeAt(1) & 0xff) << 8);
        CPU.memory[bootCell + 1] = bootToken.charCodeAt(2) & 0xff;
    } else {
        CPU.memory[bootCell] = 0;
        CPU.memory[bootCell + 1] = 0;
    }

    // Paper-tape medium: select and rewind the tape the scenario names, so a
    // PR boot reads it from the start (no-op headless or without a tape UI).
    if (bootTape && typeof document !== "undefined" && document.getElementById) {
        var ptrSelect = document.getElementById("ptr");
        if (ptrSelect) ptrSelect.value = bootTape;
        if (typeof window !== "undefined" && typeof window.ptrRewindTape === "function") {
            window.ptrRewindTape();
        }
    }

    CPU.registerVal[7] = CPU.registerVal[6] = BOOTBASE;
    iopage.reset();
    CPU.runState = STATE_RUN;
}

// One off functions to find light objects, start animations and clear memory

panel.addressLights = initPanel(panel.addressId, "a", 22);
panel.displayLights = initPanel(panel.displayId, "d", 16);
panel.statusLights = initPanel(panel.statusId, "s", 26);
for (let i = 0; i < MAX_MEMORY / 2; i++) {
    CPU.memory[i] = 0;
}
CPU.runState = STATE_RUN;
if (typeof EmulationControl !== "undefined" && EmulationControl.register) {
    EmulationControl.register("pdp11", {
        pause: function () {
            resetDelayController.pause();
            cancelPdp11Processor();
            updateLights();
        },
        resume: function () {
            resetDelayController.resume();
            schedulePdp11Processor(0);
            updateLights();
        }
    });
}
// Start the CPU loop only once the whole module set (including the iopage
// adapter) has been loaded. This avoids a load-time race where the 80ms
// timer fires before the adapter exists, which would throw
// "iopage is not defined".
(function startWhenReady(n) {
    if (typeof iopage === 'undefined') {
        if (n < 500) {
            setTimeout(startWhenReady, 10, n + 1);
        } else {
            console.log("startWhenReady: iopage did not load - check the Network tab");
        }
        return;
    }
    schedulePdp11Processor(80);
})(0);