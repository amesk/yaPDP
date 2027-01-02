"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const source = fs.readFileSync(path.join(__dirname, "..", "src/pdp11-panel.js"), "utf8");

function extract(start, end, label) {
    const a = source.indexOf(start), b = source.indexOf(end, a);
    assert.ok(a >= 0 && b > a, label + " source range exists");
    return source.slice(a, b);
}

function createHarness(options) {
    options = options || {};
    const events = [];
    const panel = { powerSwitch:-1, rotary0:5, rotary1:2, lampTest:1, halt:1, step:1, autoIncr:7 };
    const selectors = {
        "[data-action=\"enableHalt\"]": {}, "[data-action=\"step\"]": {},
        ".switch.white": {}, ".rotaryTopPanel .rotarySwitch": {style:{}},
        ".rotaryBottomPanel .rotarySwitch": {style:{}}
    };
    const sb = {
        panel, CPU:{runState:0}, STATE_HALT:3,
        moveSwitch:(_el,pos)=>events.push(["switch.move",pos]),
        EmulationControl:{resume:()=>events.push("host.resume")},
        g60Console:{writeChar:v=>events.push(["console.write",v])},
        flushG60Console:()=>events.push("console.flush"),
        Config:{get:()=>({bootDevice:options.bootDevice === undefined ? "rk" : options.bootDevice})},
        boot:()=>events.push("boot"),
        document:{
            querySelector:q=>selectors[q] || null,
            querySelectorAll:q=>(assert.strictEqual(q,".switch[data-weight]"),[{},{}]),
            getElementById:id=>(assert.strictEqual(id,"key"),{style:{}})
        },
        window:{
            __yapdpFlushAndResetDisks:options.diskFlush || (()=>{events.push("disk.flush");return Promise.resolve();}),
            applyMachinePower:(on,skip)=>{events.push(["power.apply",on,skip]);panel.powerSwitch=on?0:-1;},
            yapdpMachinePanel:{
                getState:()=>Object.assign({}, panel),
                resetControls:()=>{
                events.push("panel.resetControls");
                panel.halt=0; panel.step=0; panel.lampTest=0;
                panel.rotary0=0; panel.rotary1=0; panel.autoIncr=0;
                panel.powerSwitch=0;
                return true;
            }},
            yapdpMachineControl:{halt:()=>{events.push("machine.halt");sb.CPU.runState=3;}},
            Hum:{update:()=>events.push("hum.update")}
        }
    };
    const setPower=extract("  function setPowerState(state, skipAutoBoot) {","\n\n  var lockPos","setPowerState");
    const reset=extract("  function resetPanelControls() {","\n\n  function doReboot","resetPanelControls");
    const reboot=extract("  function doReboot(forceBoot) {","\n\n  // The operator console page","doReboot");
    vm.runInNewContext("var powerStates={off:-1,run:0,lock:1};\n"+setPower+"\n"+reset+"\n"+reboot,sb);
    return {events,panel,CPU:sb.CPU,run:force=>vm.runInNewContext("doReboot("+!!force+");",sb)};
}

(async function () {
    let resolveFlush;
    const pending = new Promise(resolve=>{resolveFlush=resolve;});
    const harness = createHarness({diskFlush:()=>{harness.events.push("disk.flush");return pending;}});
    harness.run(false);
    const e=harness.events;
    assert.deepStrictEqual(e.slice(0,4),["host.resume",["console.write",10],"console.flush","disk.flush"]);
    const resetIndex=e.indexOf("panel.resetControls");
    const powerIndex=e.findIndex(x=>Array.isArray(x)&&x[0]==="power.apply");
    const bootIndex=e.indexOf("boot");
    assert.ok(resetIndex >= 0,"reboot delegates operator reset to Panel Controller");
    assert.ok(powerIndex > resetIndex,"power synchronization follows panel-state reset");
    assert.ok(e[powerIndex][1]===true&&e[powerIndex][2]===true,
        "reboot requests powered-on state without triggering a second auto-boot");
    assert.ok(bootIndex > powerIndex,
        "bootstrap selection follows panel reset and power synchronization");
    assert.deepStrictEqual([harness.panel.halt,harness.panel.step,harness.panel.lampTest,harness.panel.rotary0,harness.panel.rotary1,harness.panel.autoIncr,harness.panel.powerSwitch],[0,0,0,0,0,0,0]);
    resolveFlush();
    await pending;

    const noBoot=createHarness({bootDevice:"none"});
    noBoot.run(false);
    assert.ok(!noBoot.events.includes("boot"));
    assert.ok(noBoot.events.includes("machine.halt"));

    const forced=createHarness({bootDevice:"none"});
    forced.run(true);
    assert.ok(forced.events.includes("boot"));
    console.log("Panel reboot orchestration characterization tests: all passed");
})().catch(error=>{console.error(error);process.exitCode=1;});
