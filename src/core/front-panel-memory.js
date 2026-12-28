(function (root, factory) {
    var api = factory();
    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.yapdpCore = root.yapdpCore || {};
        root.yapdpCore.createFrontPanelMemoryAccess =
            api.createFrontPanelMemoryAccess;
    }
})(typeof window !== "undefined" ? window :
    (typeof globalThis !== "undefined" ? globalThis : this), function () {
    "use strict";

    function createFrontPanelMemoryAccess(options) {
        if (!options || !options.cpu || !options.panel ||
            typeof options.readWordByVirtual !== "function" ||
            typeof options.writeWordByVirtual !== "function" ||
            typeof options.readWordByPhysical !== "function" ||
            typeof options.writeWordByPhysical !== "function" ||
            typeof options.readPSW !== "function" ||
            typeof options.writePSW !== "function") {
            throw new TypeError(
                "Front-panel memory access requires CPU, panel and memory accessors");
        }

        var CPU = options.cpu;
        var panel = options.panel;
        var CPU_TYPE = options.cpuType;
        var IOBASE_18BIT = options.IOBASE_18BIT;
        var IOBASE_22BIT = options.IOBASE_22BIT;
        var IOBASE_UNIBUS = options.IOBASE_UNIBUS;
        var MAX_MEMORY = options.MAX_MEMORY;

        function examineDeposit(data) {
            var result;
            var autoMask = data < 0 ? 1 : 2;
            var trapState = CPU.trapPSW;

            // Suppress traps during the panel memory access, as the legacy
            // front-panel operation did.
            CPU.trapPSW = -2;

            if (panel.rotary0 >= 1 && panel.rotary0 <= 6) {
                // Virtual address mode.
                if (panel.autoIncr & autoMask) {
                    CPU.displayAddress += 2;
                }
                CPU.displayAddress &= 0xffff;
                CPU.displayAddress |=
                    [0, 0, 0, 0, 0x10000, 0x10000, 0x10000, 0][panel.rotary0];
                CPU.mmuMode = [0, 0, 1, 3, 3, 1, 0, 0][panel.rotary0];

                if (data < 0) {
                    result = options.readWordByVirtual(CPU.displayAddress);
                } else {
                    data &= 0xffff;
                    result = options.writeWordByVirtual(CPU.displayAddress, data);
                    if (result >= 0) {
                        result = data;
                    }
                }
                CPU.displayAddress &= 0xffff;
            } else {
                // Physical address mode.
                CPU.displayAddress &= 0x3fffff;
                if (CPU_TYPE !== 70 && CPU.displayAddress >= IOBASE_18BIT) {
                    CPU.displayAddress |= IOBASE_22BIT;
                }

                if (panel.autoIncr & autoMask) {
                    if (CPU.displayAddress >= 0o17777700 &&
                        CPU.displayAddress <= 0o17777717) {
                        CPU.displayAddress++;
                        if (CPU.displayAddress >= 0o17777720) {
                            CPU.displayAddress = 0o17777700;
                        }
                    } else {
                        CPU.displayAddress += 2;
                    }
                }

                CPU.displayAddress &= 0x3fffff;
                if (CPU.displayAddress < IOBASE_UNIBUS &&
                    ((CPU.displayAddress & 1) ||
                        CPU.displayAddress >= MAX_MEMORY)) {
                    CPU.displayAddress |= 0x400000;
                } else if (data < 0) {
                    result = options.readWordByPhysical(CPU.displayAddress);
                } else {
                    data &= 0xffff;
                    result = options.writeWordByPhysical(CPU.displayAddress, data);
                    if (result >= 0) {
                        result = data;
                    } else if (CPU.displayAddress === 0o17777776) {
                        // A PSW write reports an error even though it takes effect.
                        result = options.readPSW();
                    }
                }
            }

            CPU.trapPSW = trapState;
            options.writePSW(CPU.PSW);

            if (result >= 0) {
                panel.autoIncr = autoMask;
                CPU.displayDataPaths = result;
            } else {
                panel.autoIncr = 0;
            }
        }

        return { examineDeposit: examineDeposit };
    }

    return { createFrontPanelMemoryAccess: createFrontPanelMemoryAccess };
});
