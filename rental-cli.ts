import { cliCommand, defineCli } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { engineLabels } from "./generation.ts";
import { providerProfiles } from "./rental-provider.ts";
import type { rpcContract } from "./server.ts";
import { gpuProfiles } from "./teraferma.ts";

type Status = z.infer<(typeof rpcContract)["status"]["output"]>;
type Comparison = z.infer<(typeof rpcContract)["compare_providers"]["output"]>;
type Deals = z.infer<(typeof rpcContract)["gpu_deals"]["output"]>;
type Prices = z.infer<(typeof rpcContract)["gpu_price_history"]["output"]>;
type Receipt = NonNullable<Status["lastReceipt"]>;

const number = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
const rubles = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB" });
const dollars = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "USD", maximumFractionDigits: 3 });
const phases: Record<Status["phase"], string> = {
  off: "сервер выключен",
  starting: "запуск сервера",
  restoring: "восстановление файлов",
  loading: "подготовка модели",
  ready: "модель готова",
  reconnecting: "восстановление SSH-туннеля",
  stopping: "остановка аренды",
  benchmark: "сравнительный замер",
};

function summary(status: Status) {
  const { phase, currency, balanceAmount, balanceCheckedAt, requestActivity, lastReceipt } = status;
  const money = currency === "RUB" ? rubles : dollars;
  const lines = [
    `${providerProfiles[status.provider].name} · ${gpuProfiles[status.gpuModel].label} · ${phases[phase]}`,
    `${engineLabels[status.engine ?? status.selectedEngine]} · окно ${number.format(status.generation.context)} токенов`,
  ];
  if (balanceAmount !== null && balanceCheckedAt !== null) {
    lines.push(`Баланс ${money.format(balanceAmount)} · проверен ${new Date(balanceCheckedAt).toISOString()}`);
  } else {
    lines.push("Сохранённый баланс недоступен.");
  }
  if (phase === "loading" && status.download !== null) {
    const eta = status.downloadEtaSeconds === null ? "" : ` · примерно ${Math.ceil(status.downloadEtaSeconds / 60)} мин`;
    lines.push(`Веса ${Math.floor(status.download * 100)}%${eta}`);
  }
  if (phase === "ready") {
    lines.push(`Запросов выполняется ${status.active - requestActivity.queued} · в очереди ${requestActivity.queued}`);
    if (status.metrics) lines.push(`Последняя генерация ${number.format(status.metrics.decode_tok_s)} ток/с`);
    if (status.idleAt !== null) lines.push(`Автоостановка в ${new Date(status.idleAt).toISOString()}`);
    else if (status.idleDisabled) lines.push("Автоостановка по простою выключена.");
  }
  if (lastReceipt) {
    const { totalAmount, rentalAmount, trafficAmount } = lastReceipt;
    const total = totalAmount ?? (rentalAmount !== null && trafficAmount !== null ? rentalAmount + trafficAmount : null);
    lines.push(total === null ? "Последняя аренда · сумма уточняется" : `Последняя аренда · ${money.format(total)}`);
  }
  return lines.join("\n") + "\n";
}

function comparisonText(comparison: Comparison) {
  const { gpuModel, checkedAt, quotes, usdRub, plan } = comparison;
  const lines = [
    `${gpuProfiles[gpuModel].label} · ${new Date(checkedAt).toISOString()} · курс ${number.format(usdRub)} ₽/$`,
    `Спринт ${plan.workMinutes} мин работы + ${plan.setupMinutes} мин подготовки · ${plan.sessionsPerWeek} в неделю`,
    ...quotes.map(({ provider, costs, problem }) => {
      const name = providerProfiles[provider].name;
      if (!costs) return `${name} · ${problem ?? "Цена недоступна"}`;
      return `${name} · ${rubles.format(costs.hourlyRub)}/ч · ${rubles.format(costs.sessionRub)}/спринт · ${rubles.format(costs.monthRub)}/мес (загрузка ${rubles.format(costs.downloadRub)}/спринт)`;
    }),
  ];
  return lines.join("\n") + "\n";
}

function dealsText(scan: Deals) {
  const { plan, engine, checkedAt, usdRub, downloadGb, diskGb, minMbps, deals, unavailable } = scan;
  const lines = [
    `${engineLabels[engine]} · ${new Date(checkedAt).toISOString()} · расчётный курс ${number.format(usdRub)} ₽/$`,
    `${plan.workMinutes} мин работы + ${plan.setupMinutes} мин подготовки · диск ${diskGb} ГБ · загрузка ${number.format(downloadGb)} ГБ · от ${minMbps} Мбит/с`,
    ...deals.map((d, index) => [
      `${index + 1}. ${providerProfiles[d.provider].name} · ${gpuProfiles[d.gpu].label}`,
      `${rubles.format(d.sessionRub)} за сеанс`, `${rubles.format(d.hourlyRub)}/ч с диском`,
      `${rubles.format(d.downloadRub)} за загрузку`, `${rubles.format(d.workHourRub)}/ч работы`,
      `${d.count} предлож.`, `${number.format(d.networkMbps)} Мбит/с`, `надёжность ${number.format(d.reliability * 100)}%`,
      !d.belowMedianPct ? "" : `ниже медианы на ${number.format(d.belowMedianPct)}%`,
      d.previousLowRub === null ? "" : `минимум прошлых проверок за 7 дней ${rubles.format(d.previousLowRub)}`,
      !d.breakEven ? "" : d.breakEven.workMinutes > 0
        ? `для цены ${gpuProfiles[d.breakEven.gpu].label} нужно справиться за ≈ ${number.format(d.breakEven.workMinutes)} мин или быстрее`
        : `подготовка с загрузкой уже исчерпывает бюджет сеанса ${gpuProfiles[d.breakEven.gpu].label}`,
    ].filter(Boolean).join(" · ")),
    ...unavailable.map(row => `${providerProfiles[row.provider].name} · ${gpuProfiles[row.gpu].label} · ${row.problem}`),
    ...(!scan.historySaved ? ["Не удалось обновить историю цен."] : []),
    "Оценка по цене сеанса с одной загрузкой. Аренда не запускается.",
  ];
  return lines.join("\n") + "\n";
}

function pricesText(report: Prices) {
  const { plan, series, usdRub } = report;
  const weekdays = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
  return [
    `Медиана цены сеанса за последние ${report.windowDays} дней · Калининград · ${plan.workMinutes} + ${plan.setupMinutes} мин · ${usdRub} ₽/$`,
    ...series.map(s => [
      providerProfiles[s.provider].name, gpuProfiles[s.gpu].label, `${s.available}/${s.checks} с картами`, `ошибок ${s.errors}`,
      s.medianRub === null ? "нет плановых цен" : `обычно ${rubles.format(s.medianRub)}`,
      s.weekLowRub === null ? "" : `минимум всех проверок за 7 дней ${rubles.format(s.weekLowRub)}`,
      s.bestHour ? `${String(s.bestHour.index).padStart(2, "0")}:00 · ${rubles.format(s.bestHour.sessionRub!)}` : "час пока не определён",
      s.bestWeekday ? `${weekdays[s.bestWeekday.index]} · ${rubles.format(s.bestWeekday.sessionRub!)}` : "",
    ].filter(Boolean).join(" · ")),
    `Отдельно сохранено старых минимумов ${report.archivedLows}, ручных замеров ${report.manualSamples}.`,
  ].join("\n") + "\n";
}

export function rentalCli(readStatus: () => Status, history: () => Receipt[], compare: () => Promise<Comparison>,
  deals: () => Promise<Deals>, prices: () => Prices) {
  return defineCli({
    name: "tera-qwen-slot",
    summary: "Статус, история и цены RentGPU Fast",
    commands: {
      prices: cliCommand({
        summary: "Когда дешевле арендовать GPU по почасовым наблюдениям из SQLite",
        options: { json: { type: "boolean", description: "Показать каждый час и день недели в JSON" } },
        run({ options }) {
          const result = prices();
          return { exitCode: 0, stdout: options.json ? JSON.stringify(result) : pricesText(result) };
        },
      }),
      alerts: cliCommand({
        summary: "Последняя проверка скидок и состояние уведомлений без запросов к провайдерам",
        options: { json: { type: "boolean", description: "Вернуть состояние в JSON" } },
        run({ options }) {
          const watch = readStatus().gpuWatch;
          if (options.json) return { exitCode: 0, stdout: JSON.stringify(watch) };
          const { enabled, latest, lastSentAt, channels, deliveryFailed } = watch;
          const lines = [
            enabled ? "Проверка скидок включена · раз в час" : "Проверка скидок выключена",
            ...(latest ? [
              `${new Date(latest.checkedAt).toISOString()} · найдено ${latest.matches.length} · пропусков ${latest.failed.length}`,
              ...latest.matches.map(row => `${providerProfiles[row.provider].name} · ${gpuProfiles[row.gpu].label} · ${rubles.format(row.gpuRub)}/ч без диска · ${rubles.format(row.sessionRub)} за сеанс · ${engineLabels[row.engine]}`),
            ] : []),
            ...(lastSentAt ? [`Последняя отправка ${new Date(lastSentAt).toISOString()} · ${channels.join(", ")}`] : []),
            ...(deliveryFailed ? ["Сбой отправки уведомления."] : []),
          ];
          return { exitCode: 0, stdout: lines.join("\n") + "\n" };
        },
      }),
      deals: cliCommand({
        summary: "Найти самые дешёвые совместимые GPU с диском и загрузкой, без аренды",
        options: { json: { type: "boolean", description: "Вернуть предложения и ценовые ориентиры в JSON" } },
        async run({ options }) {
          const result = await deals();
          return { exitCode: 0, stdout: options.json ? JSON.stringify(result) : dealsText(result) };
        },
      }),
      summary: cliCommand({
        summary: "Состояние модели, сохранённый баланс и последняя аренда без запросов к провайдерам",
        run: () => ({ exitCode: 0, stdout: summary(readStatus()) }),
      }),
      compare: cliCommand({
        summary: "Сравнить публичные цены провайдеров для текущего плана в рублях без запуска аренды",
        options: { json: { type: "boolean", description: "Вывести данные сравнения в JSON" } },
        async run({ options }) {
          const result = await compare();
          return { exitCode: 0, stdout: options.json ? JSON.stringify(result) : comparisonText(result) };
        },
      }),
      status: cliCommand({
        summary: "Полный статус аренды в JSON",
        run: () => ({ exitCode: 0, stdout: JSON.stringify(readStatus()) }),
      }),
      history: cliCommand({
        summary: "Последние завершённые аренды в JSON",
        run: () => ({ exitCode: 0, stdout: JSON.stringify(history()) }),
      }),
    },
  });
}
