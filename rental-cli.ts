import { cliCommand, defineCli } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { engineLabels } from "./generation.ts";
import { providerProfiles } from "./rental-provider.ts";
import type { rpcContract } from "./server.ts";
import { gpuProfiles } from "./teraferma.ts";

type Status = z.infer<(typeof rpcContract)["status"]["output"]>;
type Comparison = z.infer<(typeof rpcContract)["compare_providers"]["output"]>;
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

export function rentalCli(readStatus: () => Status, history: () => Receipt[], compare: () => Promise<Comparison>) {
  return defineCli({
    name: "tera-qwen-slot",
    summary: "Статус, история и цены RentGPU Fast",
    commands: {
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
