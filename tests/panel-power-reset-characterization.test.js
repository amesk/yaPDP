"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const root = path.join(__dirname, "..");
const panelSource = fs.readFileSync(path.join(root, "src/pdp11-panel.js"), "utf8");
const appSource = fs.readFileSync(path.join(root, "src/pdp11-app.js"), "utf8");
function extract(source, start, end, name) {
    const a = source.indexOf(start), b = source.indexOf(end, a);
    assert.ok(a >= 0 && b > a, name + " source range exists");
    return source.slice(a, b);
}
(function resetControls() {
    const panel = { powerSwitch:-1, rotary0:6, rotary1:2, lampTest:1, halt:1, step:1, autoIncr:3 };
    const calls = [], key = {style:{}}, r0 = {style:{}}, r1 = {style:{}};
    const selectors = {
        "[data-action=\"enableHalt\"]":{}, "[data-action=\"step\"]":{},
        ".switch.white":{}, ".rotaryTopPanel .rotarySwitch":r0,
        ".rotaryBottomPanel .rotarySwitch":r1
    };
    const sb = { panel,
        moveSwitch:(el,pos)=>calls.push(["move",pos]),
        document:{
            querySelector:q=>selectors[q] || null,
            querySelectorAll:q=>(assert.strictEqual(q,".switch[data-weight]"),[{},{}]),
            getElementById:id=>(assert.strictEqual(id,"key"),key)
        },
        window:{
            applyMachinePower:(on,skip)=>calls.push(["power",on,skip]),
            yapdpMachinePanel:{
                getState:()=>Object.assign({}, panel),
                resetControls:()=>{
                calls.push(["resetControls"]);
                panel.halt=0; panel.step=0; panel.lampTest=0;
                panel.rotary0=0; panel.rotary1=0; panel.autoIncr=0;
                panel.powerSwitch=0;
                return true;
            }},
            Hum:{update:()=>calls.push(["hum"])}
        }
    };
    const setPower=extract(panelSource,"  function setPowerState(state, skipAutoBoot) {","\n\n  var lockPos","setPowerState");
    const reset=extract(panelSource,"  function resetPanelControls() {","\n\n  function doReboot","resetPanelControls");
    vm.runInNewContext("var powerStates={off:-1,run:0,lock:1};\n"+setPower+"\n"+reset+"\nresetPanelControls();",sb);
    assert.deepStrictEqual([panel.halt,panel.step,panel.lampTest,panel.rotary0,panel.rotary1,panel.autoIncr,panel.powerSwitch],[0,0,0,0,0,0,0]);
    assert.deepStrictEqual(calls.filter(x=>x[0]==="resetControls"),[["resetControls"]]);
    assert.deepStrictEqual(calls.filter(x=>x[0]==="power"),[["power",true,true]]);
    assert.deepStrictEqual(calls.filter(x=>x[0]==="move"),[["move",0],["move",0],["move",0],["move",0],["move",0]]);
    assert.strictEqual(r0.style.transform,"rotate(-45deg)");
    assert.strictEqual(r1.style.transform,"rotate(-45deg)");
    assert.strictEqual(key.style.transform,"rotate(-45deg)");
    assert.deepStrictEqual(calls.filter(x=>x[0]==="hum"),[["hum"]]);
})();
(function powerDetent() {
    const panel={powerSwitch:0}, calls=[], key={style:{}};
    const sb={panel,document:{getElementById:()=>key},window:{applyMachinePower:(on,skip)=>{calls.push([on,skip]);panel.powerSwitch=on?0:-1;}}};
    const setPower=extract(panelSource,"  function setPowerState(state, skipAutoBoot) {","\n\n  var lockPos","setPowerState");
    vm.runInNewContext("var powerStates={off:-1,run:0,lock:1};\n"+setPower+"\nsetPowerState('lock');setPowerState('off');",sb);
    assert.deepStrictEqual(calls,[[true,false],[false,false]]);
    assert.strictEqual(panel.powerSwitch,-1);
    assert.strictEqual(key.style.transform,"rotate(-135deg)");
})();
(function appPowerTransition() {
    const panel={powerSwitch:-1}, CPU={runState:0}, calls=[];
    let config={bootDevice:"interactive@"};
    const sb={panel,CPU,STATE_HALT:3,document:{getElementById:()=>({style:{}})},
        window:{Hum:{update:()=>calls.push("hum")},PanelLed:{update:()=>calls.push("led")}},
        Config:{get:()=>config,set:v=>{config=Object.assign({},config,v);calls.push(["config",v]);}},
        boot:()=>calls.push("boot")};
    const apply=extract(appSource,"function applyMachinePower(powerOn, skipAutoBoot) {","\nwindow.applyMachinePower = applyMachinePower;","applyMachinePower");
    vm.runInNewContext(apply+"\napplyMachinePower(true,false);",sb);
    assert.strictEqual(panel.powerSwitch,0);
    assert.ok(calls.includes("boot"));
    assert.ok(calls.some(x=>Array.isArray(x)&&x[0]==="config"&&x[1].powerOn===true));
    calls.length=0; panel.powerSwitch=-1;
    vm.runInNewContext("applyMachinePower(true,true);",sb);
    assert.ok(!calls.includes("boot"),"skipAutoBoot suppresses duplicate boot");
    calls.length=0;
    vm.runInNewContext("applyMachinePower(false,false);",sb);
    assert.strictEqual(panel.powerSwitch,-1);
    assert.strictEqual(CPU.runState,3);
})();
console.log("Panel power/reset characterization tests: all passed");
