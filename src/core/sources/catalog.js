'use strict';

/**
 * 数据源层 - 清单（catalog）
 * 拉取并缓存三类静态清单：可交易物品 / 紫卡武器 / 紫卡词条
 * 这些清单变动很慢，缓存 12 小时，只在后台静默刷新。
 */

const path = require('path');
const fs = require('fs');
const { readJsonSafe, writeJsonAtomic } = require('../util');

const ASSET_BASE = 'https://warframe.market/static/assets/';
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
// 清单结构版本：字段增减时 +1，让老缓存自动后台刷新（不会丢，刷新失败仍可用旧数据）
const SCHEMA_VERSION = 2;
const SEED_FILE = path.join(__dirname, '..', '..', '..', 'assets', 'catalog.seed.json');
// 套装配方（set → 散件 + 每件需求数），构建期生成随包分发
const RECIPE_FILE = path.join(__dirname, '..', '..', '..', 'assets', 'set-recipes.json');

/** 官方缺图时会给 items/unknown.png / items/unknown.thumb.png，视同没有缩略图 */
function normalizeThumb(p) {
  if (!p) return '';
  if (/items\/unknown(\.thumb)?\.[a-z]+$/i.test(p)) return '';
  return p;
}

class Catalog {
  constructor({ client, logger, dataDir }) {
    this.client = client;
    this.logger = logger;
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'catalog.json');
    this.overlayFile = path.join(dataDir, 'set-recipes.overlay.json');
    // 首次启动：把随包附带的清单快照种进去，用户不用等首次联网就能搜物品
    try {
      if (!fs.existsSync(this.file) && fs.existsSync(SEED_FILE)) {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.copyFileSync(SEED_FILE, this.file);
      }
    } catch (_) {}
    this.data = readJsonSafe(this.file, null);
    this.loading = null;
    this.lastError = null;
    this._recipes = null;
  }

  get ready() {
    return !!(this.data && this.data.items && this.data.items.length);
  }

  get ageMs() {
    if (!this.data) return Infinity;
    // 结构版本不一致：当作已过期，触发一次后台刷新（旧数据继续可用）
    if (this.data.schema !== SCHEMA_VERSION) return Infinity;
    return Date.now() - this.data.fetchedAt;
  }

  async ensureFresh(force = false) {
    if (!force && this.ready && this.ageMs < CACHE_TTL_MS) return this.data;
    if (this.loading) return this.loading;
    this.loading = this._load().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  async _load() {
    try {
      this.logger.info('catalog', '正在刷新物品清单…');
      const [itemsRes, weaponsRes, attrsRes] = await Promise.all([
        this.client.request('/v2/items', { priority: 1, retries: 2 }),
        this.client.request('/v2/riven/weapons', { priority: 1, retries: 2 }),
        this.client.request('/v2/riven/attributes', { priority: 1, retries: 2 }),
      ]);

      const items = (itemsRes.json.data || [])
        .filter((it) => it.tradable !== false)
        .map((it) => ({
          id: it.id,
          slug: it.slug,
          en: it.i18n?.en?.name || it.slug,
          zh: it.i18n?.['zh-hans']?.name || '',
          tags: it.tags || [],
          thumb: normalizeThumb(it.i18n?.en?.thumb),
          subIcon: it.i18n?.en?.subIcon || '',
          setRoot: !!it.setRoot,
          setParts: it.setParts || [],
          maxRank: it.maxRank ?? null,
          ducats: it.ducats ?? null,
          mr: it.reqMasteryRank ?? null,
          vaulted: !!it.vaulted,
          subtypes: it.subtypes || [],
        }));

      const weapons = (weaponsRes.json.data || []).map((w) => ({
        id: w.id,
        slug: w.slug,
        en: w.i18n?.en?.name || w.slug,
        zh: w.i18n?.['zh-hans']?.name || '',
        group: w.group || '',
        rivenType: w.rivenType || '',
        disposition: w.disposition ?? null,
        mr: w.reqMasteryRank ?? null,
      }));

      const attrs = (attrsRes.json.data || []).map((a) => ({
        slug: a.slug,
        en: a.i18n?.en?.name || a.slug,
        zh: a.i18n?.['zh-hans']?.name || '',
        group: a.group || 'default',
        exclusiveTo: a.exclusiveTo || [],
        positiveOnly: !!a.positiveOnly,
        negativeOnly: !!a.negativeOnly,
      }));

      this.data = { schema: SCHEMA_VERSION, fetchedAt: Date.now(), items, weapons, attrs };
      writeJsonAtomic(this.file, this.data);
      this.logger.info('catalog', `清单已更新：物品 ${items.length} / 紫卡武器 ${weapons.length} / 词条 ${attrs.length}`);
      this.lastError = null;
      return this.data;
    } catch (e) {
      this.lastError = e.toJSON ? e.toJSON() : { message: e.message };
      this.logger.warn('catalog', `清单刷新失败：${e.message}`);
      if (this.ready) return this.data; // 有旧缓存就先用旧的
      throw e;
    }
  }

  items() {
    return this.data?.items || [];
  }

  weapons() {
    return this.data?.weapons || [];
  }

  attrs() {
    return this.data?.attrs || [];
  }

  bySlug(slug) {
    if (!slug) return null;
    return this.items().find((i) => i.slug === slug) || null;
  }

  byId(id) {
    if (!id) return null;
    return this.items().find((i) => i.id === id) || null;
  }

  weaponBySlug(slug) {
    return this.weapons().find((w) => w.slug === slug) || null;
  }

  // ---------------- 套装散件配方 ----------------
  /**
   * 随包配方（assets/set-recipes.json）+ 运行时补充层（data/set-recipes.overlay.json）。
   * 随包那份是构建期一次性抓全的，正常路径下这里**不需要任何网络请求**；
   * 只有游戏上了新 Prime、随包文件还没跟上时才走接口，并把结果写进补充层。
   */
  loadRecipes() {
    if (this._recipes) return this._recipes;
    const base = readJsonSafe(RECIPE_FILE, null);
    const overlay = readJsonSafe(this.overlayFile, null);
    const sets = Object.assign({}, (base && base.sets) || {}, (overlay && overlay.sets) || {});
    const needs = {};
    for (const rec of Object.values(sets)) {
      for (const p of rec.parts || []) needs[p.slug] = Number(p.need) || 1;
    }
    Object.assign(needs, (base && base.needs) || {}, (overlay && overlay.needs) || {});
    this._recipes = {
      sets,
      needs,
      fetchedAt: (base && base.fetchedAt) || 0,
      shipped: !!(base && base.sets),
    };
    if (!this._recipes.shipped) {
      this.logger.warn('catalog', '套装配方库缺失（assets/set-recipes.json），散件件数将回退到联网获取');
    }
    return this._recipes;
  }

  /** 套装的散件配方；不在库里返回 null（调用方回退到联网取 setParts） */
  recipeFor(setSlug) {
    if (!setSlug) return null;
    return this.loadRecipes().sets[setSlug] || null;
  }

  /** 一组散件各自的需求件数，缺的一律按 1 计（不阻塞取价） */
  needsOf(slugs) {
    const r = this.loadRecipes();
    const out = {};
    for (const s of slugs || []) out[s] = Number(r.needs[s]) || 1;
    return out;
  }

  /** 同上，但缺的会联网补齐并写进补充层。正常路径一次请求都不发。 */
  async ensurePartNeeds(slugs) {
    const r = this.loadRecipes();
    const list = Array.from(new Set((slugs || []).filter(Boolean)));
    const out = {};
    const missing = [];
    for (const s of list) {
      if (r.needs[s] != null) out[s] = Number(r.needs[s]) || 1;
      else missing.push(s);
    }
    if (!missing.length || !this.client || !this.client.request) {
      for (const s of missing) out[s] = 1;
      return out;
    }

    const learned = {};
    for (const slug of missing) {
      try {
        const res = await this.client.request(`/v2/items/${encodeURIComponent(slug)}`, {
          priority: 3,
          label: `获取 ${slug} 配方`,
        });
        const n = Number(res.json?.data?.quantityInSet);
        learned[slug] = Number.isInteger(n) && n > 0 ? n : 1;
      } catch (e) {
        learned[slug] = 1;
        this.logger.warn('catalog', `散件件数获取失败（按 1 计）：${slug} — ${e.message}`);
      }
    }
    Object.assign(out, learned);
    r.needs = Object.assign({}, r.needs, learned);
    this._writeOverlayNeeds(learned);
    return out;
  }

  _writeOverlayNeeds(learned) {
    if (!Object.keys(learned).length) return;
    try {
      const cur = readJsonSafe(this.overlayFile, null) || { schema: 1, needs: {} };
      cur.schema = cur.schema || 1;
      cur.needs = Object.assign({}, cur.needs || {}, learned);
      cur.updatedAt = Date.now();
      writeJsonAtomic(this.overlayFile, cur);
    } catch (e) {
      this.logger.warn('catalog', `写配方补充层失败：${e.message}`);
    }
  }

  iconUrl(relPath) {
    if (!relPath) return '';
    return `${ASSET_BASE}${relPath}`;
  }

  /**
   * 搜索结果缩略图选哪张：
   * - Prime 战甲散件（含主蓝图）优先用 subIcon —— 官方 thumb 对同一套战甲的
   *   蓝图/机体/头部/系统返回的是同一张全身图，列表里完全分不出来
   * - 其余物品用 thumb；官方缺图（items/unknown.png）时回落 subIcon
   */
  thumbFor(item) {
    if (!item) return '';
    const tags = item.tags || [];
    const isPrimeWarframe = tags.includes('prime') && tags.includes('warframe');
    const isSet = item.setRoot || tags.includes('set');
    if (isPrimeWarframe && !isSet && item.subIcon) return item.subIcon;
    return item.thumb || item.subIcon || '';
  }

  snapshotMeta() {
    const rec = this.loadRecipes();
    return {
      ready: this.ready,
      fetchedAt: this.data?.fetchedAt || 0,
      counts: {
        items: this.items().length,
        weapons: this.weapons().length,
        attrs: this.attrs().length,
      },
      // 配方库状态：shipped=false 说明随包文件没读到（降级到联网，必须在界面上可见）
      recipes: {
        shipped: rec.shipped,
        sets: Object.keys(rec.sets).length,
        fetchedAt: rec.fetchedAt,
      },
      lastError: this.lastError,
    };
  }
}

module.exports = { Catalog, ASSET_BASE };
