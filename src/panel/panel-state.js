(function (root, factory) {
    var api = factory();
    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }
    if (root) root.yapdpPanelState = api;
})(typeof window !== "undefined" ? window :
    (typeof globalThis !== "undefined" ? globalThis : this), function () {
    "use strict";

    var FIELDS = {
        powerSwitch: [-1, 1],
        rotary0: [0, 7],
        rotary1: [0, 3],
        lampTest: [0, 1],
        halt: [0, 1],
        step: [0, 1]
    };
    var FIELD_NAMES = Object.keys(FIELDS);
    var TRANSIENT_FIELDS = {
        autoIncr: [0, 3]
    };

    function validate(name, value, range) {
        if (typeof value !== "number" || !isFinite(value)) {
            throw new TypeError(name + " must be a finite number");
        }
        if (Math.floor(value) !== value || value < range[0] || value > range[1]) {
            throw new RangeError(name + " is outside its legal range");
        }
        return value;
    }

    function createPanelState(initial) {
        if (initial !== undefined && (!initial || typeof initial !== "object")) {
            throw new TypeError("initial panel state must be an object");
        }
        var values = {
            powerSwitch: 0,
            rotary0: 0,
            rotary1: 0,
            lampTest: 0,
            halt: 0,
            step: 0,
            autoIncr: 0
        };

        FIELD_NAMES.forEach(function (name) {
            if (initial && Object.prototype.hasOwnProperty.call(initial, name)) {
                values[name] = validate(name, initial[name], FIELDS[name]);
            }
        });
        if (initial && Object.prototype.hasOwnProperty.call(initial, "autoIncr")) {
            values.autoIncr = validate("autoIncr", initial.autoIncr, TRANSIENT_FIELDS.autoIncr);
        }

        var state = {};
        FIELD_NAMES.concat(["autoIncr"]).forEach(function (name) {
            var range = FIELDS[name] || TRANSIENT_FIELDS[name];
            Object.defineProperty(state, name, {
                enumerable: true,
                configurable: false,
                get: function () { return values[name]; },
                set: function (value) { values[name] = validate(name, value, range); }
            });
        });

        Object.defineProperties(state, {
            getState: {
                enumerable: false,
                value: function () {
                    var copy = {};
                    FIELD_NAMES.concat(["autoIncr"]).forEach(function (name) {
                        copy[name] = values[name];
                    });
                    return copy;
                }
            },
            getPersistentState: {
                enumerable: false,
                value: function () {
                    var copy = {};
                    FIELD_NAMES.forEach(function (name) { copy[name] = values[name]; });
                    return copy;
                }
            },
            reset: {
                enumerable: false,
                value: function () {
                    FIELD_NAMES.concat(["autoIncr"]).forEach(function (name) {
                        values[name] = 0;
                    });
                }
            }
        });
        return state;
    }

    function createPanelFacade(state, presentation) {
        if (!state || typeof state.getState !== "function") {
            throw new TypeError("a panel state model is required");
        }
        var facade = {};
        if (presentation !== undefined) {
            if (!presentation || typeof presentation !== "object") {
                throw new TypeError("panel presentation fields must be an object");
            }
            Object.keys(presentation).forEach(function (name) {
                if (FIELD_NAMES.indexOf(name) !== -1 || name === "autoIncr") {
                    throw new TypeError("presentation field conflicts with panel state: " + name);
                }
                facade[name] = presentation[name];
            });
        }
        FIELD_NAMES.concat(["autoIncr"]).forEach(function (name) {
            Object.defineProperty(facade, name, {
                enumerable: true,
                configurable: false,
                get: function () { return state[name]; },
                set: function (value) { state[name] = value; }
            });
        });
        return facade;
    }

    return {
        PERSISTENT_FIELDS: FIELD_NAMES.slice(),
        createPanelState: createPanelState,
        createPanelFacade: createPanelFacade
    };
});
