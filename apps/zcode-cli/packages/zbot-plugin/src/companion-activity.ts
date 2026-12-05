import type {ExtensionContext} from "@zcode-dev/plugin-api";
import type {AssistantState} from "./contract.js";
import {inputDigest} from "./requests.js";

type Activity=Awaited<ReturnType<ExtensionContext["sessions"]["zbotCompanionActivity"]>>;
export function followCompanions(ctx:ExtensionContext,state:AssistantState,ports:{
  changed():void; save():Promise<void>; automatic():boolean; report():void; locale():string; error(e:unknown):void;
}){
  let current:Activity={bots:[],runs:[]};
  let disposed=false, busy=false, again=false;
  const read=async()=>{
    if(disposed || typeof ctx.sessions.zbotCompanionActivity!=="function") return;
    if(busy){again=true;return;}
    busy=true;
    try{
      do {
        again=false;
        const value=await ctx.sessions.zbotCompanionActivity();
        if(disposed)return;
        const seen=new Set(state.companionRunIds??[]);
        const runs=value.runs.filter(r=>!seen.has(r.id));
        const waiting=value.bots.filter(b=>b.waiting && !state.items.some(i=>i.status==="needs_attention" && i.operation?.sessionId===b.session));
        const arrivals=waiting.filter(b=>!state.companionWaiting?.includes(b.session));
        const ids=waiting.map(b=>b.session);
        if(JSON.stringify(current)!==JSON.stringify(value)){current=value;ports.changed();}
        if(!runs.length && JSON.stringify(ids)===JSON.stringify(state.companionWaiting??[]))continue;
        state.companionRunIds=value.runs.map(r=>r.id);
        state.companionWaiting=ids;
        if(ports.automatic())for(const run of runs.toReversed())state.events.push({
          key:"zbot-run/"+run.id,commandId:run.id,sessionId:run.session,status:run.status,sequence:0,delivery:{text:run.name,files:[]},
        });
        await ports.save();
        if(disposed)return;
        ports.report();
        const zh=ports.locale().startsWith("zh");
        for(const change of [...arrivals,...runs]) await ctx.notifications.show({title:change.name,body:"waiting" in change?(zh?"等你处理":"Needs your attention"):(zh?"定时运行已有结果":"Scheduled result available"),target:{view:"home",anchor:inputDigest(change.session)}}).catch(ports.error);
      }while(again && !disposed);
    }catch(e){if(!disposed)ports.error(e);}finally{busy=false;}
  };
  const timer=setInterval(()=>void read(),30000);
  timer.unref();
  void read();
  return {snapshot:()=>current,changed:()=>void read(),dispose:()=>{disposed=true;clearInterval(timer);}};
}
