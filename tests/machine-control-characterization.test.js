#!/usr/bin/env node
"use strict";

/**
 * Characterize the existing front-panel machine-control semantics before
 * introducing a host-neutral Machine Control API.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "pdp11-panel.js"), "utf8");

function extractClickHandler(action) {
    const guard = "if (" + action + ") {";
    const guardAt = source.indexOf(guard);
    assert.ok(guardAt >= 0, "front-panel action guard exists: " + action);

    const listener = "addEventListener('click', function () {";
    const listenerAt = source.indexOf(listener, guardAt + guard.length);
    assert.ok(listenerAt >= 0, "front-panel click handler exists: " + action);

    const bodyStart = listenerAt + listener.length;
    const bodyEnd = source.indexOf("\n    });", bodyStart);
    assert.ok(bodyEnd > bodyStart, "front-panel handler has a stable boundary: " + action);
    return source.slice(bodyStart, bodyEnd);
}

function createPanelHarness(options) {
    options = options || {};
    const events = [];
    const panel = Object.assign({
        powerSwitch: 0,
        halt: 0,
        step: 0
    }, options.panel);
    const CPU = Object.assign({
        runState: options.runState === undefined ? 3 : options.runState,
        registerVal: new Uint16Array(8),
        displayAddress: 0x1234
    }, options.cpu);

    const iopage = {
        reset: function () { events.push("iopage.reset"); }
    };
    const machineControl = {
        run: function () { events.push("machine.run"); CPU.runState = 0; },
        step: function () { events.push("machine.step"); CPU.runState = 4; },
        halt: function () { events.push("machine.halt"); CPU.runState = 3; }
    };
    const sandbox = {
        panel,
        CPU,
        STATE_RUN: 0,
        STATE_RESET: 1,
        STATE_WAIT: 2,
        STATE_HALT: 3,
        STATE_STEP: 4,
        moveSwitch: function () { events.push("moveSwitch"); },
        toggleSwitch: function () { events.push("toggleSwitch"); },
        flushG60Console: function () { events.push("flushConsole"); },
        iopage,
        window: { yapdpMachineControl: machineControl,
            yapdpMachinePanel: {
                toggle: function (name) {
                    panel[name] = 1 - panel[name];
                    events.push(["panel.state.toggle", name, panel[name]]);
                    return panel[name];
                },
                continue: function () {
                    if (panel.powerSwitch !== 0 || CPU.runState !== 3) return false;
                    if (panel.halt) machineControl.step();
                    else machineControl.run();
                    return true;
                },
                start: function (address) {
                    if (panel.powerSwitch !== 0 || CPU.runState !== 3) return false;
                    iopage.reset();
                    CPU.registerVal[7] = address & 0xffff;
                    if (!panel.halt) machineControl.run();
                    return true;
                }
            },
            Hum: { update: function () { events.push("hum.update"); } },
            playPanelToggle: function () { events.push("panel.toggle"); } }
    };

    return {
        panel,
        CPU,
        events,
        click: function (action) {
            const handler = vm.runInNewContext(
                "(function () {" + extractClickHandler(action) + "\n})", sandbox);
            handler.call({});
        }
    };
}

function invoke(action, options) {
    const harness = createPanelHarness(options);
    harness.click(action);
    return harness;
}

function invokeSequence(actions, options) {
    const harness = createPanelHarness(options);
    actions.forEach(function (action) { harness.click(action); });
    return harness;
}

(function continueSelectsRunOrSingleStepOnlyFromHalt() {
    const run = invoke("cont", { panel: { halt: 0 } });
    assert.strictEqual(run.CPU.runState, 0,
        "CONT with ENABLE selected resumes a halted CPU in RUN");
    assert.ok(run.events.includes("machine.run"), "CONT delegates RUN to Machine Control");
    assert.ok(run.events.includes("toggleSwitch"));

    const step = invoke("cont", { panel: { halt: 1 } });
    assert.strictEqual(step.CPU.runState, 4,
        "CONT with HALT selected requests one instruction in STEP");
    assert.ok(step.events.includes("machine.step"), "CONT delegates STEP to Machine Control");

    const waiting = invoke("cont", { runState: 2 });
    assert.strictEqual(waiting.CPU.runState, 2,
        "CONT does not change a guest already in WAIT");

    const poweredOff = invoke("cont", { panel: { powerSwitch: -1 } });
    assert.strictEqual(poweredOff.CPU.runState, 3,
        "CONT is ignored while the power lock is OFF");
})();

(function enableHaltIsAStopCommandNotAResumeCommand() {
    const stopped = invoke("enableHalt", { panel: { halt: 0 } });
    assert.strictEqual(stopped.panel.halt, 1);
    assert.strictEqual(stopped.CPU.runState, 3);
    assert.ok(stopped.events.includes("flushConsole"),
        "front-panel HALT flushes pending Model 33 output");
    assert.ok(stopped.events.includes("machine.halt"), "front-panel HALT delegates to Machine Control");

    const enabled = invoke("enableHalt", { panel: { halt: 1 } });
    assert.strictEqual(enabled.panel.halt, 0);
    assert.strictEqual(enabled.CPU.runState, 3,
        "moving the switch back to ENABLE does not itself resume the CPU");
})();

(function startResetsDevicesAndLoadsTheConsoleAddress() {
    const started = invoke("start", { panel: { halt: 0 } });
    assert.deepStrictEqual(started.events.slice(0, 2), ["toggleSwitch", "iopage.reset"]);
    assert.strictEqual(started.CPU.registerVal[7], 0x1234);
    assert.strictEqual(started.CPU.runState, 0,
        "START enters RUN when ENABLE is selected");
    assert.ok(started.events.includes("machine.run"), "START delegates RUN to Machine Control");

    const held = invoke("start", { panel: { halt: 1 } });
    assert.strictEqual(held.CPU.registerVal[7], 0x1234);
    assert.strictEqual(held.CPU.runState, 3,
        "START leaves the CPU halted when the physical HALT switch is selected");

    const notHalted = invoke("start", { runState: 2 });
    assert.ok(!notHalted.events.includes("iopage.reset"),
        "START has no effect unless the CPU is HALTed");
})();


(function machinePowerCommandsPreserveTheirExistingContract() {
    const appSource = fs.readFileSync(
        path.join(__dirname, "..", "src", "pdp11-app.js"), "utf8");
    const start = appSource.indexOf("function applyMachinePower(powerOn, skipAutoBoot) {");
    const end = appSource.indexOf("window.applyMachinePower = applyMachinePower;", start);
    assert.ok(start >= 0 && end > start, "machine power command is present");
    const factory = appSource.slice(start, end);

    function invokePower(powerOn, skipAutoBoot, initial) {
        initial = initial || {};
        const events = [];
        const panel = { powerSwitch: initial.powerSwitch === undefined ? -1 : initial.powerSwitch };
        const CPU = { runState: initial.runState === undefined ? 0 : initial.runState };
        const config = { bootDevice: initial.bootDevice === undefined ? "rk" : initial.bootDevice };
        const pauseState = { paused: true };
        const sandbox = {
            panel, CPU,
            STATE_RUN: 0,
            STATE_HALT: 3,
            document: { getElementById: function () {
                return { style: {} };
            } },
            window: {
                yapdpMachineControl: {
                    halt: function () { events.push("machine.halt"); CPU.runState = 3; }
                },
                Hum: { update: function () { events.push("hum.update"); } },
                PanelLed: { update: function () { events.push("panelLed.update"); } }
            },
            Config: {
                get: function () { return config; },
                set: function (value) { events.push(["config.set", value.powerOn]); }
            },
            EmulationControl: {
                isPaused: function () { return pauseState.paused; },
                pause: function () { pauseState.paused = true; },
                resume: function () { pauseState.paused = false; }
            },
            boot: function () { events.push("boot"); }
        };
        vm.runInNewContext(factory, sandbox);
        vm.runInNewContext(
            "this.applyMachinePower = applyMachinePower;", sandbox);
        sandbox.applyMachinePower(powerOn, skipAutoBoot);
        return { panel, CPU, events, pauseState };
    }

    const off = invokePower(false, false, { powerSwitch: 0, runState: 0 });
    assert.strictEqual(off.panel.powerSwitch, -1);
    assert.strictEqual(off.CPU.runState, 3,
        "power-off halts the guest CPU");
    assert.ok(off.events.includes("machine.halt"), "power-off delegates HALT to Machine Control");
    assert.ok(!off.events.includes("boot"));
    assert.strictEqual(off.pauseState.paused, true,
        "power-off does not change host-level pause");

    const on = invokePower(true, false, { powerSwitch: -1, runState: 3 });
    assert.strictEqual(on.panel.powerSwitch, 0);
    assert.deepStrictEqual(on.events.filter(function (e) { return e === "boot"; }), ["boot"],
        "power-on from OFF starts the configured Boot ROM");
    assert.strictEqual(on.pauseState.paused, true,
        "power-on does not implicitly resume host-level pause");

    const alreadyOn = invokePower(true, false, { powerSwitch: 0, runState: 3 });
    assert.ok(!alreadyOn.events.includes("boot"),
        "repeated power-on does not restart the Boot ROM");

    const suppressed = invokePower(true, true, { powerSwitch: -1, runState: 3 });
    assert.ok(!suppressed.events.includes("boot"),
        "callers performing their own reboot can suppress automatic boot");

    const emptySocket = invokePower(true, false, {
        powerSwitch: -1, runState: 0, bootDevice: "none"
    });
    assert.strictEqual(emptySocket.CPU.runState, 3,
        "power-on with an empty Boot ROM socket parks a running CPU in HALT");
    assert.ok(!emptySocket.events.includes("boot"));
})();


(function repeatedFrontPanelCommandsPreserveTheirDistinctSemantics() {
    const continued = invokeSequence(["cont", "cont"]);
    assert.strictEqual(continued.CPU.runState, 0,
        "a repeated CONT after the first command has entered RUN leaves RUN unchanged");
    assert.strictEqual(continued.events.filter(function (e) { return e === "toggleSwitch"; }).length, 2,
        "each physical CONT press still actuates the momentary switch");

    const started = invokeSequence(["start", "start"]);
    assert.strictEqual(started.CPU.runState, 0);
    assert.strictEqual(started.CPU.registerVal[7], 0x1234);
    assert.strictEqual(started.events.filter(function (e) { return e === "iopage.reset"; }).length, 1,
        "the second START is ignored after the first has left guest HALT");

    const toggled = invokeSequence(["enableHalt", "enableHalt"]);
    assert.strictEqual(toggled.panel.halt, 0,
        "two ENABLE/HALT presses return the physical switch to ENABLE");
    assert.strictEqual(toggled.CPU.runState, 3,
        "returning the switch to ENABLE does not resume a guest halted by the first press");
    assert.strictEqual(toggled.events.filter(function (e) { return e === "flushConsole"; }).length, 1,
        "only the transition into HALT flushes the console");
    assert.strictEqual(toggled.events.filter(function (e) { return e === "hum.update"; }).length, 2,
        "each switch movement refreshes the ambient hum");
})();


(function rebootExitsHostPauseBeforeResetAndBootstrap() {
    const panelSource = fs.readFileSync(
        path.join(__dirname, "..", "src", "pdp11-panel.js"), "utf8");
    const start = panelSource.indexOf("function doReboot(forceBoot) {");
    const end = panelSource.indexOf("\n  // The operator console page", start);
    assert.ok(start >= 0 && end > start, "machine reboot command is present");
    const factory = panelSource.slice(start, end);

    function invoke(forceBoot, bootDevice, withPauseControl) {
        const events = [];
        const CPU = { runState: 0 };
        const sandbox = {
            CPU,
            STATE_HALT: 3,
            g60Console: { writeChar: function (value) {
                events.push(["console.writeChar", value]);
            } },
            flushG60Console: function () { events.push("console.flush"); },
            resetPanelControls: function () { events.push("panel.reset"); },
            Config: { get: function () { return { bootDevice: bootDevice }; } },
            boot: function () { events.push("boot"); },
            window: {
                yapdpMachineControl: {
                    halt: function () { events.push("machine.halt"); CPU.runState = 3; }
                },
                __yapdpFlushAndResetDisks: function () { events.push("disks.flush-reset"); }
            }
        };
        if (withPauseControl) {
            sandbox.EmulationControl = {
                resume: function () { events.push("host.resume"); }
            };
        }
        vm.runInNewContext(factory, sandbox);
        vm.runInNewContext("this.doReboot = doReboot;", sandbox);
        sandbox.doReboot(forceBoot);
        return { CPU, events };
    }

    const reboot = invoke(false, "none", true);
    assert.deepStrictEqual(reboot.events, [
        "host.resume",
        ["console.writeChar", 10],
        "console.flush",
        "disks.flush-reset",
        "panel.reset",
        "machine.halt"
    ], "plain reboot resumes host execution before synchronous reset work");
    assert.strictEqual(reboot.CPU.runState, 3,
        "plain reboot without a configured Boot ROM leaves the guest halted");
    assert.ok(reboot.events.includes("machine.halt"), "plain reboot delegates HALT to Machine Control");

    const bootstrap = invoke(true, "none", true);
    assert.strictEqual(bootstrap.events[0], "host.resume",
        "Bootstrap now! also exits host pause first");
    assert.ok(bootstrap.events.includes("boot"),
        "forceBoot starts the bootstrap even with an empty automatic Boot ROM setting");

    const automatic = invoke(false, "rk", true);
    assert.ok(automatic.events.includes("boot"),
        "plain reboot starts the configured Boot ROM");

    const withoutPauseModule = invoke(false, "none", false);
    assert.deepStrictEqual(withoutPauseModule.events, [
        ["console.writeChar", 10],
        "console.flush",
        "disks.flush-reset",
        "panel.reset",
        "machine.halt"
    ], "reboot remains compatible when host pause coordination is unavailable");
})();



(function powerLockSelectsAndCyclesAllThreePositions() {
    const panelSource = fs.readFileSync(
        path.join(__dirname, "..", "src", "pdp11-panel.js"), "utf8");
    const start = panelSource.indexOf("var powerStates = { off: -1, run: 0, lock: 1 };");
    const end = panelSource.indexOf(
        "// --- Front-panel state (machine-state persistence)", start);
    assert.ok(start >= 0 && end > start, "POWER LOCK control implementation is present");
    const factory = panelSource.slice(start, end);

    function createHarness(initialPosition) {
        const events = [];
        const panel = { powerSwitch: initialPosition };
        const CPU = { runState: 0 };
        const labels = {};
        ["off", "run", "lock"].forEach(function (state) {
            labels[state] = {
                handlers: {},
                getAttribute: function (name) {
                    return name === "data-power-state" ? state : null;
                },
                addEventListener: function (name, handler) {
                    this.handlers[name] = handler;
                }
            };
        });
        const lock = {
            handlers: {},
            addEventListener: function (name, handler) {
                this.handlers[name] = handler;
            }
        };
        const key = { style: {} };
        const sandbox = {
            panel, CPU, STATE_HALT: 3,
            document: {
                querySelectorAll: function (selector) {
                    return selector === ".lockPanelPos"
                        ? [labels.off, labels.run, labels.lock] : [];
                },
                querySelector: function (selector) {
                    return selector === ".lock" ? lock : null;
                },
                getElementById: function (id) {
                    return id === "key" ? key : null;
                }
            },
            window: {
                applyMachinePower: function (powerOn) {
                    events.push(["applyMachinePower", powerOn]);
                    panel.powerSwitch = powerOn ? 0 : -1;
                    if (!powerOn) CPU.runState = 3;
                },
                playComputerButton: function () { events.push("computer.click"); }
            }
        };
        vm.runInNewContext(factory, sandbox);
        return {
            panel, CPU, events, key, labels, lock,
            clickLabel: function (state) {
                labels[state].handlers.click.call(labels[state], {});
            },
            clickKey: function (shiftKey) {
                lock.handlers.click.call(lock, {
                    shiftKey: !!shiftKey,
                    target: { closest: function () { return null; } }
                });
            },
            clickOverLabel: function () {
                lock.handlers.click.call(lock, {
                    shiftKey: false,
                    target: { closest: function (selector) {
                        return selector === ".lockPanelPos" ? {} : null;
                    } }
                });
            }
        };
    }

    const forward = createHarness(-1);
    forward.clickKey(false);
    assert.strictEqual(forward.panel.powerSwitch, 0,
        "plain key click advances OFF to POWER");
    forward.clickKey(false);
    assert.strictEqual(forward.panel.powerSwitch, 1,
        "plain key click advances POWER to LOCK without powering off");
    forward.clickKey(false);
    assert.strictEqual(forward.panel.powerSwitch, -1,
        "plain key click wraps LOCK to OFF");
    assert.strictEqual(forward.CPU.runState, 3,
        "the transition to OFF halts the guest CPU");

    const reverse = createHarness(-1);
    reverse.clickKey(true);
    assert.strictEqual(reverse.panel.powerSwitch, 1,
        "Shift-click moves OFF backward to LOCK");
    reverse.clickKey(true);
    assert.strictEqual(reverse.panel.powerSwitch, 0,
        "Shift-click moves LOCK backward to POWER");
    reverse.clickKey(true);
    assert.strictEqual(reverse.panel.powerSwitch, -1,
        "Shift-click moves POWER backward to OFF");

    const selected = createHarness(-1);
    selected.clickLabel("lock");
    assert.strictEqual(selected.panel.powerSwitch, 1,
        "direct LOCK selection keeps power on while selecting the locked position");
    assert.strictEqual(selected.key.style.transform, "rotate(45deg)");
    assert.deepStrictEqual(selected.events.filter(function (event) {
        return Array.isArray(event) && event[0] === "applyMachinePower";
    }), [["applyMachinePower", true]],
        "selecting LOCK powers on the machine exactly once");
    selected.clickLabel("lock");
    assert.strictEqual(selected.events.filter(function (event) {
        return event === "computer.click";
    }).length, 1,
        "selecting the already active position does not play another key sound");
    selected.clickLabel("run");
    assert.strictEqual(selected.panel.powerSwitch, 0,
        "direct POWER selection unlocks the panel without changing power state");
    selected.clickLabel("off");
    assert.strictEqual(selected.panel.powerSwitch, -1);
    assert.strictEqual(selected.CPU.runState, 3);

    const bubbling = createHarness(0);
    bubbling.clickOverLabel();
    assert.strictEqual(bubbling.panel.powerSwitch, 0,
        "the key's cycle handler does not override a direct label click");
    assert.ok(!bubbling.events.includes("computer.click"),
        "a bubbled label click is not treated as a second key press");

    assert.strictEqual(forward.events.filter(function (event) {
        return event === "computer.click";
    }).length, 3, "each physical key cycle produces one click sound");
})();

console.log("machine-control-characterization.test.js: all tests passed");
