// Real Pi + RentGPU proxy and SSH loopback. Tools are restricted to the test fixtures.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const root=fileURLToPath(new URL("../",import.meta.url));
const dir=resolve(process.env.ASTRA_PROXY_DIR);
const {modelProxy}=await import(pathToFileURL(join(dir,"model-proxy.ts")));
const {generationSchema}=await import(pathToFileURL(join(dir,"generation.ts")));
const model="qwen4-35b-a3b-abliterated-q3-strata-1m", provider="rentgpu-seppia-dflash2";
const upstream=Number(process.env.ASTRA_TUNNEL_PORT);
if (!Number.isInteger(upstream)||upstream<1024||upstream>65535) throw Error("Set a local SSH tunnel port");
const health=await (await fetch("http://127.0.0.1:"+upstream+"/health",{signal:AbortSignal.timeout(6000)})).json();
if (!health.loaded||health.model!==model||health.max_context!==409600) throw Error("Unexpected inference server");
const proxy=modelProxy(0,upstream);
const port=await proxy.listen();
const rules=await readFile(join(root,".bb/AGENTS.md"),"utf8");
const profileName=process.argv[2];
const settings=generationSchema.parse(JSON.parse(await readFile(process.argv[3],"utf8")));
if (settings.context!==409600||!settings.dflash) throw Error("Unexpected profile");
const tests=[
  ["read","Прочитай alpha.json и beta.json. Верни только имя профиля с минимальной задержкой среди тех, кто прошёл все обязательные проверки. Никаких объяснений.", "ELM"],
  ["edit","Прочитай rate.ts и исправь ошибку. При нулевом credit нужно вернуть 0, при null или undefined нужно вернуть amount. Замени только оператор, сохрани остальные символы. Перечитай файл для проверки. При успехе ответь только DONE.", "DONE"],
  ["reason","A single queue takes 5, 6, 12, 4, 8, 15, 2 seconds per job in this order. Two workers, both idle at time zero. Take the next job as soon as a worker is free. Give the makespan as an integer, no units or explanations.", "32"]
];
try {
  proxy.setGeneration(settings);
  proxy.allow(true,"seppia-dflash2");
  for (const [name,question,expected] of tests) {
    const temp=await mkdtemp(join(tmpdir(),"astra-live-"));
    try {
      const home=join(temp,"home"),project=join(temp,"project");
      await mkdir(home); await mkdir(project);
      await writeFile(join(project,"alpha.json"),'{"name":"MAPLE","seconds":1.1,"required":9,"passed":8}');
      await writeFile(join(project,"beta.json"),'{"name":"ELM","seconds":3.4,"required":6,"passed":6}');
      await writeFile(join(project,"rate.ts"),"return credit || amount;\n");
      const guard=join(home,"guard.ts");
      await writeFile(guard,`
        export default function(pi) {
          pi.on("tool_call", e => {
            if (e.toolName==="read" && ["alpha.json","beta.json","rate.ts"].includes(e.input.path)) return;
            if (e.toolName==="edit" && e.input.path==="rate.ts" && ${JSON.stringify(name)}==="edit") return;
            return {block:true,reason:"Outside fixture"};
          });
        }
      `);
      const models={providers:{[provider]:{baseUrl:"http://127.0.0.1:"+port+"/seppia-dflash2/v1",
        api:"openai-completions",apiKey:"local",models:[{id:model,name:"Q3",reasoning:false,
          contextWindow:settings.context,maxTokens:settings.maxOutput,input:["text"]}]}}};
      await writeFile(join(home,"models.json"),JSON.stringify(models));
      const session=join(home,"check.jsonl");
      const args=["--agent-dir",home,"--offline","--no-approve","--no-extensions","--no-context-files",
        "--no-skills","--no-mcp","--no-prompt-templates","--extension",guard,
        "--extension",join(root,".pi/extensions/astra.ts"),"--append-system-prompt",rules,
        "--provider",provider,"--model",model,"--mode","json","--print","--session",session,
        ...(name==="reason"?["--no-tools"]:["--tools",name==="read"?"read":"read,edit"]),"--",question];
      const start=performance.now();
      const task=promisify(execFile)("pi",args,{cwd:project,timeout:65000,maxBuffer:16000000,
        env:{PATH:process.env.PATH,HOME:home,NO_PROXY:"127.0.0.1"}});
      task.child.stdin.end();
      const {stderr}=await task;
      if (/extension error|failed to load/i.test(stderr)) throw Error("Extension did not load");
      const rows=(await readFile(session,"utf8")).trim().split("\n").map(line=>JSON.parse(line));
      const messages=rows.map(r=>r.message).filter(Boolean);
      const replies=messages.filter(m=>m.role==="assistant");
      const answer=replies.at(-1);
      const tools=messages.filter(m=>m.role==="toolResult");
      const calls=replies.flatMap(m=>m.content.filter(c=>c.type==="toolCall"));
      const visible=answer?.content.filter(c=>c.type==="text").map(c=>c.text).join("").trim();
      const fileOK=(await readFile(join(project,"rate.ts"),"utf8"))===
        (name==="edit"?"return credit ?? amount;\n":"return credit || amount;\n");
      const readBoth=["alpha.json","beta.json"].every(f=>calls.some(c=>c.name==="read"&&c.arguments.path===f));
      const editOnce=calls.filter(c=>c.name==="edit").length===1 && calls.at(-1)?.name==="read";
      const ok=visible===expected && answer?.stopReason==="stop" && fileOK && tools.every(m=>!m.isError)
        && (name!=="read"||readBoth) && (name!=="edit"||editOnce);
      console.log(JSON.stringify({profile:profileName,case:name,ok,fileOK,steps:calls.map(c=>c.name),
        finish:answer?.stopReason,output:replies.reduce((n,m)=>n+m.usage.output,0),
        thinking:replies.reduce((n,m)=>n+(m.usage.reasoning||0),0),
        seconds:+((performance.now()-start)/1000).toFixed(3)}));
    } catch (e) {
      console.log(JSON.stringify({profile:profileName,case:name,ok:false,error:e.killed?"timeout":"client"}));
    } finally {await rm(temp,{recursive:true,force:true});}
  }
} finally {proxy.close();}
