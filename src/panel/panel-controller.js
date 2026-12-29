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
            rotate: rotate,
            toggle: toggle,
            continue: continueMachine,
            start: start,
            loadAddressFromSwitches: loadAddressFromSwitches,
            examine: examine,
            deposit: deposit
        };
    }

    return { createPanelController: createPanelController };
});
