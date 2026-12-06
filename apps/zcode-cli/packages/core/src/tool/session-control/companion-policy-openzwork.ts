import { lstat, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ZbotRuntimeScope } from "@zcode/shared";

export const COMPANION_SESSION_WRITES=["CreateSession","SendToSession","ForkSession","InterruptSession","RenameSession","OpenSession","SetSessionArchived","SetSessionPinned"];
// 这些入口可以启动通用执行或委派后续工作，无法从当前参数证明只读。
const opaqueWriters = new Set([
  "Bash", "PowerShell", "js", "NodeREPL", "node_repl", "Agent", "Task", "SendMessage",
  "Workflow", "CreateWorkflow", "ResumeWorkflowRun", "EvalWorkflowSnippet",
]);
function inside(root:string,path:string){
  const diff=relative(root,path);
  return !isAbsolute(diff) && diff!==".." && !diff.startsWith(".."+sep);
}
async function physical(path:string,links=0):Promise<string>{
  if(links>40) throw new Error("请核对目录中的符号链接。");
  try{return await realpath(path);}catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT") throw e;}
  const info=await lstat(path).catch(e=>{if((e as NodeJS.ErrnoException).code!=="ENOENT") throw e;return null;});
  if(info?.isSymbolicLink())return physical(resolve(dirname(path),await readlink(path)),links+1);
  const parent=dirname(path);
  if(parent===path)throw new Error("目录不可用。");
  return join(await physical(parent,links),basename(path));
}
export async function companionToolAccess(scope:ZbotRuntimeScope,tool:string,input:unknown,cwd:string,workspace:string,memory?:string,externalMcp=false):Promise<"normal"|"deny"|"ask">{
  if(scope.kind!=="companion") return "normal";
  if(!scope.active || COMPANION_SESSION_WRITES.includes(tool)) return "deny";
  const readonly=scope.bindings.filter(b=>b.access==="read");
  if(readonly.length && (externalMcp || tool.startsWith("mcp__") || opaqueWriters.has(tool) || /(?:^|__)node_repl$/.test(tool)))return "ask";
  if(!["Write","Edit","MultiEdit","NotebookEdit"].includes(tool))return "normal";
  const args=input as {file_path?:string;notebook_path?:string}|null;
  const path=args?.file_path ?? args?.notebook_path;
  if(typeof path!=="string" || !path) return "deny";
  const target=await physical(resolve(cwd,path));
  if(readonly.some(b=>inside(b.path,target))) return "deny";
  const allowed=[await physical(workspace),...scope.bindings.filter(b=>b.access==="write").map(b=>b.path)];
  if(memory)allowed.push(await physical(memory));
  return allowed.some(root=>inside(root,target))?"normal":"deny";
}
