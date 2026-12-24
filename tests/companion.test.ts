import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, writeFile, symlink, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Companion, remainingChecks, type WatchSpec, type Watch, type CompanionData } from "../src/core/companion";
import { followArgs, savedNotes, followUp, observation } from "../src/runtime/followUp";

const hour = 3600000;
const spec: WatchSpec = {
  paths: ["末班船.md"], question: "检查时间", runtime: { agent: "pi", model: "", thinking: "" },
  trigger: "change", days: 3, limit: 3
};
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());
function setup(data?: CompanionData, run = vi.fn(async (_w: Watch, _s: AbortSignal) => "结果")) {
  let version = "1";
  const save = vi.fn(), stamp = vi.fn(() => version);
  const board = new Companion({ save, stamp, run, report: vi.fn() }, data);
  board.start();
  return { board, save, stamp, run, change(v: string) { version = v; board.modified(spec.paths[0]!); } };
}
it("keeps attention above results and reading one does not hide another", () => {
  const { board } = setup();
  board.busy(true);
  expect(board.state).toBe("writing");
  board.add({ kind:"comment", target:"a", title:"提问" });
  board.add({ kind:"comment", target:"a", title:"回复" });
  board.add({ kind:"chat", target:"b", title:"出错", attention:true });
  expect(board.state).toBe("writing");
  expect(board.hasUnread).toBe(true);
  expect(board.unread).toHaveLength(2);
  board.seen(board.unread[0]!);
  expect(board.state).toBe("writing");
  board.seen(board.unread[0]!);
  expect(board.state).toBe("writing");
  board.busy(false);
  expect(board.state).toBe("done");
  vi.advanceTimersByTime(3500);
  expect(board.state).toBe("idle");
});
it("no polling, save or note reads for unrelated changes; settles, throttles and caps checks", async () => {
  const {board, change, save, run, stamp} = setup();
  board.create({...spec,limit:1});
  for(let i=0;i<500;i++) board.modified("other.md");
  expect(save).toHaveBeenCalledTimes(1);
  expect(stamp).toHaveBeenCalledTimes(1);
  change("2");
  await vi.advanceTimersByTimeAsync(15*60000 - 1000);
  change("3");
  await vi.advanceTimersByTimeAsync(15*60000 - 1000);
  expect(run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  change("4");
  await vi.advanceTimersByTimeAsync(hour * 48);
  expect(run).toHaveBeenCalledTimes(1);
  expect(board.unread[0]?.text).toBe("结果");
});
it("does not execute duplicate saves and can pause, resume and remove results", async () => {
  const {board, change, run} = setup();
  const w = board.create(spec);
  change("2");
  await vi.advanceTimersByTimeAsync(15*60000);
  change("3");
  await vi.advanceTimersByTimeAsync(24*hour - 1);
  expect(run).toHaveBeenCalledTimes(1);
  board.pause(w);
  await vi.advanceTimersByTimeAsync(hour);
  board.resume(w);
  await vi.advanceTimersByTimeAsync(15*60000);
  expect(run).toHaveBeenCalledTimes(2);
  change("3");
  await vi.advanceTimersByTimeAsync(hour);
  expect(run).toHaveBeenCalledTimes(2);
  board.cancel(w);
  expect(board.unread).toHaveLength(0);
  expect(board.data.watches).toHaveLength(0);
});
it("does not respond to a cancelled, deleted, moved, or expired check", async () => {
  for (const mode of ["pause","cancel","move","expire","dispose"]) {
    let finish!: (s:string) => void;
    const {board,run} = setup(undefined,vi.fn((_w:Watch,_s:AbortSignal) => new Promise<string>(r=>finish=r)));
    const w = board.create({...spec,trigger:"once",paths:["folder/1.md"]});
    await vi.advanceTimersByTimeAsync(1);
    if(mode==="pause") board.pause(w);
    if(mode==="cancel") board.cancel(w);
    if(mode==="move") board.invalidate("folder");
    if(mode==="expire") await vi.advanceTimersByTimeAsync(181000);
    if(mode==="dispose") board.dispose();
    expect(run.mock.calls[0]![1].aborted).toBe(true);
    finish("late result");
    await vi.advanceTimersByTimeAsync(1);
    expect(board.unread.some(f => f.text==="late result")).toBe(false);
    board.dispose();
  }
});
it("persists charges and never retries an interrupted run on restart", async () => {
  const {board} = setup();
  const w = board.create({...spec,trigger:"daily"});
  await vi.advanceTimersByTimeAsync(24*hour);
  expect(w.used).toBe(1);
  w.running=true;
  const data = structuredClone(board.data);
  board.dispose();
  const next = setup(data);
  await vi.advanceTimersByTimeAsync(48*hour);
  expect(next.run).not.toHaveBeenCalled();
  expect(next.board.state).toBe("attention");
});
it("coalesces missed days and never runs beyond the deadline", async () => {
  const {board} = setup();
  board.create({...spec,trigger:"daily"});
  await vi.advanceTimersByTimeAsync(24*hour);
  board.dispose();
  vi.setSystemTime(Date.now()+25*hour);
  const next=setup(structuredClone(board.data));
  await vi.advanceTimersByTimeAsync(3*24*hour);
  expect(next.run).toHaveBeenCalledTimes(1);
});
it("refuses to launch without durable budget and pauses after failure", async () => {
  const {board,save,run}=setup();
  const w=board.create({...spec,trigger:"daily"});
  save.mockImplementationOnce(()=>{ throw Error("storage full"); });
  await vi.advanceTimersByTimeAsync(25*hour);
  expect(w.paused).toBe(true);
  expect(run).not.toHaveBeenCalled();
  expect(board.state).toBe("attention");
});
it("only attaches exact allowed files and rejects oversized content, links and traversal",async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"miao-test-"));
  try {
    await writeFile(path.join(root,"1.md"),"hello");
    await writeFile(path.join(root,"2.md"),"x".repeat(65536));
    await symlink(path.join(root,"1.md"),path.join(root,"alias.md"));
    expect(await savedNotes(root,["1.md"])).toEqual([{path:"1.md",text:"hello"}]);
    for(const list of [["1.md","2.md"],["../1.md"],[".private/1.md"],["alias.md"],["1.md","1.md"]])
      await expect(savedNotes(root,list)).rejects.toThrow();
  } finally {await rm(root,{recursive:true,force:true});}
});
it("never starts a standard high permission adapter or adds prompt instructions",()=>{
  expect(followArgs(spec.runtime)).toEqual(expect.arrayContaining(["--no-tools","--no-session","--no-extensions","--no-mcp","--no-context-files"]));
  const args=followArgs({...spec.runtime,agent:"claude"});
  expect(args).toEqual(expect.arrayContaining(["--bare","--strict-mcp-config","--no-session-persistence"]));
  expect(args[args.indexOf("--tools")+1]).toBe("");
  expect(args.join(" ")).not.toMatch(/bypass|prompt/);
  const codex = followArgs({agent:"codex", model:"gpt-test", thinking:"high"});
  expect(codex[0]).toBe("exec");
  expect(codex.at(-1)).toBe("-");
  expect(codex[codex.indexOf("--sandbox")+1]).toBe("read-only");
  expect(codex).toEqual(expect.arrayContaining(["--ephemeral","--ignore-user-config","--no-subagents",
    "--model=gpt-test",'model_reasoning_effort="high"','web_search="disabled"']));
  for (const key of ["apps","plugins","shell_tool","view_image","computer_use","hooks","code_mode_host"])
    expect(codex[codex.indexOf(key)-1]).toBe("--disable");
  expect(codex.join(" ")).not.toMatch(/danger|bypass|resume|prompt/);
  expect(()=>followArgs({...spec.runtime,agent:"agy"})).toThrow();
});

it("delivers once to the original conversation and never enrolls another note", async () => {
  const deliver = vi.fn(async () => "reply-id");
  const run = vi.fn(async () => "时间不一致");
  const board = new Companion({ save: vi.fn(), stamp: () => "1", report: vi.fn(), run, deliver });
  board.start();
  const origin = { kind: "chat", target: "c1" } as const;
  const source = "ask";
  const start = () => board.follow(origin,"one.md",spec.runtime,{follow:"start",text:"检查日期",trigger:"once"},source);
  expect(start()).toMatchObject({scheduled:true});
  start();
  expect(board.data.watches).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(1);
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({origin,paths:["one.md"]}),"时间不一致",expect.any(Function));
  expect(board.unread).toMatchObject([{...origin,message:"reply-id"}]);
  const action = {follow:"stop",text:"",id:board.data.watches[0]!.id} as const;
  expect(() => board.follow(origin,"other.md",spec.runtime,action)).toThrow();
  expect(() => board.follow({...origin,kind:"comment"},"one.md",spec.runtime,action)).toThrow();
  board.follow(origin,"one.md",spec.runtime,action);
  expect(board.data.watches).toHaveLength(0);
  board.dispose();
});

it("starts directly and stops on move or deletion of the original thread", async () => {
  const {board,run} = setup();
  const origin = {kind:"comment",target:"t"} as const;
  const start = (name:string) => board.follow(origin,name,spec.runtime,{follow:"start",text:"检查",trigger:"daily"},
    name);
  start("one.md");
  board.invalidate("one.md","two.md");
  expect(board.data.watches[0]?.paths).toEqual(["two.md"]);
  expect(board.data.watches[0]?.paused).toBeFalsy();
  expect(board.data.watches[0]?.invalid).toBeFalsy();
  start("two.md");
  board.forget("comment","t");
  await vi.advanceTimersByTimeAsync(hour);
  expect(run).not.toHaveBeenCalled();
  board.dispose();
});

it("takes separate tool calls in one turn and edits by scoped id without extending on retry", async () => {
  const {board,save,run} = setup();
  const origin = {kind:"chat",target:"c"} as const;
  const action = {follow:"start",text:"日期",days:14,limit:10} as const;
  expect(()=>board.follow(origin,"one.md",spec.runtime,action)).toThrow();
  const first = board.follow(origin,"one.md",spec.runtime,action,"ask");
  expect(board.follow(origin,"one.md",spec.runtime,action,"ask")).toEqual(first);
  board.follow(origin,"one.md",spec.runtime,{...action,text:"费用"},"ask");
  expect(save).toHaveBeenCalledTimes(2);
  const w = board.data.watches[1]!;
  const update = {follow:"update",id:w.id,text:"只看日期",context:"改为周二",days:5,limit:4,trigger:"daily",intervalHours:2} as const;
  expect(()=>board.follow(origin,"two.md",spec.runtime,update,"next")).toThrow();
  expect(()=>board.follow({...origin,target:"other"},"one.md",spec.runtime,update,"next")).toThrow();
  board.follow(origin,"one.md",spec.runtime,update,"next");
  const updated = board.data.watches[1]!;
  expect(updated).toMatchObject({id:w.id,question:"只看日期",context:"改为周二",days:5,limit:4});
  expect(board.data.watches[0]!.question).toBe("费用");
  await vi.advanceTimersByTimeAsync(hour);
  expect(run).toHaveBeenCalledTimes(1);
  board.follow(origin,"one.md",spec.runtime,update,"next");
  await vi.advanceTimersByTimeAsync(hour);
  expect(run).toHaveBeenCalledTimes(2);
  expect(updated.limit).toBe(4);
  board.dispose();
});

it("remembers silent observations and the last delivered message across restarts",async()=>{
  const deliver = vi.fn(async()=>"id");
  const run = vi.fn().mockResolvedValueOnce({reply:null,memory:"18:30"})
    .mockResolvedValueOnce({reply:"19:15 开船",memory:"19:15"}).mockResolvedValueOnce({reply:null,memory:"仍是 19:15"});
  const host = {run,deliver,save:vi.fn(),stamp:()=>"1",report:vi.fn()};
  const board = new Companion(host);
  board.start();
  board.create({...spec,trigger:"daily",days:6,origin:{kind:"chat",target:"c"}});
  await vi.advanceTimersByTimeAsync(24*hour);
  expect(board.state).toBe("idle");
  expect(board.data.watches[0]?.memory).toBe("18:30");
  await vi.advanceTimersByTimeAsync(24*hour);
  board.dispose();
  const restored = new Companion(host,structuredClone(board.data));
  restored.start();
  expect(restored.data.watches[0]).toMatchObject({lastReply:"19:15 开船",memory:"19:15"});
  await vi.advanceTimersByTimeAsync(24*hour);
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(restored.data.watches[0]?.memory).toBe("仍是 19:15");
  restored.dispose();
});

it("invalidates a running result on update and rolls back failed storage",async()=>{
  let finish!: (s:string)=>void;
  const {board,save,run}=setup(undefined,vi.fn((_w:Watch,_s:AbortSignal)=>new Promise<string>(r=>finish=r)));
  const origin = {kind:"chat",target:"c"} as const;
  const w=board.create({...spec,origin,trigger:"daily"});
  await vi.advanceTimersByTimeAsync(24*hour);
  const change = {follow:"update",id:w.id,text:"新问题"} as const;
  save.mockImplementationOnce(()=>{throw new Error("full")});
  expect(()=>board.follow(origin,spec.paths[0]!,spec.runtime,change,"next")).toThrow("full");
  expect(board.data.watches[0]).toBe(w);
  board.follow(origin,spec.paths[0]!,spec.runtime,change,"next");
  expect(run.mock.calls[0]![1].aborted).toBe(true);
  finish("过期");
  await vi.advanceTimersByTimeAsync(1);
  expect(board.unread).toHaveLength(0);
  board.dispose();
});

it("keeps Codex follow-ups scoped to the original comment and isolates local CLI configuration", async () => {
  vi.useRealTimers();
  const root = await mkdtemp(path.join(os.tmpdir(),"miao-follow-test-"));
  const fake = path.join(root,"fake-codex");
  try {
    await writeFile(path.join(root,"auth.json"),"{}");
    await writeFile(path.join(root,"hooks.json"),"{}");
    await writeFile(path.join(root,"one.md"),"末班船 18:30");
    await writeFile(fake, `#!/usr/bin/env node
const fs = require("fs");
console.log(JSON.stringify({reply:JSON.stringify({ files:fs.readdirSync(process.cwd()), home:process.env.CODEX_HOME,
  config:fs.readdirSync(process.env.CODEX_HOME), input:fs.readFileSync(0,"utf8") }), memory:"ok"}));`, {mode:0o700});
    const {board} = setup();
    const origin = {kind:"comment",target:"c"} as const;
    board.follow(origin,"one.md",{agent:"codex",model:"",thinking:""},{follow:"start",text:"检查船期"},"ask");
    const watch = board.data.watches[0]!;
    expect(watch.origin).toEqual(origin);
    const found = {binary:fake,version:"test",env:{...process.env,CODEX_HOME:root}};
    const result = JSON.parse((await followUp(root,watch,found,new AbortController().signal)).reply!);
    expect(result.files).toEqual([]);
    expect(result.config).toEqual(["auth.json"]);
    expect(JSON.parse(result.input)).toMatchObject({question:"检查船期",notes:[{path:"one.md",text:"末班船 18:30"}]});
    expect(found.env.CODEX_HOME).toBe(root);
    expect((await import("node:fs")).existsSync(result.home)).toBe(false);
    board.dispose();
  } finally {await rm(root,{recursive:true,force:true});}
});

it("reports the actual time-limited remaining checks",()=>{
  const {board} = setup();
  const watch=board.create({...spec,days:5,limit:1000});
  expect(remainingChecks(watch)).toBe(5);
  expect(remainingChecks({...watch,trigger:"daily",intervalHours:6})).toBe(20);
  expect(remainingChecks({...watch,used:999})).toBe(1);
  board.dispose();
});

it("only a structured result can deliver or stay silent",()=>{
  expect(observation('{"reply":null,"memory":"原时间"}')).toEqual({reply:null,memory:"原时间"});
  expect(observation('```json\n{"reply":"没有变化","memory":"原时间"}\n```').reply).toBe("没有变化");
  expect(observation('先说一句\n{"reply":null,"memory":null}')).toEqual({reply:null,memory:undefined});
  expect(()=>observation("没有变化")).toThrow();
});

it("skips timestamp-only saves and reverted edits across restart without charging", async () => {
  let version = 1, text = "original";
  const snapshot = vi.fn(async () => ({digest: String(text.length), notes: [{path:spec.paths[0]!,text}]}));
  const run = vi.fn(async () => ({reply:null}));
  const host = { snapshot, stamp:()=>String(version), save:vi.fn(), run, report:vi.fn() };
  const board = new Companion(host);
  board.start();
  board.create(spec);
  await vi.advanceTimersByTimeAsync(1);
  expect(JSON.stringify(board.data)).not.toContain("original");
  board.dispose();
  const restored = new Companion(host,structuredClone(board.data));
  restored.start();
  const modify = (v:string) => { text=v; version++; restored.modified(spec.paths[0]!); };
  for(let i=0;i<500;i++) modify("draft");
  modify("original");
  expect(snapshot).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(hour);
  expect(run).not.toHaveBeenCalled();
  expect(restored.data.watches[0]!.used).toBe(0);
  modify("changed");
  await vi.advanceTimersByTimeAsync(hour);
  expect(run).toHaveBeenCalledWith(expect.anything(),expect.anything(),[{path:spec.paths[0],text:"changed"}]);
  modify("changed");
  await vi.advanceTimersByTimeAsync(25*hour);
  expect(run).toHaveBeenCalledTimes(1);
  restored.dispose();
});

it("limits hourly edits to one check per 24 hours even with a large requested limit",async()=>{
  const {board,change,run}=setup();
  board.create({...spec,limit:1000,days:5});
  for(let i=0;i<120;i++){
    change(String(i+2));
    await vi.advanceTimersByTimeAsync(hour);
  }
  expect(run).toHaveBeenCalledTimes(5);
  board.dispose();
});

it("does not launch if paused while reading saved content",async()=>{
  const run=vi.fn(async()=>"reply");
  let version="1", finish!:()=>void;
  const snapshot=async()=>{
    if(version==="2") await new Promise<void>(r=>finish=r);
    return {digest:version,notes:[]};
  };
  const board=new Companion({save:vi.fn(),stamp:()=>version,run,snapshot,report:vi.fn()});
  board.start();
  const w=board.create(spec);
  await vi.advanceTimersByTimeAsync(1);
  version="2";
  board.modified(spec.paths[0]!);
  await vi.advanceTimersByTimeAsync(15*60000);
  board.pause(w);
  finish();
  await vi.advanceTimersByTimeAsync(1);
  expect(w.used).toBe(0);
  expect(run).not.toHaveBeenCalled();
  board.dispose();
});

it("prioritizes attention in nextUnread, batches seenWhere, and skips visible background deliveries", async () => {
  const save = vi.fn();
  const deliver = vi.fn(async () => "bg-1");
  const isVisible = vi.fn(() => true);
  const run = vi.fn(async () => "后台更新");
  const board = new Companion({ save, stamp: () => "1", run, deliver, isVisible, report: vi.fn() });
  board.start();

  board.create({ ...spec, trigger: "once", origin: { kind: "chat", target: "c1" } });
  await vi.advanceTimersByTimeAsync(1);
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(isVisible).toHaveBeenCalledWith(expect.objectContaining({ kind: "chat", target: "c1", message: "bg-1" }));
  expect(board.unread).toHaveLength(0);
  expect(board.state).toBe("idle");
  expect(board.data.watches[0]?.lastReply).toBe("后台更新");

  isVisible.mockReturnValue(false);
  board.add({ kind: "comment", target: "t1", path: "a.md", title: "冲突", attention: true });
  board.add({ kind: "chat", target: "c2", title: "新回复" });
  board.add({ kind: "watch", target: "w1", path: "a.md", title: "跟进报告" }, "详情");
  expect(board.nextUnread).toMatchObject({ kind: "comment", target: "t1", attention: true });

  save.mockClear();
  expect(board.seenWhere(f => f.kind === "slash")).toBe(false);
  expect(save).not.toHaveBeenCalled();

  expect(board.seenWhere(f => f.kind === "comment" || f.kind === "chat")).toBe(true);
  expect(save).toHaveBeenCalledTimes(1);
  expect(board.nextUnread).toMatchObject({ kind: "watch", target: "w1" });

  expect(board.seenWhere(f => f.kind === "watch")).toBe(true);
  expect(board.nextUnread).toBeUndefined();
  expect(board.data.findings.some(f => f.kind === "watch" && f.read)).toBe(true);
  board.dispose();
});

it("waits a full daily interval, defers while busy, and migrates renamed notes", async () => {
  const { board, run } = setup();
  board.create({ ...spec, trigger: "daily" });
  await vi.advanceTimersByTimeAsync(hour);
  expect(run).not.toHaveBeenCalled();
  board.busy(true);
  await vi.advanceTimersByTimeAsync(24 * hour);
  expect(run).not.toHaveBeenCalled();
  board.busy(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(1);
  const watch = board.data.watches[0]!;
  board.invalidate(spec.paths[0]!, "改名后.md");
  expect(watch.paths).toEqual(["改名后.md"]);
  expect(watch.paused).toBeFalsy();
  expect(board.state).not.toBe("attention");
  board.dispose();
});

it("counts only active watches toward the cap and drops old reviewed finished ones", () => {
  const { board } = setup();
  for (let i = 0; i < 16; i++) {
    const w = board.create({ ...spec, question: "跟进 " + i, trigger: "once" });
    w.used = 1;
    w.expires = Date.now() - 1;
  }
  expect(board.data.watches).toHaveLength(16);
  const next = board.create({ ...spec, question: "新的留意", trigger: "once" });
  expect(next.question).toBe("新的留意");
  expect(board.data.watches.length).toBeLessThanOrEqual(16);
  expect(board.data.watches.some(w => w.question === "新的留意")).toBe(true);
  board.dispose();
});
