/*
 * drive-mechanics.js — media and motor lifecycle for physical disk drives.
 *
 * This module is deliberately independent of Web Audio and guest I/O timing.
 * It records confirmed media, first access and the desired motor state; browser
 * adapters may render those transitions as sound or, later, timed mechanics.
 */
"use strict";

(function (root, factory) {
    var DriveMechanics = factory();
    if (typeof module !== "undefined" && module.exports) module.exports = DriveMechanics;
    if (root) {
        root.yapdpCore = root.yapdpCore || {};
        root.yapdpCore.DriveMechanics = DriveMechanics;
    }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
    var DRIVE_RE = /^(rk|rp|rl|ra)[0-7]$/;

    function normalizeDrive(driveId) {
        var key = String(driveId || "").toLowerCase();
        return DRIVE_RE.test(key) ? key : null;
    }

    function DriveMechanics() {
        this._drives = Object.create(null);
        this._generation = 0;
    }

    DriveMechanics.prototype._state = function (driveId) {
        var key = normalizeDrive(driveId);
        if (!key) return null;
        if (!this._drives[key]) {
            this._drives[key] = {
                driveId: key, mediaId: null, mediaPresent: false,
                accessed: false, motorRunning: false, generation: this._generation
            };
        }
        return this._drives[key];
    };

    DriveMechanics.prototype._transition = function (state, wasRunning) {
        return {
            driveId: state.driveId, mediaId: state.mediaId,
            mediaPresent: state.mediaPresent, accessed: state.accessed,
            motorRunning: state.motorRunning,
            motorChanged: wasRunning !== state.motorRunning,
            generation: state.generation
        };
    };

    // Mounting confirms media presence but never starts the motor by itself.
    // A prior access to this same pending medium may complete the transition.
    DriveMechanics.prototype.mount = function (driveId, mediaId) {
        var state = this._state(driveId);
        if (!state || mediaId == null || String(mediaId) === "") return false;
        var wasRunning = state.motorRunning;
        var id = String(mediaId);
        if (state.mediaId !== id) {
            state.mediaId = id;
            state.accessed = false;
            state.motorRunning = false;
        }
        state.mediaPresent = true;
        if (state.accessed) state.motorRunning = true;
        state.generation = this._generation;
        return this._transition(state, wasRunning);
    };

    // Record a real guest read/write. A lazy medium may not be confirmed yet;
    // keep the access pending until mount() confirms the same media identity.
    DriveMechanics.prototype.access = function (driveId, mediaId) {
        var state = this._state(driveId);
        if (!state || mediaId == null || String(mediaId) === "") return false;
        var wasRunning = state.motorRunning;
        var id = String(mediaId);
        if (state.mediaId !== id) {
            state.mediaId = id;
            state.mediaPresent = false;
            state.accessed = false;
            state.motorRunning = false;
        }
        state.accessed = true;
        if (state.mediaPresent) state.motorRunning = true;
        state.generation = this._generation;
        return this._transition(state, wasRunning);
    };

    DriveMechanics.prototype.unmount = function (driveId) {
        var state = this._state(driveId);
        if (!state) return false;
        var wasRunning = state.motorRunning;
        state.mediaId = null;
        state.mediaPresent = false;
        state.accessed = false;
        state.motorRunning = false;
        state.generation = this._generation;
        return this._transition(state, wasRunning);
    };

    // QuickBoot replaces the machine configuration. Stop every motor and
    // clear access latches, but retain confirmed media in unchanged drives.
    // Unconfirmed lazy-load requests belong to the previous generation.
    DriveMechanics.prototype.resetConfiguration = function () {
        this._generation++;
        var changes = [];
        var self = this;
        Object.keys(this._drives).forEach(function (key) {
            var state = self._drives[key];
            var wasRunning = state.motorRunning;
            state.accessed = false;
            state.motorRunning = false;
            if (!state.mediaPresent) state.mediaId = null;
            state.generation = self._generation;
            if (wasRunning) changes.push(self._transition(state, true));
        });
        return { generation: this._generation, changes: changes };
    };

    DriveMechanics.prototype.getState = function (driveId) {
        var key = normalizeDrive(driveId);
        if (!key) return null;
        var state = this._drives[key];
        if (!state) {
            return {
                driveId: key, mediaId: null, mediaPresent: false,
                accessed: false, motorRunning: false, generation: this._generation
            };
        }
        return {
            driveId: state.driveId, mediaId: state.mediaId,
            mediaPresent: state.mediaPresent, accessed: state.accessed,
            motorRunning: state.motorRunning, generation: state.generation
        };
    };

    return DriveMechanics;
});
