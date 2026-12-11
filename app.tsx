import { useEffect, useState } from "react";
import { definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { rpcContract } from "./server";

type Status = z.infer<(typeof rpcContract)["status"]["output"]>;
const descriptions: Record<Status["phase"], string> = {
  off: "Сервер выключен",
  starting: "Тераферма подбирает и запускает RTX 4090",
  restoring: "Тераферма восстанавливает рабочую папку",
  loading: "Qwen4 загружает модель",
  ready: "Qwen4 готова в списке моделей Pi",
  reconnecting: "BB восстанавливает SSH-туннель",
  stopping: "Тераферма сохраняет папку и останавливает сервер",
};
const money = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
function countdown(until: number, now: number) {
  const seconds = Math.max(0, Math.ceil((until - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function useRentalStatus() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<Status | null>(null);
  useEffect(() => {
    let mounted = true;
    const refresh = () => { rpc.call("status").then(value => { if (mounted) setStatus(value); }, () => {}); };
    refresh();
    const poll = setInterval(refresh, 2000);
    return () => { mounted = false; clearInterval(poll); };
  }, [rpc]);
  return { rpc, status, setStatus };
}

function SlotPanel({ compact = false }: { compact?: boolean }) {
  const { rpc, status, setStatus } = useRentalStatus();
  const [now, setNow] = useState(Date.now);
  const [secret, setSecret] = useState("");
  const [engine, setEngine] = useState<"seppia" | "strata">("strata");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"start" | "stop" | "configure" | "auto_stop" | null>(null);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);
  async function act(action: "start" | "stop" | "configure" | "auto_stop") {
    setBusy(action);
    setError("");
    try {
      const next = action === "configure" ? await rpc.call("configure", secret.trim())
        : action === "auto_stop" ? await rpc.call("auto_stop", status?.idleDisabled === true)
        : action === "start" ? await rpc.call("start", { rebuild: true, engine })
        : await rpc.call("stop");
      setStatus(next);
      if (action === "configure" && next.configured && !next.invalidToken) setSecret("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "BB не подтвердил операцию.");
    } finally { setBusy(null); }
  }
  const button = "rounded-md border border-border px-3 py-2 text-sm disabled:opacity-50";
  const needsToken = status && (!status.configured || status.invalidToken);
  const headline = busy === "start" ? "Отправляем запрос на запуск" : busy === "stop" ? "Отправляем запрос на остановку" : status?.phase === "off" && status?.lastStop === "idle" ? "Остановлен после 10 минут простоя" : status?.phase === "stopping" && !status.saving ? "Тераферма останавливает сервер" : status ? descriptions[status.phase] : "Проверяем аренду";
  return <section className={`mx-auto w-full max-w-xl text-foreground ${compact ? "p-3" : "p-6"}`}>
    <h1 className={compact ? "text-base font-semibold" : "text-xl font-semibold"}>RentGPU Fast</h1>
    <p role="status" className="mt-2 flex items-center gap-2 text-sm"><span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${status?.ready ? "bg-emerald-500" : status?.phase && status.phase !== "off" ? "bg-amber-500" : "bg-muted-foreground"}`} />{headline}</p>
    {status?.phase === "off" && status.canUseStrata && <label className="mt-3 flex items-center gap-2 text-sm">Движок
      <select className="rounded-md border border-border bg-background px-2 py-1" value={engine} disabled={Boolean(busy)} onChange={event => setEngine(event.target.value === "strata" ? "strata" : "seppia")}>
        <option value="strata">Strata · 200K</option>
        <option value="seppia">Seppia · эксперимент</option>
      </select>
    </label>}
    <div className="my-5 flex flex-wrap gap-2">
      <button className={`${button} bg-primary text-primary-foreground`} onClick={() => void act("start")} disabled={!status?.configured || status.invalidToken || status.phase !== "off" || Boolean(busy)}>Запустить сервер и начать работать</button>
      <button className={button} onClick={() => void act("stop")} disabled={!status?.canStop || status.invalidToken || Boolean(busy)}>Остановить сервер</button>
      {status?.canStop && <button className={button} onClick={() => void act("auto_stop")} disabled={Boolean(busy)}>{status.idleDisabled ? "Включить автоостановку" : "Отменить автоостановку"}</button>}
    </div>
    {needsToken && <form className="mb-5 space-y-3" onSubmit={event => { event.preventDefault(); void act("configure"); }}>
      <p className="text-sm">Создайте токен в <a className="underline" href={status.tokenSettings} target="_blank" rel="noreferrer">настройках Терафермы</a> в разделе «API-токены» и вставьте его сюда один раз.</p>
      <label className="block text-sm">API-токен Терафермы
        <input type="password" autoComplete="off" value={secret} onChange={event => setSecret(event.target.value)} placeholder="tf_live_…" className="mt-1 block w-full rounded-md border border-border bg-background px-3 py-2 font-mono" required />
      </label>
      <button className={button} disabled={Boolean(busy) || !secret.trim()}>{busy === "configure" ? "Проверяем токен…" : "Подключить токен"}</button>
    </form>}
    {(error || status?.message) && <p role="status" className="mb-4 text-sm">{error || status?.message}</p>}
    {status?.download != null && !status.ready && <progress className="mb-4 h-2 w-full accent-primary" value={status.download} max={1} aria-label="Загрузка основных весов Qwen4" />}
    {status?.ready && status.metrics && <dl className="mb-4 grid grid-cols-2 gap-3 text-sm">
      <div><dt className="text-muted-foreground">Последний ответ</dt><dd className="font-mono tabular-nums">{money.format(status.metrics.decode_tok_s)} ток/с</dd></div>
      <div><dt className="text-muted-foreground">Первый токен на сервере</dt><dd className="font-mono tabular-nums">{money.format(status.metrics.ttft_s)} с</dd></div>
    </dl>}
    {status?.deadline != null && <div className="mb-4">
      <div role="timer" aria-label="Время аренды" className="font-mono text-3xl tabular-nums">{status.billingAt == null ? "0:00" : countdown(now, status.billingAt)}</div>
      <p className="mt-1 text-sm text-muted-foreground">Время платной аренды</p>
    </div>}
    <p className="text-sm text-muted-foreground">{status?.phase === "stopping" ? status.billing === false ? "Тарификация GPU завершена." : "Проверяем состояние тарификации." : status?.idleDisabled ? "Автоостановка отменена для текущей аренды." : status?.active ? "Модель обрабатывает запрос. Отсчёт простоя приостановлен." : status?.idleAt != null ? `До автоостановки по простою ${countdown(status.idleAt, now)}` : "Автоостановка после 10 минут без запросов."}</p>
    {status?.hourlyRub != null && <p className="mt-2 text-sm text-muted-foreground">{money.format(status.hourlyRub)} ₽/ч{status.costRub != null ? ` · аренда ${money.format(status.costRub)} ₽` : ""}{status.trafficRub != null ? ` · трафик ${money.format(status.trafficRub)} ₽` : ""}</p>}
    {status && <a className="mt-3 inline-block text-sm underline" href={status.dashboard} target="_blank" rel="noreferrer">{status.serverId ? `Аренда #${status.serverId}` : "Кабинет Терафермы"}</a>}
  </section>;
}

function CompactSlotPanel() { return <SlotPanel compact />; }
const rentalTab = { id: "gpu-rental", context: { kind: "thread" }, availability: "action" } as const;

export default definePluginApp(app => {
  app.slots.navPanel({ id: "hour-slot", path: "session", title: "RentGPU Fast", icon: "Timer", component: () => <SlotPanel /> });
  app.experimental_sidebarFooter.register({ kind: "disclosure", id: "gpu-rental", label: "Тераферма — управление арендой", icon: "Timer", component: CompactSlotPanel });
  app.slots.experimental_tab({ ...rentalTab, title: "Тераферма", icon: "Timer", component: CompactSlotPanel, layout: "flush" });
  app.slots.experimental_threadAction({
    id: "gpu-rental", title: "Тераферма", icon: "Timer", group: "teraferma", placement: "header",
    useData: () => useRentalStatus().status,
    item: ({ experimental_panel, navigate, data }) => ({
      label: data?.ready ? "Тераферма · готова" : data?.phase === "stopping" ? "Тераферма · остановка" : data?.phase === "off" ? "Тераферма · выключена" : data?.phase === "reconnecting" ? "Тераферма · соединение" : data ? "Тераферма · загрузка" : "Тераферма", icon: "Timer", run() {
        if (!experimental_panel.toggleTab({ tab: rentalTab })) navigate.toPluginPanel("session");
      },
    }),
  });
});
