import { GlmPanel } from "./glm-panel";
import { useEffect, useState } from "react";
import { definePluginApp, experimental_Icon as Icon, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import { adaptiveEnabled, maxReasoningBudget, reasoningEffortSchema, rosettaProfile, agentLimitSchema, agentLimits, contextWindows, engineLabels, engineSchema, longStrataContext, maxGenerationOutput, seppiaDflashProfile, supportsContext, withContext, type AgentLimit, type EngineProfile } from "./generation";
import { gpuModelSchema, gpuProfiles, supportsGpu, type GpuModel } from "./teraferma";
import { defaultUsdRub, providerProfiles, providerSchema, rentalPlanSchema, type RentalProviderId } from "./rental-provider";
import { pendingCommand } from "./thread-activity";
import type { rpcContract } from "./server";
import "./panel.css";

type Status = z.infer<(typeof rpcContract)["status"]["output"]>;
type Preflight = z.infer<(typeof rpcContract)["preflight"]["output"]>;
type Comparison = z.infer<(typeof rpcContract)["compare_providers"]["output"]>;
type Deals = z.infer<(typeof rpcContract)["gpu_deals"]["output"]>;
type Prices = z.infer<(typeof rpcContract)["gpu_price_history"]["output"]>;
type Generation = Status["generation"];
const descriptions: Record<Status["phase"], string> = {
  off: "Сервер выключен",
  starting: "Провайдер запускает сервер",
  restoring: "Рабочая папка восстанавливается",
  loading: "Загрузка модели",
  ready: "GPU ждёт запрос",
  reconnecting: "BB восстанавливает SSH-туннель",
  benchmark: "Аренда для сравнительного замера",
  stopping: "Сохраняем рабочую папку и останавливаем сервер",
};
function liveStage(status: Status) {
  if (status.requestActivity.streaming > 0) return { panel: "GPU отправляет ответ", header: "GPU · ответ" };
  if (status.requestActivity.paused > 0) return { panel: "Пауза в потоке ответа", header: "GPU · пауза" };
  if (status.active > status.requestActivity.queued) return { panel: "Ожидаем первый токен", header: "GPU · первый токен" };
  if (status.requestActivity.queued > 0) return { panel: "Запросы в очереди", header: "GPU · очередь" };
  return { panel: descriptions.ready, header: "GPU · ждёт запрос" };
}
const money = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
const currencyFormats = {
  RUB: new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB" }),
  USD: new Intl.NumberFormat("ru-RU", { style: "currency", currency: "USD" }),
};
const vastChargeFormat = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "USD", maximumFractionDigits: 3 });
const balanceDate = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const tokens = new Intl.NumberFormat("ru-RU");
const contextLabels: Record<Generation["context"], string> = { 32768: "32K", 65536: "64K", 131072: "128K", 204800: "200K", 409600: "400K", [longStrataContext]: "1M" };
function countdown(until: number, now: number) {
  const seconds = Math.max(0, Math.ceil((until - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
function durationLabel(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return hours && remainder ? `${hours} ч ${remainder} мин` : hours ? `${hours} ч` : `${remainder} мин`;
}

function HostSummary({ offer }: { offer: NonNullable<Preflight["offer"]> }) {
  const s = offer.specs;
  const details = [
    `VRAM ${money.format(s.vramGiB)} ГиБ`,
    s.memoryGBs && `${money.format(s.memoryGBs)} ГБ/с`,
    s.pcieGBs && `PCIe ${money.format(s.pcieGBs)} ГБ/с`,
    s.ramGiB && `RAM ${money.format(s.ramGiB)} ГиБ`,
    s.powerW && `до ${tokens.format(s.powerW)} Вт`,
    s.cpuCores && `CPU ${money.format(s.cpuCores)} ядер`,
    s.cpuGHz && `${money.format(s.cpuGHz)} ГГц`,
    s.diskMBs && `диск ${tokens.format(s.diskMBs)} МБ/с`,
    `надёжность ${money.format(offer.reliability * 100)}%`,
  ];
  return <p className="mt-1 text-muted-foreground">По каталогу · {details.filter(Boolean).join(" · ")}</p>;
}

function GpuDeals({ scan }: { scan: Deals }) {
  const { plan, deals, checkedAt, usdRub, downloadGb, engine, minMbps, diskGb } = scan;
  const rub = (value: number) => currencyFormats.RUB.format(value);
  return <section className="rentgpu-deals" aria-label="Цены совместимых GPU" aria-live="polite">
    <h2>По стоимости сеанса</h2>
    <p>{engineLabels[engine]} · {durationLabel(plan.workMinutes)} работы + {durationLabel(plan.setupMinutes)} подготовки</p>
    {deals.map((d, index) => <details key={d.gpu + d.provider}>
      <summary>
        <span className="rentgpu-deal-heading">
          <strong>{gpuProfiles[d.gpu].label} · {providerProfiles[d.provider].name}</strong>
          <b>{rub(d.sessionRub)}</b>
        </span>
        <span>{rub(d.hourlyRub)}/ч с диском · {rub(d.downloadRub)} за загрузку</span>
        <span>Надёжность по данным каталога {money.format(d.reliability * 100)}%</span>
        {d.breakEven && <span>{d.breakEven.workMinutes > 0
          ? <>Чтобы уложиться в цену {gpuProfiles[d.breakEven.gpu].label}, надо выполнить ту же работу за ≈ {money.format(d.breakEven.workMinutes)} мин или быстрее.</>
          : <>Подготовка с загрузкой уже стоит столько же или больше, чем сеанс на {gpuProfiles[d.breakEven.gpu].label}.</>}</span>}
        {d.belowMedianPct !== null && d.belowMedianPct >= 10 &&
          <em>На {money.format(d.belowMedianPct)}% ниже медианы</em>}
        {d.previousLowRub !== null && d.previousLowRub - d.sessionRub >= 0.01 &&
          <em>Новый минимум за 7 дней</em>}
        {index === 0 && <span className="rentgpu-deal-best">Самый дешёвый сеанс</span>}
      </summary>
      <p>Карта {rub(d.hourlyRub - d.diskHourlyRub)}/ч + диск {rub(d.diskHourlyRub)}/ч. Час полезной работы {rub(d.workHourRub)}. В месяц ≈ {rub(d.monthRub)}.</p>
      <p>Предложений в выборке — {d.count}. {d.medianRub !== null && <>Медиана сеанса {rub(d.medianRub)}.</>}</p>
      {d.previousLowRub !== null && <p>Минимум прошлых проверок за 7 дней {rub(d.previousLowRub)}.</p>}
      <p>№{d.offerId} · {tokens.format(d.networkMbps)} Мбит/с</p>
    </details>)}
    {scan.unavailable.map(row => <p key={row.gpu + row.provider}>{gpuProfiles[row.gpu].label} · {providerProfiles[row.provider].name} — {row.problem}</p>)}
    <p>Диск {diskGb} ГБ · разовая загрузка {money.format(downloadGb)} ГБ · от {tokens.format(minMbps)} Мбит/с · курс {money.format(usdRub)} ₽/$.</p>
    <p>Цены на {balanceDate.format(checkedAt)}. Скорость работы карт может различаться. Выбор карты и провайдера не изменён.</p>
    {!scan.historySaved && <p>Не удалось обновить историю цен.</p>}
  </section>;
}

function GpuWatch({ watch, toggle }: { watch: Status["gpuWatch"]; toggle: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const { latest, enabled, limits, lastSentAt, channels, deliveryFailed } = watch;
  const rub = (value: number) => currencyFormats.RUB.format(value);
  async function change() {
    setSaving(true);
    setFailed(false);
    try { await toggle(); }
    catch { setFailed(true); }
    finally { setSaving(false); }
  }
  return <details className="rentgpu-deals rentgpu-watch">
    <summary>
      <span className="rentgpu-deal-heading">
        <strong>Уведомления о скидках</strong>
        <b>{enabled ? "Включены" : "Выключены"}</b>
      </span>
      {enabled && latest && <span>{balanceDate.format(latest.checkedAt)} · найдено {latest.matches.length}
        {latest.failed.length > 0 && " · неполные данные"}{deliveryFailed && " · сбой отправки"}</span>}
    </summary>
    <p>Проверяем Тераферму и Vast.ai раз в час. Порог за карту без диска и трафика. Автоматической аренды нет.</p>
    <p>{gpuModelSchema.options.map(gpu => `${gpuProfiles[gpu].label} ≤ ${limits[gpu]} ₽/ч`).join(" · ")}</p>
    <button type="button" className="rentgpu-button rentgpu-button--full" disabled={saving} onClick={() => void change()}>
      {saving ? "Сохраняем…" : enabled ? "Выключить уведомления" : "Включить уведомления"}
    </button>
    {failed && <p role="alert">Не удалось обновить уведомления. Проверьте состояние и повторите попытку.</p>}
    {enabled && latest && <>
      <p>Сеанс по сохранённому плану · {latest.workMinutes} мин работы + {latest.setupMinutes} мин подготовки · {money.format(latest.usdRub)} ₽/$.</p>
      {latest.matches.map(row => <div key={row.provider + row.gpu} className="rentgpu-watch-row">
        <span className="rentgpu-deal-heading"><strong>{gpuProfiles[row.gpu].label} · {providerProfiles[row.provider].name}</strong>
          <b>{rub(row.sessionRub)}</b></span>
        <p>{rub(row.gpuRub)}/ч за карту · {rub(row.hourlyRub)}/ч с диском<br />
          {engineLabels[row.engine]} · надёжность {money.format(row.reliability * 100)}% · №{row.offerId}</p>
      </div>)}
      {latest.failed.length > 0 && <p>Нет данных по {latest.failed.map(p => gpuProfiles[p.gpu].label + " · " + providerProfiles[p.provider].name).join(", ")}.</p>}
      {latest.historySaved === false && <p role="alert">Часть цен не удалось записать в историю.</p>}
      {deliveryFailed && <p>Не удалось отправить уведомление. Если цена сохранится, повторим при следующей проверке.</p>}
      {lastSentAt !== null && <p>Последняя отправка {balanceDate.format(lastSentAt)} · {channels.join(", ")}.</p>}
    </>}
  </details>;
}

function PriceHistory({ status }: { status: Status }) {
  const rpc = useRpc<typeof rpcContract>();
  const [open, setOpen] = useState(false);
  const [prices, setPrices] = useState<Prices | null>(null);
  const [failed, setFailed] = useState(false);
  const [daily, setDaily] = useState(false);
  const { workMinutes, setupMinutes, usdRub } = status.plan;
  useEffect(() => {
    if (!open) return;
    let active = true;
    setFailed(false);
    setPrices(null);
    rpc.call("gpu_price_history").then(
      data => { if (active) setPrices(data); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [open, rpc, status.gpuWatch.latest?.checkedAt, status.selectedEngine, status.generation.dflash, workMinutes, setupMinutes, usdRub]);
  const hour = (i: number) => String(i).padStart(2, "0") + ":00";
  const days = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
  const rub = (value: number | null) => value === null ? "—" : currencyFormats.RUB.format(value);
  return <details className="rentgpu-deals rentgpu-watch" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><span className="rentgpu-deal-heading"><strong>Когда дешевле арендовать</strong></span>
      <span>Цены по часам и дням недели · Калининград</span></summary>
    {open && !prices && <p>{failed ? "Не удалось прочитать историю. Откройте блок ещё раз." : "Читаем историю…"}</p>}
    {open && prices && <>
      <p>За {prices.windowDays} дней · {workMinutes} + {setupMinutes} мин · {money.format(prices.usdRub)} ₽/$. Медиана самой низкой цены сеанса при каждой плановой проверке.</p>
      <p>{prices.lastAutoAt ? "Последний замер " + balanceDate.format(prices.lastAutoAt) : "Ждём первую плановую проверку."} Минимум за 7 дней учитывает также ручные и архивные проверки.</p>
      <label className="rentgpu-field">Группировка
        <select className="rentgpu-input" value={daily ? "day" : "hour"} onChange={event => setDaily(event.target.value === "day")}>
          <option value="hour">По часам</option><option value="day">По дням недели</option>
        </select>
      </label>
      {prices.series.map(row => {
        const best = daily ? row.bestWeekday : row.bestHour;
        const label = (index: number) => daily ? days[index] : hour(index);
        const bands = (daily ? row.weekdays : row.hours).filter(b => b.checks);
        return <details key={row.provider + row.gpu}>
          <summary>
            <span className="rentgpu-deal-heading"><strong>{gpuProfiles[row.gpu].label} · {providerProfiles[row.provider].name}</strong>
              <b>{rub(row.medianRub)}</b></span>
            <span>В наличии {row.available} из {row.checks} · ошибок {row.errors}</span>
            {row.weekLowRub !== null && <span>Минимум за 7 дней {rub(row.weekLowRub)}</span>}
            {best && <em>Выгоднее в {label(best.index)} · {rub(best.sessionRub)} за сеанс</em>}
          </summary>
          <p>{engineLabels[row.engine]} · {money.format(row.downloadGb)} ГБ за сеанс</p>
          {bands.length > 0 && <table className="rentgpu-prices">
            <thead><tr><th>{daily ? "День" : "Час"}</th><th>Есть</th><th>Карта/ч</th><th>Сеанс</th></tr></thead>
            <tbody>{bands.map(b => <tr key={b.index} data-best={best?.index === b.index}>
              <th scope="row">{label(b.index)}</th><td>{b.available}/{b.checks}</td>
              <td>{rub(b.gpuRub)}</td><td>{rub(b.sessionRub)}</td>
            </tr>)}</tbody>
          </table>}
        </details>;
      })}
      <p>Цены карты и сеанса считаются отдельно. Для рекомендации нужны хотя бы 7 дней наблюдений по часам или 3 недели по дням. Пропуски каталога в цены не входят.</p>
    </>}
  </details>;
}

function ProviderComparison({ comparison }: { comparison: Comparison }) {
  const { gpuModel, minMbps, plan, usdRub, quotes, checkedAt } = comparison;
  const format = (value: number) => currencyFormats.RUB.format(value);
  return <section aria-label="Сравнение провайдеров" aria-live="polite" className="mb-4 rounded-md border border-border p-3 text-sm">
    <p className="font-medium">{gpuProfiles[gpuModel].label} · от {tokens.format(minMbps)} Мбит/с</p>
    <table className="mt-2 w-full text-left tabular-nums">
      <thead><tr className="text-xs text-muted-foreground">
        <th scope="col" className="py-1 pr-1 font-normal">Провайдер</th>
        <th scope="col" className="py-1 text-right font-normal">Час</th>
        <th scope="col" className="py-1 text-right font-normal">Спринт</th>
        <th scope="col" className="py-1 text-right font-normal">Месяц</th>
      </tr></thead>
      <tbody>{quotes.map(({ provider, costs, problem }) => <tr key={provider} className="border-t border-border">
        <th scope="row" className="py-2 pr-1 font-medium">{providerProfiles[provider].name}</th>
        {costs ? <>
          <td className="py-2 pl-1 text-right">{format(costs.hourlyRub)}</td>
          <td className="py-2 pl-1 text-right font-medium">{format(costs.sessionRub)}<span className="block text-xs font-normal text-muted-foreground">из них {format(costs.downloadRub)} за веса</span></td>
          <td className="py-2 pl-1 text-right">{format(costs.monthRub)}</td>
        </> : <td className="py-2 pl-1 text-right text-muted-foreground" colSpan={3}>{problem}</td>}
      </tr>)}</tbody>
    </table>
    <p className="mt-2 text-xs text-muted-foreground">{durationLabel(plan.workMinutes)} работы{plan.setupMinutes > 0 && ` + ${durationLabel(plan.setupMinutes)} подготовки`} · {tokens.format(plan.sessionsPerWeek)} в неделю · курс {money.format(usdRub)} ₽/$ с комиссиями</p>
    <p className="mt-1 text-xs text-muted-foreground">Диск включён. Спринт и месяц учитывают загрузку весов. Цены на {balanceDate.format(checkedAt)}.</p>
  </section>;
}

function RentalReceipt({ receipt, refresh, refreshing }: {
  receipt: NonNullable<Status["lastReceipt"]>;
  refresh: (() => void) | null;
  refreshing: boolean;
}) {
  const formatMoney = receipt.provider === "vast" ? vastChargeFormat : currencyFormats.RUB;
  const { rentalAmount, trafficAmount, inference } = receipt;
  const total = receipt.totalAmount ?? (rentalAmount != null && trafficAmount != null ? rentalAmount + trafficAmount : null);
  const costPerMillion = total != null && inference.outputTokens > 0 && inference.requests === inference.reported
    ? total * 1_000_000 / inference.outputTokens : null;
  const gpu = gpuModelSchema.safeParse(receipt.reportedGpu);
  const chargeStatus = receipt.provider === "vast"
    ? total == null ? "Детализация Vast.ai появится после обработки списаний." : `Списания Vast.ai на ${balanceDate.format(receipt.chargesCheckedAt ?? receipt.stoppedAt)}.`
    : total == null ? "Итоговые списания доступны в кабинете провайдера." : "Суммы получены при остановке. Поздние начисления видны в кабинете провайдера.";
  return <details className="mb-4 rounded-md border border-border p-3 text-sm">
    <summary className="cursor-pointer font-medium">Последняя аренда · {balanceDate.format(receipt.stoppedAt)}{total != null && ` · ${formatMoney.format(total)}`}</summary>
    <p className="mt-2 text-muted-foreground">{gpu.success ? gpuProfiles[gpu.data].label : `Запрос на ${gpuProfiles[receipt.requestedGpu].label}`}{receipt.context != null && ` · ${contextLabels[receipt.context]}`}</p>
    <dl className="mt-2 grid grid-cols-2 gap-3">
      {receipt.readyAt != null && <div><dt className="text-muted-foreground">До готовности</dt><dd className="font-mono">{countdown(receipt.readyAt, receipt.requestedAt)}</dd></div>}
      {inference.firstSuccessAt != null && <div><dt className="text-muted-foreground">До завершения первого ответа</dt><dd className="font-mono">{countdown(inference.firstSuccessAt, receipt.requestedAt)}</dd></div>}
      <div><dt className="text-muted-foreground">Выходные токены</dt><dd className="font-mono">{inference.reported ? tokens.format(inference.outputTokens) : "—"}</dd></div>
      {rentalAmount != null && <div><dt className="text-muted-foreground">GPU и диск</dt><dd className="font-mono">{formatMoney.format(rentalAmount)}</dd></div>}
      {trafficAmount != null && <div><dt className="text-muted-foreground">Трафик</dt><dd className="font-mono">{formatMoney.format(trafficAmount)}</dd></div>}
      {costPerMillion != null && <div><dt className="text-muted-foreground">За 1 млн выходных токенов</dt><dd className="font-mono">{formatMoney.format(costPerMillion)}</dd></div>}
    </dl>
    <p className="mt-2 text-muted-foreground" aria-live="polite">{chargeStatus}</p>
    {receipt.provider === "vast" && <button type="button" className="mt-2 rounded-md border border-border px-3 py-1.5 disabled:opacity-50" disabled={!refresh} onClick={() => refresh?.()}>
      {refreshing ? "Проверяем…" : "Обновить списания"}
    </button>}
  </details>;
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
  const [glmActive, setGlmActive] = useState(false);
  const { rpc, status, setStatus } = useRentalStatus();
  const [now, setNow] = useState(Date.now);
  const [secret, setSecret] = useState("");
  const [preflight, setPreflight] = useState<Preflight | null>(null);
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [deals, setDeals] = useState<Deals | null>(null);
  const [draft, setDraft] = useState<Generation | null>(null);
  const [draftPlan, setDraftPlan] = useState<Status["plan"] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"start" | "stop" | "configure" | "auto_stop" | "generation" | "set_context" | "set_engine" | "set_gpu" | "set_provider" | "set_plan" | "set_agent_limit" | "preflight" | "compare_providers" | "gpu_deals" | "refresh_balance" | "refresh_receipt" | null>(null);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);
  const engine = status?.engine ?? status?.selectedEngine ?? "strata";
  const fixedProfile = engine === seppiaDflashProfile;
  const rosetta = engine === rosettaProfile;
  const options = status && (draft && (status.phase === "off" || status.phase === "ready")
    ? withContext(draft, status.generation.context) : status.generation);
  const plan = draftPlan ?? status?.plan;
  function clearQuotes() {
    setPreflight(null);
    setComparison(null);
    setDeals(null);
  }
  async function act(action: NonNullable<typeof busy>, value?: Generation["context"] | AgentLimit | EngineProfile | GpuModel | RentalProviderId) {
    setBusy(action);
    setError("");
    try {
      if (action === "gpu_deals") {
        const checked = rentalPlanSchema.safeParse(plan);
        if (!checked.success) {
          setError("Проверьте время работы и подготовки, число спринтов и курс доллара.");
          return;
        }
        clearQuotes();
        setDeals(await rpc.call("gpu_deals", { dflash: options?.dflash, plan: checked.data }));
        return;
      }
      if (draftPlan && (action === "set_plan" || action === "preflight" || action === "compare_providers" || action === "start")) {
        const checked = rentalPlanSchema.safeParse(draftPlan);
        if (!checked.success) {
          setError("Проверьте время, число спринтов, курс, лимит расходов и доплату за хост от 0 до 100%.");
          return;
        }
        clearQuotes();
        const next = await rpc.call("set_plan", checked.data);
        setStatus(next);
        if (next.message) return;
        setDraftPlan(null);
      }
      if (action === "set_plan") return;
      if (action === "preflight") {
        clearQuotes();
        setPreflight(await rpc.call("preflight", { rebuild: true, engine, dflash: options?.dflash }));
        return;
      }
      if (action === "compare_providers") {
        clearQuotes();
        setComparison(await rpc.call("compare_providers", { dflash: options?.dflash }));
        return;
      }
      if (action === "set_engine") {
        clearQuotes();
        const selected = engineSchema.safeParse(value);
        if (selected.success) {
          const next = await rpc.call("set_engine", selected.data);
          if (next.selectedEngine === selected.data) setDraft(null);
          setStatus(next);
        }
        return;
      }
      if (action === "set_context") {
        clearQuotes();
        const context = contextWindows.find(limit => limit === value);
        if (context !== undefined) setStatus(await rpc.call("set_context", context));
        return;
      }
      if (action === "set_agent_limit") {
        const limit = agentLimitSchema.safeParse(value);
        if (limit.success) setStatus(await rpc.call("set_agent_limit", limit.data));
        return;
      }
      if (action === "set_gpu") {
        clearQuotes();
        const gpu = gpuModelSchema.safeParse(value);
        if (gpu.success) setStatus(await rpc.call("set_gpu", gpu.data));
        return;
      }
      if (action === "set_provider") {
        setPreflight(null);
        setSecret("");
        const provider = providerSchema.safeParse(value);
        if (provider.success) setStatus(await rpc.call("set_provider", provider.data));
        return;
      }
      if (action === "start") clearQuotes();
      if (action === "configure") setPreflight(null);
      if ((action === "start" || action === "generation") && draft && options) {
        const next = await rpc.call("generation", options);
        setStatus(next);
        if (next.message && (next.phase !== "ready" || next.generation.maxOutput !== options.maxOutput)) return;
        setDraft(null);
      }
      if (action === "generation") return;
      const next = action === "configure" ? status?.provider === "vast" ? await rpc.call("configure_vast", secret.trim()) : await rpc.call("configure", secret.trim())
        : action === "refresh_balance" ? await rpc.call("refresh_balance")
        : action === "refresh_receipt" ? await rpc.call("refresh_receipt")
        : action === "auto_stop" ? await rpc.call("auto_stop", status?.idleDisabled === true)
        : action === "start" ? await rpc.call("start", { rebuild: true, engine })
        : await rpc.call("stop");
      setStatus(next);
      if (action === "configure" && next.configured && !next.invalidToken) setSecret("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "BB не подтвердил операцию.");
    } finally { setBusy(null); }
  }
  const button = "rentgpu-button";
  const control = "rentgpu-input";
  const needsToken = status && (!status.configured || status.invalidToken);
  const canStart = Boolean(!glmActive && status?.configured && !status.invalidToken && status.phase === "off");
  const canQuote = status?.phase === "off";
  const contextFits = !status || supportsContext(status.engine ?? engine, status.generation.context);
  const gpuFits = !status || supportsGpu(status.engine ?? engine, status.gpuModel);
  const inference = status?.inference;
  const gpu = status?.gpu;
  const total = status && (status.costAmount ?? 0) + (status.trafficAmount ?? 0);
  const providerName = status ? providerProfiles[status.provider].name : "RentGPU Fast";
  const formatMoney = currencyFormats[status?.currency ?? "RUB"];
  const balanceTime = status?.balanceCheckedAt == null ? null : balanceDate.format(status.balanceCheckedAt);
  const requests = status?.requestActivity;
  const waiting = status && requests ? status.active - requests.queued - requests.streaming - requests.paused : 0;
  const live = status?.phase === "ready" ? liveStage(status) : null;
  const preparing = status?.phase === "starting" || status?.phase === "restoring" || status?.phase === "loading";
  const progressLabel = status?.download == null ? "Подготовка сервера" : "Загрузка весов";
  const panelMessage = preparing && status?.download == null ? null : status?.message;
  const headline = glmActive ? "GLM-5.4 · Тераферма" : busy === "start" ? "Отправляем запрос на запуск" : busy === "stop" ? "Отправляем запрос на остановку" : status?.phase === "off" && status?.lastStop === "idle" ? "Остановлен после 10 минут простоя" : status?.phase === "stopping" && !status.saving ? "Провайдер останавливает сервер" : live?.panel ?? (status ? descriptions[status.phase] : "Проверяем аренду");
  return <section className={`rentgpu-panel${compact ? " rentgpu-panel--compact" : ""}`}>
    <header className="rentgpu-heading">
      <h1>RentGPU Fast</h1>
      <p role="status" className="rentgpu-status"><span aria-hidden="true" className="rentgpu-status-dot" data-state={status?.ready && (!status.active || requests?.streaming) ? "ready" : status?.phase && status.phase !== "off" ? "busy" : "off"} />{headline}</p>
      {live && requests && requests.oldestRequestAt != null && <p className="rentgpu-activity">
        {[
          waiting > 0 && `Ждут первый токен · ${tokens.format(waiting)}`,
          requests.streaming > 0 && `Получают ответ · ${tokens.format(requests.streaming)}`,
          requests.paused > 0 && `Пауза в ответе · ${tokens.format(requests.paused)}`,
          requests.queued > 0 && `В очереди · ${tokens.format(requests.queued)}`,
        ].filter(Boolean).join(" / ")}
        <span className="rentgpu-activity-timer" aria-label="Время с начала самого раннего открытого запроса">{countdown(now, requests.oldestRequestAt)}</span>
      </p>}
      {status?.ready && requests?.memoryMode === "pause" && <p role="status">Мало ОЗУ на сервере. Новые запросы ждут освобождения памяти до 25 секунд.</p>}
      {status?.ready && requests?.memoryMode === "serial" && <p role="status">Мало ОЗУ на сервере. Новые запросы выполняются по одному.</p>}
    </header>
    <GlmPanel activity={setGlmActive} blocked={status?.phase !== "off"}/>
    {status?.configured && !status.invalidToken && <section aria-label="Состояние аренды" className="rentgpu-overview">
      <div className="rentgpu-overview-tools">
        <button type="button" className="rentgpu-refresh" aria-label="Обновить баланс" title="Обновить баланс" disabled={Boolean(busy)} onClick={() => void act("refresh_balance")}>
          <Icon name="RefreshCw" aria-hidden="true" className={busy === "refresh_balance" ? "rentgpu-refreshing" : undefined} />
        </button>
      </div>
      <dl className="rentgpu-overview-values" data-timed={status.deadline != null}>
        <div>
          <dt>Баланс</dt>
          <dd aria-label={`Баланс · ${providerName}`} title={balanceTime ? `Обновлено ${balanceTime}` : undefined}>{status.balanceAmount == null ? "—" : formatMoney.format(status.balanceAmount)}</dd>
        </div>
        {status.deadline != null && <div>
          <dt>Время аренды</dt>
          <dd role="timer" aria-label="Время платной аренды">{status.billingAt == null ? "0:00" : countdown(now, status.billingAt)}</dd>
        </div>}
      </dl>
      {status.balanceUnavailable && <p className="rentgpu-overview-note" role="status">
        {balanceTime ? `Не удалось обновить · данные на ${balanceTime}` : "Баланс временно недоступен"}
      </p>}
      {preparing && <section className="rentgpu-download" aria-label={progressLabel}>
        <div className="rentgpu-download-label">
          <span>{progressLabel}</span>
          {status.download != null && <strong>{Math.floor(status.download * 100)}%</strong>}
        </div>
        <progress value={status.download ?? undefined} max={1} aria-label={progressLabel} />
        {status.download == null ? status.message && <p role="status">{status.message}</p> : <p>
          {status.download >= 1 ? "Веса скачаны. Подготовка модели…" : status.downloadEtaSeconds != null && status.downloadMbps != null
            ? `${money.format(status.downloadMbps)} Мбит/с · около ${countdown(status.downloadEtaSeconds * 1000, 0)} до конца загрузки`
            : "Оцениваем оставшееся время по скорости загрузки…"}
        </p>}
      </section>}
    </section>}
    {status && <div className="rentgpu-fields">
      <label className="rentgpu-field">Провайдер
        <span className="rentgpu-select"><select className={control} value={status.provider} disabled={status.phase !== "off" || Boolean(busy)} onChange={event => {
          const provider = providerSchema.safeParse(event.target.value);
          if (provider.success && provider.data !== status.provider) void act("set_provider", provider.data);
        }}>
          {providerSchema.options.map(provider => <option key={provider} value={provider}>
            {providerProfiles[provider].name}
          </option>)}
        </select><Icon name="ChevronDown" aria-hidden="true" /></span>
      </label>
      <label className="rentgpu-field">Модель и профиль
        <span className="rentgpu-select"><select className={control} value={engine} disabled={status.phase !== "off" || Boolean(busy)} onChange={event => {
          const selected = engineSchema.safeParse(event.target.value);
          if (selected.success) void act("set_engine", selected.data);
        }}>
          {engineSchema.options.map(profile => <option key={profile} value={profile} disabled={profile === "strata" && !status.canUseStrata}>
            {profile === rosettaProfile ? "" : "Qwen4 · "}{engineLabels[profile]}
          </option>)}
        </select><Icon name="ChevronDown" aria-hidden="true" /></span>
      </label>
      {rosetta && <p className="text-sm text-muted-foreground">
        Pi → rentgpu-rosetta · 32К · до 8 192 токенов на ответ. Вставьте текст функции из Ghidra в новый чат. Инструменты отключены.
      </p>}
      {(status.phase === "off" || status.selectedEngine === seppiaDflashProfile) && <div className="rentgpu-hardware">
      {status.phase === "off" && <label className="rentgpu-field">Видеокарта
        <span className="rentgpu-select"><select className={control} value={status.gpuModel} disabled={Boolean(busy)} onChange={event => {
          const gpu = gpuModelSchema.safeParse(event.target.value);
          if (gpu.success && gpu.data !== status.gpuModel) void act("set_gpu", gpu.data);
        }}>
          {gpuModelSchema.options.map(gpu => (
            <option key={gpu} value={gpu} disabled={!supportsGpu(status.engine ?? engine, gpu)}>
              {gpuProfiles[gpu].label} · {gpuProfiles[gpu].vram} ГБ
            </option>
          ))}
        </select><Icon name="ChevronDown" aria-hidden="true" /></span>
      </label>}
      <label className="rentgpu-field">{status.phase === "off" ? "Контекстное окно" : "Контекст следующего запуска"}
        <span className="rentgpu-select"><select className={control} value={status.nextContext} disabled={rosetta || Boolean(busy)} onChange={event => {
          const context = contextWindows.find(limit => String(limit) === event.target.value);
          if (context !== undefined && context !== status.nextContext) void act("set_context", context);
        }}>
          {contextWindows.map(limit => (
            <option key={limit} value={limit} disabled={!supportsContext(status.selectedEngine, limit)}>
              {contextLabels[limit]} · {tokens.format(limit)} токенов
            </option>
          ))}
        </select><Icon name="ChevronDown" aria-hidden="true" /></span>
      </label>
      </div>}
      <label className="rentgpu-field">Параллельные запросы агентов
        <span className="rentgpu-select"><select className={control} value={status.agentLimit} disabled={rosetta || Boolean(busy)} onChange={event => {
          const limit = agentLimitSchema.safeParse(Number(event.target.value));
          if (limit.success && limit.data !== status.agentLimit) void act("set_agent_limit", limit.data);
        }}>
          {agentLimits.map(limit => <option key={limit} value={limit}>{limit}</option>)}
        </select><Icon name="ChevronDown" aria-hidden="true" /></span>
      </label>
    </div>}
    {status?.phase === "off" && !gpuFits && <p className="mt-2 text-sm text-muted-foreground">Для Seppia выберите RTX 4090. Профиль DFlash2 также поддерживает RTX 3090. Для этой карты доступна Strata.</p>}
    {status?.phase === "off" && !contextFits && <p className="mt-2 text-sm text-muted-foreground">Для окна больше 200K выберите Strata или Seppia · DFlash2.</p>}
    {status?.phase === "off" && plan && (
      <details className="mt-4 rounded-md border border-border p-3 text-sm">
        <summary className="cursor-pointer font-medium">План спринтов · {durationLabel(plan.workMinutes)} × {tokens.format(plan.sessionsPerWeek)} в неделю</summary>
        <form className="mt-3" onSubmit={event => { event.preventDefault(); void act("set_plan"); }}>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {([
              ["workMinutes", "Работа, мин", 1],
              ["setupMinutes", "Подготовка, мин", 0],
              ["sessionsPerWeek", "Спринтов в неделю", 1],
            ] as const).map(([field, label, min]) => (
              <label key={field}>{label}
                <input className={control} type="number" min={min} step="1" value={plan[field]} required disabled={Boolean(busy)} onChange={event => {
                  setDraftPlan({ ...plan, [field]: Number(event.target.value) });
                  clearQuotes();
                }} />
              </label>
            ))}
            <label>Курс с комиссиями, ₽/$
              <input className={control} type="number" min="0.01" step="0.01" value={plan.usdRub === 0 ? "" : plan.usdRub ?? defaultUsdRub} required disabled={Boolean(busy)} onChange={event => {
                setDraftPlan({ ...plan, usdRub: Number(event.target.value) });
                clearQuotes();
              }} />
            </label>
            <label>Доплата за хост, до %
              <input className={control} type="number" min="0" max="100" step="1" value={plan.hostPremiumPct ?? 0} required disabled={Boolean(busy)} onChange={event => {
                setDraftPlan({ ...plan, hostPremiumPct: Number(event.target.value) });
                clearQuotes();
              }} />
            </label>
            <label>Лимит аренды, ₽
              <input className={control} type="number" min="0.01" step="0.01" placeholder="Без лимита" value={plan.maxRentalRub ?? ""} disabled={Boolean(busy)} onChange={event => {
                setDraftPlan({ ...plan, maxRentalRub: event.target.value ? Number(event.target.value) : undefined });
                clearQuotes();
              }} />
            </label>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">При 0% выбираем лучший хост по минимальной цене спринта. Увеличьте лимит, чтобы учесть более дорогие варианты с быстрой памятью и PCIe.</p>
          <label className="mt-3 flex items-center gap-2">
            <input type="checkbox" checked={plan.stopAfterPlan ?? false} disabled={Boolean(busy)} onChange={event => {
              setDraftPlan({ ...plan, stopAfterPlan: event.target.checked });
              clearQuotes();
            }} />
            Остановить через {durationLabel(plan.workMinutes + plan.setupMinutes)} с заказа, включая подготовку
          </label>
          <p className="mt-2 text-xs text-muted-foreground">Лимиты действуют даже во время ответа. BB должен работать. Сумма расчётная, возможны задержки остановки и дополнительные списания за трафик.</p>
          <div className="mt-3 flex gap-2">
            <button type="submit" className={button} disabled={!draftPlan || Boolean(busy)}>Сохранить план</button>
            {draftPlan && <button type="button" className={button} disabled={Boolean(busy)} onClick={() => { setDraftPlan(null); clearQuotes(); }}>Отменить правки</button>}
          </div>
        </form>
      </details>
    )}
    <div className="rentgpu-actions">
      {status?.phase === "off" && <button className={`${button} rentgpu-button--primary rentgpu-button--full`} onClick={() => void act("start")} disabled={!canStart || !contextFits || !gpuFits || Boolean(busy)}>Запустить сервер и начать работать</button>}
      {canQuote && <button className={button} onClick={() => void act("preflight")} disabled={!contextFits || !gpuFits || Boolean(busy)}>{busy === "preflight" ? "Проверяем цену…" : "Проверить цену"}</button>}
      {canQuote && <button className={button} onClick={() => void act("compare_providers")} disabled={!contextFits || !gpuFits || Boolean(busy)}>{busy === "compare_providers" ? "Сравниваем цены…" : "Сравнить провайдеров"}</button>}
      {canQuote && <button className={`${button} rentgpu-button--full`} onClick={() => void act("gpu_deals")} disabled={!contextFits || Boolean(busy)}>{busy === "gpu_deals" ? "Сравниваем карты…" : "Найти дешёвые GPU"}</button>}
      {status && status.phase !== "off" && <button className={`${button} rentgpu-button--full`} onClick={() => void act("stop")} disabled={!status.canStop || status.invalidToken || Boolean(busy)}>Остановить сервер</button>}
      {status?.canStop && status.serverId != null && status.phase !== "benchmark" && <button className="rentgpu-text-button" onClick={() => void act("auto_stop")} disabled={Boolean(busy)}>{status.idleDisabled ? "Включить автоостановку" : "Отменить автоостановку"}</button>}
    </div>
    {status?.phase === "off" && comparison && <ProviderComparison comparison={comparison} />}
    {status?.limitAt != null && <p className="mb-2 text-sm font-medium">До остановки по лимиту {countdown(status.limitAt, now)}</p>}
    {status?.phase === "off" && deals && deals.engine === engine && <GpuDeals scan={deals} />}
    {status?.gpuWatch && <GpuWatch watch={status.gpuWatch} toggle={async () => {
      setStatus(await rpc.call("set_gpu_watch", !status.gpuWatch.enabled));
    }} />}
    {status?.gpuWatch && <PriceHistory status={status} />}
    {status?.phase === "off" && preflight?.provider === status.provider && <section aria-label="Цена перед запуском" aria-live="polite" className="mb-4 rounded-md border border-border p-3 text-sm">
      {preflight.offer && <>
        {preflight.estimate && <>
          <p className="font-medium">Спринт ≈ {formatMoney.format(preflight.estimate.session)} · средний месяц ≈ {formatMoney.format(preflight.estimate.month)}</p>
          <p className="mt-1 text-muted-foreground">{durationLabel(preflight.plan.workMinutes)} работы{preflight.plan.setupMinutes > 0 ? ` + ${durationLabel(preflight.plan.setupMinutes)} подготовки` : ""} · {tokens.format(preflight.plan.sessionsPerWeek)} в неделю</p>
        </>}
        <p className="mt-1 text-muted-foreground">Первый час и загрузка весов ≈ {formatMoney.format(preflight.offer.firstHour)}</p>
        <p className="mt-1 text-muted-foreground">{formatMoney.format(preflight.offer.hourly)}/ч с диском · {formatMoney.format(preflight.offer.download)} за {money.format(preflight.offer.downloadGb)} ГБ</p>
        <HostSummary offer={preflight.offer} />
        {preflight.offer.premium > 1e-9 && <p className="mt-1">Доплата за хост включена · +{formatMoney.format(preflight.offer.premium)} за спринт</p>}
        <p className="mt-1 text-muted-foreground">{tokens.format(preflight.offer.networkMbps)} Мбит/с · проверено в {new Date(preflight.offer.checkedAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}</p>
      </>}
      <p className={preflight.offer ? "mt-2" : undefined}>{preflight.problem ?? (preflight.estimate?.coversSession === false
        ? "На балансе хватает на запуск. Для полного спринта потребуется пополнение."
        : "На балансе хватает на спринт и загрузку весов.")}</p>
    </section>}
    {needsToken && <form className="mb-5 space-y-3" onSubmit={event => { event.preventDefault(); void act("configure"); }}>
      <p className="text-sm">Создайте API-ключ в <a className="underline" href={status.tokenSettings} target="_blank" rel="noreferrer">настройках {providerName}</a> и вставьте его сюда один раз.</p>
      {status.provider === "vast" && <p className="text-sm">Добавьте открытый SSH-ключ из вывода <code>./install.sh</code> в аккаунт Vast.ai.</p>}
      <label className="block text-sm">API-ключ {providerName}
        <input type="password" autoComplete="off" value={secret} onChange={event => setSecret(event.target.value)} placeholder={status.provider === "teraferma" ? "tf_live_…" : undefined} className="mt-1 block w-full rounded-md border border-border bg-background px-3 py-2 font-mono" required />
      </label>
      <button className={button} disabled={Boolean(busy) || !secret.trim()}>{busy === "configure" ? "Проверяем токен…" : "Подключить токен"}</button>
    </form>}
    {(error || panelMessage) && <p role="status" className="mb-4 text-sm">{error || panelMessage}</p>}
    {!rosetta && (status?.phase === "off" || status?.phase === "ready") && options && <details className="mb-4 rounded-md border border-border p-3 text-sm">
      <summary className="cursor-pointer font-medium">Настройки модели</summary>
      <form className="mt-3" onSubmit={event => { event.preventDefault(); void act("generation"); }}>
        <div className="grid grid-cols-2 gap-3">
          {fixedProfile && <label className="col-span-2">
            <input type="checkbox" checked={adaptiveEnabled(options)} disabled={Boolean(busy)}
              onChange={event => setDraft({ ...options, adaptive: event.target.checked })} />
            {" "}Astra S4 · точечные правки и адаптивное мышление
            <span className="block text-muted-foreground">{adaptiveEnabled(options) ? "До 3 072 токенов, при конкуренции до 1 024, xhigh до 8 192. Ручные настройки сохранены." : "Ручной режим. Кэш Astra S4 остаётся включён."}</span>
          </label>}
          <label>Размышление и ответ, токенов
            <input className={control} type="number" min="128" max={Math.min(maxGenerationOutput, options.context - 1)} step="1" value={options.maxOutput} required disabled={Boolean(busy)} onChange={event => setDraft({ ...options, maxOutput: Number(event.target.value) })} />
          </label>
          {engine !== "strata" && (!fixedProfile || !adaptiveEnabled(options)) && <label>Уровень размышления
            <select className={control} value={options.reasoningEffort ?? "auto"} disabled={Boolean(busy)} onChange={event => {
              const effort = reasoningEffortSchema.safeParse(event.target.value);
              setDraft({ ...options, reasoningEffort: effort.data });
            }}>
              <option value="auto">Авто</option>
              <option value="off">Выключен</option>
              <option value="low">Низкий</option>
              <option value="high">Высокий</option>
              <option value="xhigh">Максимальный</option>
            </select>
          </label>}
          {fixedProfile && !adaptiveEnabled(options) &&
            <label>Бюджет размышления, токенов
              <input className={control} type="number" min="1" max={maxReasoningBudget} step="1"
                placeholder="Авто" value={options.reasoningBudget ?? ""} disabled={Boolean(busy) || options.reasoningEffort === "off"}
                onChange={event => {
                  setDraft({ ...options, reasoningBudget: event.target.value === "" ? undefined : Number(event.target.value) });
                  clearQuotes();
                }} />
            </label>}
          {status.phase === "off" && <><label>Температура по умолчанию
            <input className={control} type="number" min="0" max="2" step="any" value={options.temperature ?? ""} placeholder="Авто" disabled={Boolean(busy)} onChange={event => setDraft({ ...options, temperature: event.target.value === "" ? null : Number(event.target.value) })} />
          </label>
          <label>DFlash2
            <select className={control} value={options.dflash ? "on" : "off"} disabled={fixedProfile || Boolean(busy)} onChange={event => {
              setDraft({ ...options, dflash: event.target.value === "on" });
              clearQuotes();
            }}>
              <option value="on">Включён</option>
              <option value="off">Выключен</option>
            </select>
          </label></>}
        </div>
        <div className="mt-3 flex gap-2">
          <button className={button} disabled={!draft || Boolean(busy)}>Сохранить параметры</button>
          {draft && <button className={button} type="button" disabled={Boolean(busy)} onClick={() => { setDraft(null); clearQuotes(); }}>Отменить правки</button>}
        </div>
      </form>
    </details>}
    {status?.engine && options && <p className="mb-3 text-sm text-muted-foreground">
      {gpuProfiles[status.gpuModel].label} · {tokens.format(options.context)} токенов контекста · до {tokens.format(options.maxOutput)} на размышление и ответ
    </p>}
    {status?.ready && status.metrics && <dl className="mb-4 grid grid-cols-2 gap-3 text-sm">
      <div><dt className="text-muted-foreground">Последний ответ</dt><dd className="font-mono tabular-nums">{money.format(status.metrics.decode_tok_s)} ток/с</dd></div>
      {status.metrics.ttft_s != null && <div><dt className="text-muted-foreground">{rosetta ? "Первый токен на Mac с очередью" : "Первый токен на сервере"}</dt><dd className="font-mono tabular-nums">{money.format(status.metrics.ttft_s)} с</dd></div>}
      {status.metrics.prefill_s != null && <div><dt className="text-muted-foreground">Префилл на сервере</dt><dd className="font-mono tabular-nums">{money.format(status.metrics.prefill_s)} с</dd></div>}
      {status.metrics.reused_tokens != null && status.metrics.prompt_tokens != null && status.metrics.reused_tokens <= status.metrics.prompt_tokens && <div>
        <dt className="text-muted-foreground">Токены из KV-кэша</dt>
        <dd className="font-mono tabular-nums">{tokens.format(status.metrics.reused_tokens)} / {tokens.format(status.metrics.prompt_tokens)}</dd>
      </div>}
    </dl>}
    {((status?.engine && status.ready) || Boolean(inference?.requests) || gpu) && <section className="mb-4 rounded-md border border-border p-3" aria-label="Счётчик инференса">
      <h2 className="mb-2 text-sm font-medium">Инференс за аренду</h2>
      <dl className="grid grid-cols-2 gap-3 text-sm">
        <div><dt className="text-muted-foreground">Завершённые запросы</dt><dd className="font-mono tabular-nums">{tokens.format(inference?.requests ?? 0)}{inference?.failed ? ` · ${tokens.format(inference.failed)} ошибок` : ""}</dd></div>
        <div><dt className="text-muted-foreground">Вход / выход, токенов</dt><dd className="font-mono tabular-nums">{inference?.reported ? `${tokens.format(inference.inputTokens)} / ${tokens.format(inference.outputTokens)}` : "—"}</dd></div>
        {inference?.lastUsage && status?.engine && <div><dt className="text-muted-foreground">Вход последнего запроса</dt><dd className="font-mono tabular-nums">{tokens.format(inference.lastUsage.inputTokens)} / {tokens.format(status.generation.context)}</dd></div>}
        {requests?.availableMiB != null && <div><dt className="text-muted-foreground">Доступно ОЗУ на сервере</dt><dd className="font-mono tabular-nums">{money.format(requests.availableMiB / 1024)} ГиБ</dd></div>}
        {gpu?.powerW != null && <div><dt className="text-muted-foreground">Мощность GPU</dt><dd className="font-mono tabular-nums">{money.format(gpu.powerW)} Вт</dd></div>}
        {gpu?.usedMiB != null && gpu.totalMiB != null && <div><dt className="text-muted-foreground">Видеопамять</dt><dd className="font-mono tabular-nums">{money.format(gpu.usedMiB / 1024)} / {money.format(gpu.totalMiB / 1024)} ГиБ</dd></div>}
        {gpu?.utilization != null && <div><dt className="text-muted-foreground">Загрузка GPU</dt><dd className="font-mono tabular-nums">{tokens.format(gpu.utilization)}%</dd></div>}
        {gpu?.temperature != null && <div><dt className="text-muted-foreground">Температура GPU</dt><dd className="font-mono tabular-nums">{tokens.format(gpu.temperature)} °C</dd></div>}
        {gpu && gpu.coveredSeconds > 0 && <div><dt className="text-muted-foreground">Энергия GPU по замерам</dt><dd className="font-mono tabular-nums">≈ {money.format(gpu.energyWh)} Вт·ч</dd></div>}
      </dl>
      {gpu && now - gpu.sampledAt > 25000 && <p className="mt-2 text-xs text-muted-foreground">Последние показания GPU в {new Date(gpu.sampledAt).toLocaleTimeString("ru-RU")}.</p>}
      {inference && inference.reported < inference.requests && <p className="mt-2 text-xs text-muted-foreground">Число токенов получено для {inference.reported} из {inference.requests} запросов.</p>}
    </section>}
    {status?.phase === "off" && status.lastReceipt && <RentalReceipt receipt={status.lastReceipt}
      refresh={busy || needsToken ? null : () => void act("refresh_receipt")} refreshing={busy === "refresh_receipt"} />}
    <p className="text-sm text-muted-foreground">{status?.phase === "stopping" ? status.billing === false ? "Тарификация GPU завершена." : "Проверяем состояние тарификации." : status?.phase === "benchmark" && status.deadline != null ? `До остановки стенда ${countdown(status.deadline, now)}` : status?.idleDisabled ? "Автоостановка отменена для текущей аренды." : status?.active ? "Отсчёт простоя приостановлен, пока запрос открыт." : status?.idleAt != null ? `До автоостановки по простою ${countdown(status.idleAt, now)}` : "Автоостановка после 10 минут без запросов."}</p>
    {status?.hourlyAmount != null && <p className="mt-2 text-sm text-muted-foreground">{formatMoney.format(status.hourlyAmount)}/ч{total != null && (status.costAmount != null || status.trafficAmount != null) ? ` · всего ${formatMoney.format(total)}` : ""}{status.trafficAmount != null ? ` · из них трафик ${formatMoney.format(status.trafficAmount)}` : ""}</p>}
    {status && <a className="mt-3 inline-block text-sm underline" href={status.dashboard} target="_blank" rel="noreferrer">{status.serverId ? `Аренда #${status.serverId}` : `Кабинет · ${providerName}`}</a>}
  </section>;
}

function CompactSlotPanel() { return <SlotPanel compact />; }
const rentalTab = { id: "gpu-rental", context: { kind: "thread" }, availability: "action" } as const;

function useThreadHeaderStatus(threadIds: readonly string[]) {
  const { status } = useRentalStatus();
  const sdk = useSdk();
  const [commands, setCommands] = useState<Record<string, ReturnType<typeof pendingCommand>>>({});
  const threadKey = threadIds.join(",");
  const ready = status?.phase === "ready";
  useEffect(() => {
    if (!ready || !threadKey) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const pairs = await Promise.all(threadKey.split(",").map(async threadId => {
        try {
          const events = await sdk.threads.events.list({ threadId, order: "desc", limit: "12",
            types: ["item/started", "item/completed", "turn/completed"], signal: abort.signal });
          const items = events.filter(row => row.type === "item/started" || row.type === "item/completed" || row.type === "turn/completed");
          return [threadId, pendingCommand(items)] as const;
        } catch { return [threadId, null] as const; }
      }));
      if (abort.signal.aborted) return;
      setCommands(Object.fromEntries(pairs));
      timer = setTimeout(() => void refresh(), 4000);
    };
    void refresh();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [sdk, ready, threadKey]);
  return { status, commands };
}

export default definePluginApp(app => {
  app.slots.navPanel({ id: "hour-slot", path: "session", title: "RentGPU Fast", icon: "Timer", component: () => <SlotPanel /> });
  app.commands.register({
    id: "open-rental-panel",
    title: "RentGPU Fast · Открыть панель аренды",
    isAvailable: ({ threadId }) => threadId !== null,
    run({ experimental_panel }) { experimental_panel.openTab({ tab: rentalTab }); },
  });
  app.experimental_sidebarFooter.register({ kind: "disclosure", id: "gpu-rental", label: "RentGPU Fast", icon: "Timer", component: CompactSlotPanel });
  app.slots.experimental_tab({ ...rentalTab, title: "RentGPU Fast", icon: "Timer", component: CompactSlotPanel, layout: "flush" });
  app.slots.experimental_threadAction({
    id: "gpu-rental", title: "RentGPU Fast", icon: "Timer", group: "teraferma", placement: "header",
    useData: ({ threadIds }) => useThreadHeaderStatus(threadIds),
    item: ({ thread, experimental_panel, navigate, data }) => {
      const status = data?.status;
      const command = status?.phase === "ready" && thread.status === "active" ? data?.commands[thread.id] : null;
      const now = Date.now();
      const timedWait = command?.waitUntil != null && command.waitUntil > now;
      const label = command ? (timedWait ? "Агент · таймер" : "Агент · команда")
        : status?.phase === "ready" ? liveStage(status).header : status?.phase === "stopping" ? "GPU · остановка" : status?.phase === "off" ? "GPU · выключена" : status?.phase === "benchmark" ? "GPU · замер" : status?.phase === "reconnecting" ? "GPU · соединение" : status ? "GPU · загрузка" : "RentGPU Fast";
      const queued = status?.requestActivity.queued ?? 0;
      const detail = command ? (timedWait ? `Ожидание в shell · ещё ${countdown(command.waitUntil!, now)}`
        : `Команда в работе · ${countdown(now, command.startedAt)}`) : queued ? `Запросов в очереди · ${tokens.format(queued)}` : undefined;
      return { label, detail, icon: "Timer", run() {
        if (!experimental_panel.toggleTab({ tab: rentalTab })) navigate.toPluginPanel("session");
      } };
    },
  });
});
