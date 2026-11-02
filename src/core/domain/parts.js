'use strict';

/**
 * 领域层 - 套装散件对比
 * 输入：套装散件清单 + 每件的原始挂单 + 每件的需求件数
 * 输出：可直接渲染的对比行 + 汇总（整套价 / 散件合计 / 差额）
 *
 * 纯函数，不碰网络。取数在 core/app.js 的 partsCompare 里做。
 *
 * 关键：**散件合计必须按件数乘算**。Akbolto Prime 要 2 个枪管、2 个机匣，
 * 只按单价相加会把成本算掉一半，直接导致「买散件更便宜」的错误结论。
 */

const { snapshotMarket } = require('./rules');

/**
 * @param {Array} parts             [{ slug, zh, en, need?, isBaseSet? }]
 * @param {object} ordersBySlug     slug -> 订单数组，或 { error }
 * @param {object} opts             { buyerFilter, perPart, needs }
 */
function buildCompare(parts, ordersBySlug, opts = {}) {
  const buyerFilter = opts.buyerFilter || 'ingame';
  const perPart = Math.max(1, Math.min(10, Number(opts.perPart) || 3));
  const needsMap = opts.needs || {};

  return (parts || []).map((p) => {
    const rawNeed = p.need != null ? p.need : needsMap[p.slug];
    const need = Math.max(1, Math.trunc(Number(rawNeed)) || 1);
    const base = {
      slug: p.slug,
      zh: p.zh || p.slug,
      en: p.en || p.slug,
      need,
      isBaseSet: !!p.isBaseSet,
    };

    const raw = ordersBySlug ? ordersBySlug[p.slug] : null;
    if (!raw || raw.error || !Array.isArray(raw)) {
      return {
        ...base,
        bestPrice: null,
        lineTotal: null,
        top: [],
        totalEligible: 0,
        error: (raw && raw.error) || 'no-data',
      };
    }
    const snap = snapshotMarket(raw, {
      kind: 'market',
      direction: 'buy',
      targetPrice: 0,
      buyerFilter,
      minQuantity: 1,
    });
    return {
      ...base,
      bestPrice: snap.bestPrice,
      // 这一行要花多少：单价 × 需求件数
      lineTotal: snap.bestPrice == null ? null : snap.bestPrice * need,
      top: (snap.top || []).slice(0, perPart),
      totalEligible: snap.totalEligible || 0,
      error: null,
    };
  });
}

/**
 * 汇总：散件合计（已乘件数） vs 整套价
 * diff > 0 表示散件更贵（买整套更划算），diff < 0 表示散件更便宜。
 */
function summarize(rows, setPrice) {
  const list = rows || [];
  const got = list.filter((r) => !r.error && r.bestPrice != null);
  const partsSum = got.reduce((a, r) => a + (r.lineTotal != null ? r.lineTotal : r.bestPrice * (r.need || 1)), 0);
  // 单价直接相加的口径，只用于对照「乘件数到底差多少」
  const rawSum = got.reduce((a, r) => a + r.bestPrice, 0);
  const set = Number.isFinite(Number(setPrice)) && setPrice != null ? Number(setPrice) : null;
  return {
    partsSum: got.length ? partsSum : null,
    rawSum: got.length ? rawSum : null,
    setPrice: set,
    diff: set != null && got.length ? partsSum - set : null,
    complete: got.length === list.length && list.length > 0,
    missing: list.length - got.length,
    total: list.length,
    multiplied: got.some((r) => (r.need || 1) > 1),
  };
}

module.exports = { buildCompare, summarize };
