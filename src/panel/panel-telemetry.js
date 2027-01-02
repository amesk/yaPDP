/*
 * panel/panel-telemetry.js — pure projection of PDP-11/70 operator-panel lamps.
 *
 * The projection describes what the operator panel displays. It does not
 * mutate machine or panel state and has no presentation dependencies.
 */
(function (global) {
    "use strict";

    function projectPanelTelemetry(cpu, panel) {
        if (!cpu || !panel) {
            throw new TypeError("panel telemetry requires CPU and operator-panel state");
        }

        let addressLights;
        let displayLights;
        let statusLights;

        if (panel.powerSwitch < 0) {
            addressLights = 0;
            displayLights = 0;
            statusLights = 0;
        } else if (panel.lampTest) {
            addressLights = 0x3fffff;
            displayLights = 0xffff;
            statusLights = 0x3ffffff;
        } else {
            addressLights = panel.rotary0 === 1
                ? cpu.displayPhysical & 0x3fffff
                : cpu.displayAddress;

            switch (panel.rotary1) {
                case 0:
                    displayLights = cpu.displayDataPaths;
                    break;
                case 1:
                    displayLights = cpu.displayMicroAdrs;
                    break;
                case 2:
                    displayLights = cpu.displayRegister;
                    break;
                case 3:
                    displayLights = cpu.displayBusReg;
                    break;
            }

            statusLights = (0x400000 << panel.rotary1) |
                (0x4000 << panel.rotary0) | 0x3000 |
                (cpu.mmuEnable ? ((cpu.MMR3 & 0x10) ? 1 : 2) : 4) |
                (cpu.mmuLastPage & 8) |
                panel.LIGHTS_STATE[cpu.runState] |
                panel.LIGHTS_MODE[cpu.mmuMode] |
                ((cpu.displayPhysical & 0x400000) >>> 12);
        }

        return { addressLights, displayLights, statusLights };
    }

    const api = { projectPanelTelemetry: projectPanelTelemetry };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    if (global) global.yapdpPanelTelemetry = api;
})(typeof window !== "undefined" ? window : globalThis);
