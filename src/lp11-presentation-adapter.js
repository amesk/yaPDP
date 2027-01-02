/*
 * lp11-presentation-adapter.js — browser presentation for LP11 READY state.
 *
 * The guest LP11 device owns registers, interrupts and paper state. This
 * adapter owns only the browser READY indicator and sidebar activity lamp.
 * It is deliberately dependency-injected so its lifecycle is testable in Node.
 */
(function (global) {
    "use strict";

    class Lp11ReadyPresentation {
        constructor({ printer = null, led = null, navActivity = null,
                      setInterval: schedule = null, clearInterval: cancel = null,
                      intervalMs = 120 } = {}) {
            if (typeof schedule !== "function" || typeof cancel !== "function") {
                throw new TypeError("LP11 presentation requires interval functions");
            }
            if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
                throw new RangeError("LP11 presentation interval must be positive");
            }
            this.printer = printer;
            this.led = led;
            this.navActivity = navActivity;
            this.schedule = schedule;
            this.cancel = cancel;
            this.intervalMs = intervalMs;
            this.timer = null;
            this.disposed = false;
        }

        tick() {
            if (this.disposed) return;
            const busy = !!(this.printer &&
                typeof this.printer.isBusy === "function" &&
                this.printer.isBusy());
            if (this.led && this.led.classList &&
                typeof this.led.classList.contains === "function" &&
                typeof this.led.classList.toggle === "function" &&
                this.led.classList.contains("busy") !== busy) {
                this.led.classList.toggle("busy", busy);
            }
            if (this.navActivity && typeof this.navActivity.set === "function") {
                this.navActivity.set("printer", busy);
            }
        }

        start() {
            if (this.disposed) throw new Error("LP11 presentation is disposed");
            if (this.timer !== null) return this;
            this.timer = this.schedule(() => this.tick(), this.intervalMs);
            return this;
        }

        dispose() {
            if (this.disposed) return;
            this.disposed = true;
            if (this.timer !== null) {
                this.cancel(this.timer);
                this.timer = null;
            }
        }
    }

    const api = { Lp11ReadyPresentation };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    if (typeof window !== "undefined") {
        window.yapdpCore = window.yapdpCore || {};
        window.yapdpCore.Lp11ReadyPresentation = Lp11ReadyPresentation;
    }
})(typeof window !== "undefined" ? window : globalThis);
