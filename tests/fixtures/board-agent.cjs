#!/usr/bin/env node
// Protocol stand-in for the isolated daemon and paired Board tests. No provider or network.
const fs = require("node:fs");
if (!process.env.VM_RECEIPTS) throw Error("Fixture requires an isolated receipt log");
const emit = (message) => console.log(JSON.stringify(message));
const finishClaude = () => {
  emit({type:"assistant",message:{content:[{type:"text",text:"Claude finished"}]}});
  emit({type:"result",subtype:"success",is_error:false,result:"Claude finished"});
};
let held;
const received = (agent, prompt) => {
  fs.appendFileSync(process.env.VM_RECEIPTS, JSON.stringify({agent, model, effort: model === "orchestrator" ? null : effort, mode, prompt, cwd: process.cwd()}) + "\n");
  fs.writeFileSync("answer.txt", agent);
};
const gemini = process.argv[2] === "acp";
let model = gemini ? "neon" : "gpt-6.2-sol", effort = "medium", mode = gemini ? "default" : "workspace-write";
const configOptions = () => gemini ? [
  {id:"model",currentValue:model,options:["neon","carbon","orchestrator"].map(value=>({value}))},
  ...(model==="orchestrator" ? [] : [{id:"thought_level",currentValue:effort,
    options:(model==="neon" ? ["medium","high","xhigh"] : ["medium","high"]).map(value=>({value}))}]),
] : [
  {id:"model",currentValue:model,options:[{value:"gpt-6.3-astra"},{value:"gpt-6.2-sol"}]},
  {id:"reasoning_effort",currentValue:effort,options:[{value:"medium"},...(model==="gpt-6.3-astra"?[{value:"persistent"}]:[])]}
];
const commands = require("node:readline").createInterface({input:process.stdin});
// Keep a retired child around long enough for the next settings request to arrive.
if (gemini) commands.on("close", () => setTimeout(() => {}, 250));
commands.on("line", (line) => {
  const m = JSON.parse(line);
  const answer = (result) => emit({jsonrpc:"2.0",id:m.id,result});
  if (m.type === "control_request") return emit({type:"control_response", response:{subtype:"success",request_id:m.request_id,response:{}}});
  if (m.type === "user") {
    received("claude");
    emit({type:"system",subtype:"init",session_id:"s",model:"fake"});
    if (JSON.stringify(m.message.content).includes("Verify the final approval")) {
      return emit({type:"control_request",request_id:"last-review",request:{
        subtype:"can_use_tool",tool_name:"Bash",tool_use_id:"last-command",input:{command:"git status"},
        description:"Review the last change?"
      }});
    }
    return finishClaude();
  }
  if (m.type === "control_response" && m.response.request_id === "last-review") {
    fs.writeFileSync(process.env.VM_RECEIPTS + ".permission", m.response.response.behavior);
    return finishClaude();
  }
  if (m.method === "initialize") {
    const gate = process.env.VM_RECEIPTS + ".start";
    if (fs.existsSync(gate)) {
      const timer = setInterval(() => {
        if (!fs.existsSync(gate)) { clearInterval(timer); answer({protocolVersion:1}); }
      }, 25);
      return;
    }
    return answer({protocolVersion:1});
  }
  if (m.method === "session/new" || m.method === "session/load") return answer({sessionId:"test",modes:{currentModeId:mode},configOptions:configOptions()});
  if (m.method === "session/set_mode") { mode = m.params.modeId; return answer({}); }
  if (m.method === "session/set_config_option") {
    if (m.params.configId === "model" && m.params.value !== "rejected-model") model=m.params.value;
    if (m.params.configId === "reasoning_effort") effort=m.params.value;
    // Simulate an adapter falling back to its default instead of acknowledging a choice.
    if (m.params.configId === "thought_level" && m.params.value !== "high") effort=m.params.value;
    return answer({configOptions:configOptions()});
  }
  if (m.method === "session/cancel" && held) { held("cancelled"); return; }
  if (m.method === "session/prompt") {
    const prompt = m.params.prompt[0]?.text ?? "";
    received(gemini ? "antigravity" : "codex", prompt);
    // An adapter wedged on a dead stream: it never answers this turn, nor its cancel.
    if (prompt.includes("hold-deaf")) return;
    if (prompt.includes("hold-review") || prompt.includes("hold-stop")) {
      const marker = process.env.VM_RECEIPTS + (prompt.includes("hold-review") ? ".review" : ".stop");
      const timer = setInterval(() => { if (fs.existsSync(marker)) held("end_turn"); }, 25);
      held = (stopReason) => { clearInterval(timer); held = null; answer({stopReason}); };
      return;
    }
    emit({jsonrpc:"2.0",method:"session/update",params:{sessionId:"test",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:gemini ? "Gemini finished" : "Codex finished"}}}});
    return answer({stopReason:"end_turn"});
  }
});
