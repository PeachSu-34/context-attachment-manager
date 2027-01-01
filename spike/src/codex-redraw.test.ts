import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { loadRequestIndex } from "../../plugin/src/adapters/codex/request-index.ts";
import { effectiveSelection } from "../../plugin/src/adapters/codex/selection.ts";
import { rewriteIndexedInput, rewriteCodexInput } from "../../plugin/src/adapters/codex/engine.ts";
import { lazyImageUrls } from "../../plugin/src/adapters/codex/thread-index.ts";
import { findImages } from "../../plugin/src/adapters/protocols/openai-responses/images.ts";
import { writeSelection } from "../../plugin/src/core/selection.ts";
import { capacityPng } from "./eval-v20-capacity.ts";
import { line, startThread, THREAD, turn, upload } from "./testfixtures.ts";

const reference = capacityPng(312,1050);
const latest = "data:image/png;base64,"+capacityPng(317,256).toString("base64");
const reader = {type:"function",name:"cam_view_image",parameters:{type:"object",required:["ids"],
  properties:{ids:{type:"array",items:{type:"string"}}}}};
for (const mode of ["done","style","unfinished","no-reader","pinned","named","followup","keep-all",
  "compare","ws","disabled","new-upload","ambiguous","missing-result","future","explicit-id"]) {
  test("standalone redraw replay "+mode,()=>{
    using root=mkdtempDisposableSync(join(tmpdir(),"cam-redraw-"));
    const sessions=join(root.path,"sessions"),dir=join(root.path,"selection");
    const text="画五张新作品，另外重绘附件。"+(({style:"保持画风",named:"保留 test.png",
      "keep-all":"CAM_KEEP_ALL",compare:"对比原图","explicit-id":"看 IMG-001"} as Record<string,string>)[mode]??"");
    const user=JSON.parse(upload("one","t",[["test.png",reference]])).payload;
    user.content.unshift({type:"input_text",text:mode==="ambiguous"?"再来五张":text});
    const msg=(role:string,text:string)=>({type:"message",role,content:[{type:role==="user"?"input_text":"output_text",text}]});
    const input:any[]=[user,msg("assistant","开始处理。"),
      {type:"custom_tool_call",name:"exec",call_id:"c",input:"generatedImage(await tools.image_gen__imagegen({}))"},
      {type:"custom_tool_call_output",call_id:"c",isError:mode==="missing-result",output:[
        {type:"input_text",text:"Generated images are saved to /generated_images as /generated_images/example.png by default"},
        {type:"input_image",image_url:latest}]}];
    if(mode!=="unfinished")input.push(msg("assistant",mode==="future"?"接下来开始重绘。":"重绘版已完成。"));
    if(mode==="followup")input.push(msg("user","再看一下"));
    if(mode==="new-upload")input.push(JSON.parse(upload("two","t",[["more.png",capacityPng(9,64)]])).payload);
    const file=startThread(sessions,THREAD,{source:"cli"},0,turn("t")+line("turn_context",{turn_id:"t",
      disabled_plugin_ids:mode==="disabled"?["codex-attachment-manager@local"]:[]})+
      input.map(v=>line("response_item",v)).join(""));
    const original=readFileSync(file),ref=findImages(input)[0],at="2026-09-24T10:00:00Z";
    writeSelection({threadId:THREAD,auto:true,autoSince:at,unchecked:{},
      pinned:mode==="pinned"?{[ref.key]:{id:"IMG-001",at}}:{}},dir);
    const json={input:input.slice(),tools:mode==="no-reader"?[]:[reader]};
    const budget={dir,limit:256*1024**2};
    const {report}=mode==="ws"
      ? rewriteIndexedInput(json,loadRequestIndex(sessions,THREAD,json.input,"t"),effectiveSelection(THREAD,sessions,dir),
          sessions,"t",null,{readerDir:dir,budget:{...budget,group:"ws"}})
      : rewriteCodexInput({json,text:""},THREAD,sessions,dir,"t",null,undefined,false,null,undefined,budget);
    assert.equal(report.retiredUploads??0,mode==="done"?1:0);
    const kept=findImages(json.input);
    assert.equal(kept.some(r=>r.source==="upload"),mode!=="done");
    assert.ok(JSON.stringify(json.input).includes(latest));
    if(mode==="done"){
      assert.ok(JSON.stringify(json.input).includes("IMG-001"));
      assert.equal(lazyImageUrls(sessions,THREAD).get(ref.contentId)?.(),user.content[2].image_url);
    }
    assert.ok(readFileSync(file).equals(original));
  });
}
