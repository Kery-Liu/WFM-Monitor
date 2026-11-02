'use strict';

/**
 * v1.3.0 回归：新建监控首屏优先
 *
 * 需求：新建监控后首批结果必须早于预算的 10s 下限出现，跑完一轮再回归正常排序。
 * 断言的三个环节：
 *   1. addTarget 的首次排期是「立刻」，而不是 600ms + 随机
 *   2. 首跑取数用 priority 1（插到其它监控前面）
 *   3. 并发槽位占满时，仍然放行一个首跑（预留 1 个位）
 *
 * 全程离线：node scripts/test-firstrun.js
 */

const { Scheduler } = require('../src/core/engine/scheduler');

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? '✓' : '✗'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
}

function makeScheduler() {
  const cfg = {
    global: { maxConcurrent: 2, jitterPct: 0, paused: false, minRequestIntervalMs: 500 },
    schedule: { auto: false, budget: {} },
    network: {},
    notify: {},
  };
  const calls = [];
  const sched = new Scheduler({
    config: { get: () => cfg, setBudgetMemory() {} },
    logger: { info() {}, warn() {}, debug() {} },
    store: {
      getRuntime: () => null,
      setRuntime() {},
      pushHistory() {},
      getHistory: () => [],
      listTargets: () => [],
      getTarget: () => null,
    },
    marketSource: {
      client: { stats: { ok: 0, bytes: 0 } },
      fetchOrders: async (slug, opts) => {
        calls.push({ kind: 'orders', slug, priority: opts && opts.priority });
        return [
          { id: 'o1', type: 'sell', platinum: 10, quantity: 1, rank: 0, user: { ingameName: 'A', status: 'ingame' } },
        ];
      },
    },
    auctionSource: {
      search: async (t, opts) => {
        calls.push({ kind: 'auction', priority: opts && opts.priority });
        return [{ id: 'a1', buyout_price: 100, visible: true, owner: { status: 'ingame' }, item: { weapon_url_name: t.weaponSlug } }];
      },
    },
    notifier: { dispatch: async () => ({ results: [] }) },
    catalog: { attrs: () => [], bySlug: () => null },
  });
  return { sched, calls, cfg };
}

const target = (id, extra = {}) => ({
  id,
  kind: 'market',
  slug: `item_${id}`,
  targetPrice: 50,
  direction: 'buy',
  buyerFilter: 'all',
  minQuantity: 1,
  intervalSec: 60,
  priority: 'normal',
  confirmRounds: 1,
  enabled: true,
  ...extra,
});

(async () => {
  // ---------- 1. addTarget 立刻排期 ----------
  {
    const { sched } = makeScheduler();
    const t0 = Date.now();
    const m = sched.addTarget(target('t1'));
    const delay = m.nextRunAt - t0;
    check('新建监控的首次排期是立刻（<50ms）', delay < 50, `delay=${delay}ms`);
    check('新建监控带首跑标记', m.firstRunPending === true);
  }

  // ---------- 2. 首跑用 priority 1，之后回到 5 ----------
  {
    const { sched, calls } = makeScheduler();
    const m = sched.addTarget(target('t2'));
    await m.tick();
    check('首跑 priority = 1', calls[0] && calls[0].priority === 1, `priority=${calls[0] && calls[0].priority}`);
    check('首跑成功后清标记', m.firstRunPending === false);
    m.scheduleIn(0);
    await m.tick();
    check('第二轮 priority 回到 5', calls[1] && calls[1].priority === 5, `priority=${calls[1] && calls[1].priority}`);
  }

  // ---------- 3. 拍卖目标同样插队 ----------
  {
    const { sched, calls } = makeScheduler();
    const m = sched.addTarget(target('t3', { kind: 'auction', slug: null, weaponSlug: 'torid', auctionMode: 'buyout' }));
    await m.tick();
    check('拍卖首跑 priority = 1', calls[0] && calls[0].kind === 'auction' && calls[0].priority === 1);
  }

  // ---------- 4. 槽位占满时仍放行一个首跑 ----------
  {
    const { sched } = makeScheduler();
    const m = sched.addTarget(target('t4'));
    let ran = 0;
    m.tick = async () => { ran += 1; };
    sched._inflight = sched.maxInflight; // 并发占满
    sched._tick();
    check('并发占满时仍放行首跑', ran === 1, `ran=${ran}`);
  }

  // ---------- 5. 非首跑在槽位占满时不放行 ----------
  {
    const { sched } = makeScheduler();
    const m = sched.addTarget(target('t5'));
    m.firstRunPending = false;
    m.nextRunAt = Date.now() - 1000;
    let ran = 0;
    m.tick = async () => { ran += 1; };
    sched._inflight = sched.maxInflight;
    sched._tick();
    check('并发占满时普通检查不放行', ran === 0, `ran=${ran}`);
  }

  // ---------- 6. 启动载入仍然错峰 ----------
  {
    const { sched } = makeScheduler();
    sched.loadAll.call(sched); // 无目标，只为确认不抛
    const t0 = Date.now();
    const m = sched._attach(target('t6'), { immediate: false });
    const delay = m.nextRunAt - t0;
    check('启动载入仍错峰（≥600ms）', delay >= 590, `delay=${delay}ms`);
  }

  // ---------- 7. 多个首跑并存时优先于普通到期目标 ----------
  {
    const { sched } = makeScheduler();
    const oldM = sched.addTarget(target('old'));
    oldM.firstRunPending = false;
    oldM.nextRunAt = Date.now() - 60000; // 逾期最久
    const newM = sched.addTarget(target('new'));
    const order = [];
    oldM.tick = async () => { order.push('old'); };
    newM.tick = async () => { order.push('new'); };
    sched._inflight = sched.maxInflight - 1; // 只剩一个槽
    sched._tick();
    check('首跑优先于逾期目标', order[0] === 'new', `order=${order.join(',')}`);
  }

  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})();
