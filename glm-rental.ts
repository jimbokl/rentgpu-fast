import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { z } from "zod";

const id = z.number().int().positive();
const fee = z.number().nonnegative();
const disk = 230;
const port = 18097;
const setup = homedir() + "/.local/share/rentgpu-fast/cloud/glm54.py";
const gpu = z.enum(["h100", "h200", "b200", "rtx-pro-6000", "l40", "l40s", "rtx-a6000", "a100"]);
export const glmPlan = z.object({ budgetRub: id.max(5000), minutes: id.min(15).max(240),
  minMbps: id.min(1000).default(1000) });
const quote = glmPlan.extend({ offerId: id, gpu, count: id, vram: fee, ram: fee, cores: id, mbps: fee,
  hourly: fee, traffic: fee, estimate: fee, full: z.boolean(), disk: id });
export const glmStart = quote.extend({ confirmed: z.literal(true) });
const leaseSchema = quote.extend({ id: id.nullable(), requestedAt: id, deadline: id, stopping: z.boolean(),
  phase: z.string(), cost: fee, transfer: fee });
const saved = z.object({ lease: leaseSchema.nullable(), last: leaseSchema.nullable() });
export const glmStatus = saved.extend({ message: z.string().nullable(), ready: z.boolean(), port: id });
export const glmContract = {
  glm_quote: { input: glmPlan, output: z.array(quote) },
  glm_start: { input: glmStart, output: glmStatus },
  glm_status: { input: z.null(), output: glmStatus },
  glm_stop: { input: z.object({ requestedAt: id }), output: glmStatus },
  glm_receipt: { input: z.null(), output: glmStatus },
};
type Lease = z.infer<typeof leaseSchema>;
type Plan = z.infer<typeof glmPlan>;
const offer = z.object({ id, gpu, num_gpus: id.max(4), verified: z.literal(true), risky: z.literal(false).optional(),
  price: fee.positive(), disk_rub: fee, traffic_rub: fee, traffic_up_rub: fee, net_down: fee,
  cpu_cores: id, ram: fee, vram: fee, disk: fee, reliability: fee, cuda: z.coerce.number(), disk_bw: fee });
const instance = z.object({ id, gpu: z.string().optional(), gpu_count: id.optional(), status: z.string(),
  billing: z.boolean().nullish(), cost_rub: fee.nullish(), traffic_rub: fee.nullish(), price_rub_hour: fee.nullish(),
  created_at: z.string().nullish(), template: z.string().optional(), error: z.string().nullish(),
  access: z.object({ssh: z.object({host: z.literal("teraferma.io"), user: z.literal("root"),
    port: z.coerce.number().int().min(1).max(65535)}).nullish()}).nullish() });
const ceil = (n: number) => Math.ceil(n * 100) / 100;
// In the first prepaid quarter hour the lease deadline starts at order time,
// before provisioning. Reserve an extra minute for stop, more on metered links.
const reserve = (hourly: number, traffic: number) =>
  traffic === 0 ? ceil(hourly / 60) + 1 : Math.max(16, hourly / 30);

export function glmOffers(raw: unknown, plan: Plan) {
  return z.object({offers:z.array(z.unknown())}).parse(raw).offers.flatMap(value => {
    const parsed = offer.safeParse(value);
    if (!parsed.success) return [];
    const o = parsed.data;
    const vram = o.vram * o.num_gpus;
    const full = vram >= 184;
    if (o.net_down < Math.max(1000, plan.minMbps) || o.cuda < 12.8 || o.disk < disk ||
        o.reliability < .975 || o.disk_bw < 600 || vram < 16 ||
        o.ram < Math.max(80, 225 - vram)) return [];
    const hourly = ceil(o.price + (disk - 60) * o.disk_rub);
    // Allow headroom above the pinned 185 GB download, runtime and TCP acknowledgements.
    const traffic = ceil(205 * o.traffic_rub + 5 * o.traffic_up_rub);
    const estimate = ceil(plan.minutes * hourly / 60 + traffic);
    const downloadMinutes = 185 * 8000 / o.net_down / 60;
    if (estimate + reserve(hourly, traffic) > plan.budgetRub || downloadMinutes * 1.3 + 6 > plan.minutes) return [];
    return [{ ...plan, offerId:o.id, gpu:o.gpu, count:o.num_gpus, vram, full, ram:o.ram,
      cores:o.cpu_cores, mbps:o.net_down, disk, hourly, traffic, estimate }];
  }).sort((a,b) => Number(b.full) - Number(a.full) || a.estimate - b.estimate || b.mbps - a.mbps);
}

export function glmRental(initial: unknown, persist: (s:z.infer<typeof saved>) => Promise<unknown>,
                          token: () => string | undefined, signal: AbortSignal) {
  let state = saved.parse(initial ?? {lease:null, last:null});
  let message: string | null = null, ready = false, channel: ChildProcess | undefined;
  let lastStop = 0, failed = false;
  const status = () => ({ ...state, message, ready, port });
  const close = () => { const child = channel; channel = undefined; child?.kill(); ready = false; };
  async function store(lease: Lease | null, last = state.last) {
    state = { lease, last };
    await persist(state);
  }
  async function api(path: string, body?: object): Promise<unknown> {
    const secret = token();
    if (!secret) throw Error("Нужен токен Терафермы в RentGPU Fast.");
    const r = await fetch("https://teraferma.io/api"+path, { signal: AbortSignal.any([signal, AbortSignal.timeout(9000)]),
      redirect:"error", headers:{Authorization:"Bearer "+secret, "Content-Type":"application/json"},
      ...(body && { method:"POST", body:JSON.stringify(body) }) });
    if (!r.ok) throw Error("Тераферма HTTP "+r.status);
    return r.json();
  }
  const offers = async (plan: Plan) => glmOffers(await api("/offers"), plan);
  const list = async () => z.object({instances:z.array(instance.pick({id:true,status:true,billing:true,
    gpu:true,gpu_count:true,template:true,created_at:true}))}).parse(await api("/instances")).instances;
  async function start(p:z.infer<typeof glmStart>) {
    if (state.lease) throw Error("Уже есть сеанс GLM.");
    await readFile(setup);
    const [account, servers, catalog] = await Promise.all([api("/account"), list(), offers(glmPlan.parse(p))]);
    const a = z.object({verified:z.literal(true),ssh_key_set:z.literal(true),balance_rub:fee}).parse(account);
    const fresh = catalog.find(o => o.offerId === p.offerId && o.gpu === p.gpu && o.count === p.count);
    if (!fresh || fresh.estimate > p.estimate || fresh.hourly > p.hourly || fresh.traffic > p.traffic ||
        fresh.vram < p.vram || fresh.mbps < p.minMbps) throw Error("Обновите предложения GLM перед запуском.");
    if (a.balance_rub < Math.max(fresh.hourly, fresh.estimate) ||
        servers.some(s => s.billing || s.status !== "stopped")) throw Error("Проверьте баланс и аренды Терафермы.");
    const now = Date.now();
    const lease = {...fresh, id:null, requestedAt:now, deadline:now + fresh.minutes * 60000,
      phase:"requesting", cost:0, transfer:0, stopping:false};
    failed = false; lastStop = 0; message = null;
    await store(lease);
    let result;
    try {
      result = z.object({id}).parse(await api("/instances", {offer_id:fresh.offerId, template:"pytorch",
        disk, keep_machine:true, ws_restore:false}));
    } catch (e) {
      if (e instanceof Error && /^Тераферма HTTP (400|401|402|403|404|409|422)$/.test(e.message)) await store(null);
      else message = "Проверяю заказ. Не повторяйте запуск.";
      throw e;
    }
    await store({...lease, id:result.id, phase:"starting"});
    return status();
  }
  async function connect(l:Lease, sshPort:number) {
    const script = (await readFile(setup)).toString("base64");
    const dir = "/workspace/glm54-" + l.requestedAt;
    // Keep a single remote loader alive through a reconnect. Never restart a failed download.
    const command = [
      "set -eu", "umask 077", "mkdir -p "+dir, "cd "+dir,
      "if mkdir once 2>/dev/null; then",
      "  echo "+script+" | base64 -d > run.py",
      "  nohup python3 -u run.py "+l.count+" "+l.cores+" "+(l.traffic === 0 ? "parallel" : "serial")+" >prepare.log 2>&1 </dev/null &",
      "  echo $! > pid", "fi",
      "while test -s pid; do",
      "  if ! kill -0 $(cat pid) 2>/dev/null; then echo 'GLM exited';",
      "  elif curl -sf --max-time 2 http://127.0.0.1:18097/health >/dev/null; then echo 'GLM ready';",
      "  else grep '^GLM ' prepare.log | tail -1; fi", "  sleep 4", "done",
      "grep '^GLM ' prepare.log | tail -1", "echo 'GLM exited'"
    ].join("\n");
    const child = spawn("/usr/bin/ssh", ["-T","-i",homedir()+"/.ssh/teraferma_qwen4_ed25519","-p",String(sshPort),
      "-o","BatchMode=yes","-o","IdentitiesOnly=yes","-o","ConnectTimeout=8","-o","ServerAliveInterval=10",
      "-o","ServerAliveCountMax=3","-o","ExitOnForwardFailure=yes","-o","StrictHostKeyChecking=accept-new",
      "-o","HostKeyAlias=teraferma-glm-"+l.id,"-L","127.0.0.1:18097:127.0.0.1:18097","root@teraferma.io","bash -s"]);
    channel = child;
    child.stdin.on("error", () => {});
    child.stdin.end(command+"\n");
    child.stderr.resume();
    createInterface({input:child.stdout}).on("line", line => {
      if (channel !== child || !line.startsWith("GLM ")) return;
      ready = line === "GLM ready";
      if (!failed || line !== "GLM exited") message = line.slice(4,160);
      failed = line === "GLM exited" || line.startsWith("GLM error");
    });
    const lost = () => {
      if (channel === child) { ready = false; channel = undefined; if (!failed) message = "Повтор SSH"; }
    };
    child.on("error", lost);
    child.on("close", lost);
  }
  async function stopById(server:number) {
    if (Date.now() - lastStop < 10000) return;
    lastStop = Date.now();
    await api("/instances/stop", {id:server, save:false});
  }
  async function check(cancel = false) {
    let l = state.lease;
    if (!l) return status();
    const finishedGrace = failed && Date.now() >= l.requestedAt + 14 * 60000;
    if ((cancel || finishedGrace || Date.now() >= l.deadline) && !l.stopping) {
      close(); l = {...l, stopping:true}; await store(l);
    }
    if (!l.id) {
      const t = l.requestedAt;
      const matches = (await list()).filter(i => i.gpu === l!.gpu && i.gpu_count === l!.count &&
        i.template === "pytorch" && Math.abs(Date.parse(i.created_at ?? "") - t) < 120000 && i.status !== "stopped");
      if (matches.length !== 1) return status();
      l = {...l, id:matches[0].id}; await store(l);
    }
    if (!l.id) return status();
    if (l.stopping) await stopById(l.id);
    const i = instance.parse(await api("/instances/"+l.id));
    if (i.id !== l.id) throw Error("Другой номер сервера GLM.");
    const cost = i.cost_rub ?? l.cost, transfer = i.traffic_rub ?? l.transfer;
    const elapsed = Math.max(15, Math.ceil((Date.now() - l.requestedAt) / 60000));
    const stopping = l.stopping || !!i.error || Date.now() >= l.deadline ||
      Math.max(cost, elapsed*l.hourly/60) + Math.max(transfer,l.traffic) + reserve(l.hourly,l.traffic) > l.budgetRub ||
      (i.price_rub_hour ?? 0) > l.hourly + .02 ||
      (i.status === "running" && (i.gpu !== l.gpu || i.gpu_count !== l.count));
    const next = {...l, phase:i.status, cost, transfer, stopping};
    if (i.status === "stopped" && !i.billing) {
      close();
      if (!failed) message = null;
      await store(null, next);
      return status();
    }
    if (JSON.stringify(next) !== JSON.stringify(l)) await store(next);
    if (stopping) {
      close(); await stopById(l.id);
    } else if (i.status === "running" && !channel && i.access?.ssh) {
      await connect(l,i.access.ssh.port);
    }
    return status();
  }
  async function receipt() {
    const last = state.last;
    if (state.lease || !last?.id) return status();
    const i = instance.parse(await api("/instances/"+last.id));
    if (i.id !== last.id || i.billing || i.status !== "stopped") throw Error("Остановка GLM ещё не подтверждена.");
    await store(null, {...last, cost:i.cost_rub ?? last.cost, transfer:i.traffic_rub ?? last.transfer});
    return status();
  }
  return { status, offers, start, close, receipt,
    stop: async (requestedAt:number) => {
      if (requestedAt !== state.lease?.requestedAt) throw Error("Номер сеанса GLM изменился.");
      return check(true);
    },
    poll: async () => { try { await check(); } catch { message = "Повтор проверки Терафермы"; } } };
}
