(function (root, factory) {
    var api = factory();
    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.yapdpPanelController = api;
    }
})(typeof window !== "undefined" ? window :
    (typeof globalThis !== "undefined" ? globalThis : this), function () {
    "use strict";

    function createPanelController(options) {
        if (!options || !options.state ||
            typeof options.state.rotary0 !== "number" ||
            typeof options.state.rotary1 !== "number" ||
            typeof options.state.autoIncr !== "number") {
            throw new TypeError("a panel state model is required");
        }

        var state = options.state;
        var machine = options.machine || null;
        var telemetryProvider = typeof options.getTelemetry === "function"
            ? options.getTelemetry : null;

        function getState() {
            if (typeof state.getState !== "function") {
                throw new TypeError("panel state model must support getState()");
            }
            return state.getState();
        }

        function getTelemetry() {
            if (!telemetryProvider) {
                throw new Error("panel telemetry provider is unavailable");
            }
            var telemetry = telemetryProvider();
            if (!telemetry || typeof telemetry !== "object" || Array.isArray(telemetry)) {
                throw new TypeError("panel telemetry provider must return an object");
            }
            // Current telemetry is a flat set of numeric lamp masks. Return a
            // fresh object so renderers cannot mutate the provider's snapshot.
            var snapshot = {};
            Object.keys(telemetry).forEach(function (name) {
                snapshot[name] = telemetry[name];
            });
            return snapshot;
        }

        function canAccessMemory() {
            return !!machine &&
                typeof machine.isHalted === "function" &&
                typeof machine.examineDeposit === "function" &&
                state.powerSwitch === 0 &&
                machine.isHalted();
        }

        function continueMachine() {
            if (!machine ||
                typeof machine.isHalted !== "function" ||
                typeof machine.run !== "function" ||
                typeof machine.step !== "function" ||
                state.powerSwitch !== 0 ||
                !machine.isHalted()) {
                return false;
            }

            if (state.halt) {
                machine.step();
            } else {
                machine.run();
            }
            return true;
        }

        function start(address) {
            if (!machine ||
                typeof machine.isHalted !== "function" ||
                typeof machine.start !== "function" ||
                state.powerSwitch !== 0 ||
                !machine.isHalted()) {
                return false;
            }

            machine.start(address, !state.halt);
            return true;
        }

        function loadAddressFromSwitches() {
            if (!machine || typeof machine.loadAddressFromSwitches !== "function") {
                return false;
            }
            machine.loadAddressFromSwitches();
            state.autoIncr = 0;
            return true;
        }

        function setSwitchRegister(value) {
            if (typeof value !== "number" || !isFinite(value)) {
                throw new TypeError("switch register must be a finite number");
            }
            if (Math.floor(value) !== value || value < 0 || value > 0xffff) {
                throw new RangeError("switch register must be an unsigned 16-bit value");
            }
            if (!machine || typeof machine.setSwitchRegister !== "function") {
                return false;
            }
            machine.setSwitchRegister(value);
            return value;
        }

        function toggleDataBit(bit) {
            if (typeof bit !== "number" || !isFinite(bit)) {
                throw new TypeError("data switch bit must be a finite number");
            }
            if (Math.floor(bit) !== bit || bit < 0 || bit > 15) {
                throw new RangeError("data switch bit must be between 0 and 15");
            }
            if (!machine || typeof machine.getSwitchRegister !== "function") {
                return false;
            }
            var value = machine.getSwitchRegister();
            if (typeof value !== "number" || !isFinite(value) ||
                Math.floor(value) !== value || value < 0 || value > 0xffff) {
                throw new RangeError("machine returned an invalid switch register");
            }
            return setSwitchRegister(value ^ (1 << bit));
        }

        function examine() {
            if (!canAccessMemory()) {
                return false;
            }
            machine.examineDeposit(-1);
            return true;
        }

        function deposit(value) {
            if (!canAccessMemory()) {
                return false;
            }
            machine.examineDeposit(value);
            return true;
        }

        // Reset only operator-owned state. Machine power transitions, device
        // reset, disk flushing and bootstrap selection belong to their
        // respective application/runtime services.
        function resetControls() {
            if (!machine || typeof machine.setSwitchRegister !== "function") {
                return false;
            }
            if (typeof state.reset !== "function") {
                throw new TypeError("panel state model must support reset()");
            }

            // Delegate the CPU-owned switch register before changing the
            // panel model, so a failed adapter operation cannot leave a
            // partially reset operator state.
            machine.setSwitchRegister(0);
            state.reset();
            return true;
        }

        function rotate(index, direction) {
            if (index !== 0 && index !== 1) {
                throw new RangeError("rotary index must be 0 or 1");
            }
            if (direction !== -1 && direction !== 1) {
                throw new RangeError("rotary direction must be -1 or 1");
            }

            var field = index === 0 ? "rotary0" : "rotary1";
            var positions = index === 0 ? 8 : 4;
            state[field] = (state[field] + direction + positions) % positions;
            state.autoIncr = 0;
            return state[field];
        }

        function toggle(name) {
            if (name !== "lampTest" && name !== "halt" && name !== "step") {
                throw new RangeError("unknown panel toggle: " + name);
            }
            state[name] = 1 - state[name];
            return state[name];
        }

        return {
            getState: getState,
            getTelemetry: getTelemetry,
            rotate: rotate,
            toggle: toggle,
            continue: continueMachine,
            start: start,
            loadAddressFromSwitches: loadAddressFromSwitches,
            setSwitchRegister: setSwitchRegister,
            toggleDataBit: toggleDataBit,
            examine: examine,
            deposit: deposit,
            resetControls: resetControls
        };
    }

    return { createPanelController: createPanelController };
});
