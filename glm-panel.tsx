import { useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { rpcContract } from "./server";

type State = z.infer<(typeof rpcContract)["glm_status"]["output"]>;
type Offer = z.infer<(typeof rpcContract)["glm_quote"]["output"]>[number];

export function GlmPanel({ blocked, activity }: { blocked: boolean; activity: (active:boolean) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [status, set] = useState<State>();
  const [offers, show] = useState<Offer[]>([]);
  const [budgetRub, budget] = useState(300);
  const [minutes, duration] = useState(20);
  const [busy, working] = useState(false);
  const [issue, error] = useState("");
  useEffect(() => {
    let mounted = true;
    const poll = () => rpc.call("glm_status").then(s => { if (mounted) set(s); }, () => {});
    void poll();
    const timer = setInterval(poll, 4500);
    return () => { mounted = false; clearInterval(timer); };
  }, [rpc]);
  const l = status?.lease;
  useEffect(() => activity(!!l), [activity, !!l]);
  async function act(run: () => Promise<void>) {
    working(true); error("");
    try { await run(); } catch (e) { error(e instanceof Error ? e.message : "Ошибка запроса GLM"); }
    finally { working(false); }
  }
  const last = status?.last;
  return <details className="mb-4 rounded-md border border-border p-3 text-sm" open={l ? true : undefined}>
    <summary className="cursor-pointer">GLM-5.4 · IQ1_M · эксперимент {l ? (status.ready ? "· готова" : "· запуск") : ""}</summary>
    <p className="my-2">Тераферма · AtomicChat Uncensored · 185 ГБ · контекст 4 096 · 1 запрос · от 1 Гбит/с</p>
    <p>H100 с выгрузкой части весов в ОЗУ дала около 5 ток/с. Первый ответ может занять несколько минут.</p>
    {l ? <div aria-live="polite">
      <p>{l.count} × {l.gpu.toUpperCase()} · {l.phase} · {status.message}</p>
      <p>До {new Date(l.deadline).toLocaleTimeString()} · лимит {l.budgetRub} ₽ · начислено {(l.cost+l.transfer).toFixed(2)} ₽</p>
      {status.ready && <p>API на хосте bb <code>http://127.0.0.1:{status.port}/v1</code> · glm-5.4-iq1m</p>}
      <button className="rentgpu-button" disabled={busy || l.stopping}
        onClick={() => void act(async () => set(await rpc.call("glm_stop", {requestedAt:l.requestedAt})))}>
        {l.stopping ? "Останавливается" : "Остановить GLM без сохранения"}</button>
    </div> : <>
      <div className="grid grid-cols-2 gap-2">
        <label className="rentgpu-field">Лимит, ₽<input type="number" min={1} max={5000} disabled={busy}
          value={budgetRub} onChange={e => { budget(Number(e.target.value)); show([]); }}/></label>
        <label className="rentgpu-field">Минут с заказа<input type="number" min={15} max={240} disabled={busy}
          value={minutes} onChange={e => { duration(Number(e.target.value)); show([]); }}/></label>
      </div>
      <p className="my-2">Минимум оплаты 15 минут. Трафик могут досчитать в течение 48 ч. Автостоп требует связи с bb.</p>
      <button className="rentgpu-button" disabled={blocked || busy || !status} onClick={() => void act(async () => {
        show([]);
        const results = await rpc.call("glm_quote", {budgetRub, minutes, minMbps:1000});
        show(results);
        if (!results.length) error("Подходящих предложений в пределах лимита нет.");
      })}>Подобрать GPU для GLM</button>
      {offers.slice(0,5).map(o => <div key={o.offerId} className="my-2">
        <p>{o.count} × {o.gpu.toUpperCase()} · {o.vram} ГБ · {o.full ? "GPU" : "GPU + ОЗУ"} · {o.mbps} Мбит/с</p>
        <p>{o.hourly} ₽/ч с диском · запас на трафик {o.traffic} ₽</p>
        <button className="rentgpu-button" disabled={blocked || busy} onClick={() => void act(async () => {
          set(await rpc.call("glm_start", {...o, confirmed:true})); show([]);
        })}>Арендовать · расчёт {o.estimate} ₽</button>
      </div>)}
      {last && <p className="mt-2">Последняя GLM · {(last.cost+last.transfer).toFixed(2)} ₽
        <button className="rentgpu-button" disabled={busy} onClick={() => void act(async () =>
          set(await rpc.call("glm_receipt")))}>Обновить счёт</button></p>}
    </>}
    {issue && <p role="alert">{issue}</p>}
  </details>;
}
