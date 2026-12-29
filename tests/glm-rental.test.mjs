import test from "node:test";
import assert from "node:assert/strict";
import { glmOffers, glmPlan, glmRental } from "../glm-rental.ts";

const host = { id: 8, gpu:"h100", num_gpus:1, verified:true, price:476, disk_rub:.007068,
  traffic_rub:0, traffic_up_rub:0, net_down:11887, cpu_cores:26, ram:221, vram:80, disk:949,
  reliability:.999, cuda:"13", disk_bw:816 };
const plan = glmPlan.parse({ budgetRub:129, minutes:15 });
const quotes = (params = {}, options = {}) =>
  glmOffers({offers:[{...host,...params}]}, {...plan,...options});

test("GLM uses full model transfer, extra disk and a stop margin", () => {
  const [offer] = quotes();
  assert.equal(offer.hourly,477.21);
  assert.equal(offer.estimate,119.31);
  assert.equal(offer.disk,230);
  assert.equal(offer.full,false);
  assert.deepEqual(quotes({traffic_rub:.02}),[]);
  assert.deepEqual(quotes({traffic_up_rub:1}),[]);
  assert.deepEqual(quotes({}, {budgetRub:128}),[]);
  assert.deepEqual(quotes({}, {minutes:16}),[]);
  assert.deepEqual(quotes({traffic_rub:null}),[]);
});

test("GLM needs usable RAM plus VRAM and at least a gigabit even with a long plan", () => {
  const slow = {gpu:"rtx-pro-6000",price:50,vram:96,ram:140,net_down:1000};
  assert.equal(quotes(slow, {minutes:45}).length,1);
  assert.deepEqual(quotes({...slow,net_down:999}, {minutes:45}),[]);
  assert.deepEqual(quotes(slow),[]);
  assert.deepEqual(quotes({ram:96}),[]);
  assert.deepEqual(quotes({disk:225}),[]);
  assert.deepEqual(quotes({verified:false}),[]);
  assert.deepEqual(quotes({risky:true}),[]);
  assert.throws(() => glmPlan.parse({...plan,minutes:14}));
  assert.throws(() => glmPlan.parse({...plan,minMbps:999}));
});

test("GLM ignores unrelated stops and closes its own expired lease without saving", async t => {
  const lease = {...quotes()[0], id:987, phase:"running", requestedAt:1, deadline:2,
    cost:0, transfer:0, stopping:false};
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url,init.body]);
    return Response.json(init.body ? {ok:true} : {id:987, status:"stopped", billing:false, cost_rub:119.3});
  });
  const session = glmRental({lease,last:null},async () => {},() => "test",new AbortController().signal);
  await assert.rejects(session.stop(3));
  assert.equal(calls.length,0);
  await session.poll();
  assert.equal(session.status().lease,null);
  assert.equal(session.status().last.cost,119.3);
  assert.deepEqual(JSON.parse(calls[0][1]),{id:987,save:false});
  assert.equal(calls.length,2);
});
