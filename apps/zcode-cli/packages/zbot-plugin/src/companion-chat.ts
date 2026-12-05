import {join} from "node:path";
import type {ExtensionContext} from "@zcode-dev/plugin-api";
import {ConversationPreview} from "./preview.js";
import {inputDigest,readReceipt,storeReceipt,requestIdentity,prepareClientInput,clearClientInput} from "./requests.js";

export function companionChats(ctx:ExtensionContext){
  const list=async()=>(await ctx.sessions.zbotCompanionActivity()).bots;
  async function resolve(id:string){
    const bot=(await list()).find(b=>b.id===id);
    if(!bot) throw new Error("请选择已启用的小 bot。");
    return bot;
  }
  return {list,
    async read(id:string){
      const bot=await resolve(id);
      const page=await ctx.sessions.readRows({sessionId:bot.session,limit:100});
      const preview=new ConversationPreview();
      preview.update(page.rows);
      return {bot,messages:preview.ordered().filter(r=>r.kind!=="turnHeader").map(r=>({role:r.kind==="userInput"?"user":"assistant",text:r.text}))};
    },
    async send(id:string,text:string,requestId:string){
      const bot=await resolve(id);
      const root=join(ctx.extension.dataPath,"bots",requestIdentity(id),"inputs");
      requestId=requestIdentity(requestId);
      const digest=inputDigest(text.trim());
      const prior=await readReceipt(root,requestId);
      if(prior){
        if(prior.digest!==digest || prior.brainId!==bot.session)throw new Error("这个请求 ID 已用于其他工作。");
        return prior;
      }
      const entry=await prepareClientInput(root,text,requestId);
      if(!entry)throw new Error("请填写消息。");
      const result=await ctx.sessions.sendToSession({sessionId:bot.session,requestId:"companion/"+bot.id+"/"+requestId,prompt:entry.text});
      if(result.admission==="unknown")throw new Error("接纳回执待核对，请用同一请求重试。");
      const receipt={brainId:bot.session,accepted:result.admission==="accepted",requestId,digest,...(result.reason?{reason:result.reason}:{})};
      await storeReceipt(root,receipt);
      await clearClientInput(root,requestId);
      return receipt;
    }
  };
}
