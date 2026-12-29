import { lazyImageUrls } from "../../plugin/src/adapters/codex/thread-index.ts";
import { rewriteCodexInput } from "../../plugin/src/adapters/codex/engine.ts";
import { findImages } from "../../plugin/src/adapters/protocols/openai-responses/images.ts";
import { writeSelection } from "../../plugin/src/core/selection.ts";
import { startThread, line, turn, THREAD } from "./testfixtures.ts";
import { png } from "./testkit.ts";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fs from "node:fs";
import assert from "node:assert/strict";

function samples() {
  let state = 127;
  const byte = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state & 255; };
  return Array.from({length: 8}, () => png(460,460,()=>[byte(), byte(), byte()]));
}
test("preview replay preserves pins, uploads, named views, recent images and comparison sets", t => {
  const tmp = fs.mkdtempDisposableSync(join(tmpdir(), "cam-scenes-"));
  t.after(()=>tmp.remove());
  const sessions = join(tmp.path,"sessions");
  const data = samples();
  const image = (b:Buffer) => ({type:"input_image", image_url:"data:image/png;base64,"+b.toString("base64")});
  const input:any[]=[{type:"message",role:"user",id:"request",content:[{type:"input_text",text:"Check view2.png"},image(data[0])]}];
  for (const [i,b] of [...data,data[1]].entries()) {
    const call_id = "frame"+i;
    input.push({type:"custom_tool_call",name:"exec",call_id,input:i%2?
      "image(await page.screenshot())":'image(await tools.view_image({path:"view'+i+'.png"}))'},
      {type:"custom_tool_call_output",call_id,output:[image(b)]});
  }
  const body = turn("t")+line("turn_context",{turn_id:"t",disabled_plugin_ids:[]})+
    input.map(v=>line("response_item",v)).join("");
  const file=startThread(sessions,THREAD,{},0,body);
  const refs=findImages(input);
  const at=new Date().toISOString();
  writeSelection({threadId:THREAD,auto:true,autoSince:at,autoAt:at,unchecked:{},
    pinned:{[refs[1].key]:{id:"IMG-002",at}}},tmp.path);
  const cache=lazyImageUrls(sessions,THREAD);
  for(const r of refs) assert.ok(cache.get(r.contentId)?.() === (input[r.item].content ?? input[r.item].output)[r.part!].image_url);
  function send(compare:boolean) {
    const json={input:structuredClone(input),tools:[{type:"function",name:"cam_view_image"}]};
    if(compare) json.input[0].content[0].text="compare all views";
    const text=JSON.stringify(json);
    rewriteCodexInput({json,text},THREAD,sessions,tmp.path,"t",null);
    const kept=findImages(json.input);
    const keys=new Set(kept.map(r=>r.key));
    for(const ref of [refs[0],refs[1],refs[3],...refs.slice(-2)]) assert.ok(keys.has(ref.key),ref.key);
    if(!compare) assert.ok(!keys.has(refs[2].key));
    if(compare) assert.equal(kept.length,refs.length);
    else assert.ok(kept.length < refs.length-1);
    console.log({compare,images:refs.length,kept:kept.length,before:Buffer.byteLength(text),after:Buffer.byteLength(JSON.stringify(json))});
  }
  send(false); send(true);
  assert.ok(fs.readFileSync(file,"utf8").endsWith(body));
});
