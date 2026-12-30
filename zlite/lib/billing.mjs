import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const NANO_PER_CNY = 1_000_000_000;
const MAX_RECENT_EVENTS = 100;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

// Official DeepSeek CNY peak/off-peak pricing (per token in nano-CNY).
// 1 CNY per 1M tokens === 1,000 nano-CNY per token.
// Peak window: Beijing Time (UTC+8) Mon-Fri 09:00-12:00 and 14:00-18:00.
// Chinese statutory holidays are treated as off-peak when passed in `holidays` (Set of 'YYYY-MM-DD').
export const PRICING_TIERS = {
  "deepseek-flash": {
    name: "deepseek-flash",
    label: "DeepSeek V4.1 Flash 官方峰谷价 (CNY/1M tokens)",
    offPeak: { hit: 20, miss: 1000, out: 4000 },   // 0.02 / 1.00 / 4.00 CNY per 1M
    peak:    { hit: 40, miss: 2000, out: 8000 },   // 0.04 / 2.00 / 8.00 CNY per 1M
  },
  "deepseek-v4-pro": {
    name: "deepseek-v4-pro",
    label: "DeepSeek V4 Pro 官方峰谷价 (CNY/1M tokens)",
    offPeak: { hit: 150, miss: 4500, out: 13500 }, // 0.15 / 4.50 / 13.50 CNY per 1M
    peak:    { hit: 300, miss: 9000, out: 27000 }, // 0.30 / 9.00 / 27.00 CNY per 1M
  },
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(str) {
  return typeof str === "string" && UUID_RE.test(str.trim());
}

export function normalizeUuid(str) {
  return typeof str === "string" ? str.trim().toLowerCase() : "";
}

export function getBeijingParts(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const bj = new Date(d.getTime() + BEIJING_OFFSET_MS);
  const year = bj.getUTCFullYear();
  const month = bj.getUTCMonth() + 1;
  const day = bj.getUTCDate();
  const dow = bj.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  const hour = bj.getUTCHours();
  const minute = bj.getUTCMinutes();
  const second = bj.getUTCSeconds();
  const pad = (n) => String(n).padStart(2, "0");
  return {
    year, month, day, dow, hour, minute, second,
    dateKey: `${year}-${pad(month)}-${pad(day)}`,
    display: `${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}:${pad(second)} CST (UTC+8)`,
  };
}

export function isBeijingPeak(date = new Date(), holidays = null) {
  const p = getBeijingParts(date);
  if (p.dow === 0 || p.dow === 6) return false;
  if (holidays && holidays.has(p.dateKey)) return false;
  const mins = p.hour * 60 + p.minute;
  return (mins >= 9 * 60 && mins < 12 * 60) || (mins >= 14 * 60 && mins < 18 * 60);
}

export function getTierRates(tierName = "deepseek-flash") {
  return PRICING_TIERS[tierName] || PRICING_TIERS["deepseek-flash"];
}

export function nanoPerTokenToCnyPerM(nanoPerTok) {
  return nanoPerTok / 1000;
}

export function formatCny(nano, { minDecimals = 2, maxDecimals = 6 } = {}) {
  const n = Number(nano);
  if (!Number.isFinite(n)) return "0.00";
  const neg = n < 0;
  const abs = Math.abs(n) / NANO_PER_CNY;
  if (abs === 0) return "0." + "0".repeat(minDecimals);
  let decimals = minDecimals;
  if (abs < 0.01) decimals = maxDecimals;
  else if (abs < 1) decimals = Math.min(4, maxDecimals);
  let s = abs.toFixed(decimals);
  if (decimals > minDecimals) {
    s = s.replace(/0+$/, "");
    const parts = s.split(".");
    if (parts.length === 1) s += "." + "0".repeat(minDecimals);
    else if (parts[1].length < minDecimals) s += "0".repeat(minDecimals - parts[1].length);
  }
  return (neg ? "-" : "") + s;
}

export function parseCnyToNano(input, { allowNegative = false } = {}) {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input === 0 || (!allowNegative && input < 0)) return null;
    input = String(input);
  }
  if (typeof input !== "string") return null;
  const s = input.trim();
  if (!/^-?\d+(\.\d{1,9})?$/.test(s)) return null;
  const neg = s.startsWith("-");
  if (neg && !allowNegative) return null;
  const abs = neg ? s.slice(1) : s;
  const [intPart, fracPart = ""] = abs.split(".");
  const fracPadded = fracPart.padEnd(9, "0");
  const mag = Number(intPart) * NANO_PER_CNY + Number(fracPadded);
  const nano = neg ? -mag : mag;
  if (!Number.isSafeInteger(nano) || nano === 0 || (!allowNegative && nano < 0)) return null;
  return nano;
}

function clampInt(val, min, max) {
  const n = Math.floor(Number(val));
  if (!Number.isFinite(n)) return min;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

export function calculateUsageCostNano(usage, { tier = "deepseek-flash", date = new Date(), isPeak = null, holidays = null } = {}) {
  const u = usage && typeof usage === "object" ? usage : {};
  const promptTokens = Math.max(0, Math.floor(Number(u.prompt_tokens ?? u.promptTokens ?? 0) || 0));
  const completionTokens = Math.max(0, Math.floor(Number(u.completion_tokens ?? u.completionTokens ?? 0) || 0));
  const rawCached = u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? u.cachedTokens ?? 0;
  const cachedTokens = clampInt(rawCached, 0, promptTokens);
  const missTokens = Math.max(0, promptTokens - cachedTokens);
  const reasoningTokens = Math.max(0, Math.floor(Number(u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens ?? u.reasoningTokens ?? 0) || 0));

  const tierDef = getTierRates(tier);
  const peak = typeof isPeak === "boolean" ? isPeak : isBeijingPeak(date, holidays);
  const rates = peak ? tierDef.peak : tierDef.offPeak;
  const costNano = cachedTokens * rates.hit + missTokens * rates.miss + completionTokens * rates.out;

  return {
    tier: tierDef.name,
    isPeak: peak,
    promptTokens,
    cachedTokens,
    missTokens,
    completionTokens,
    reasoningTokens,
    costNano,
  };
}

export function createBillingLedger({ logPath, rootUuid = null, pricingTier = "deepseek-flash", holidays = null } = {}) {
  if (!logPath) throw new Error("billing logPath is required");
  const resolvedTier = PRICING_TIERS[pricingTier] ? pricingTier : "deepseek-flash";
  const normalizedRoot = rootUuid ? normalizeUuid(rootUuid) : "";

  const dir = dirname(logPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existsSync(logPath)) {
    writeFileSync(logPath, "", { mode: 0o600 });
  } else {
    try { chmodSync(logPath, 0o600); } catch {}
  }

  const keys = new Map();
  let totalRechargedNano = 0;
  let totalSpentNano = 0;
  let eventCount = 0;
  const recentRecharges = [];
  const recentUsages = [];
  let writeQueue = Promise.resolve();

  function ensureKey(uuid, ts) {
    const norm = normalizeUuid(uuid);
    let rec = keys.get(norm);
    if (!rec) {
      rec = {
        uuid: norm,
        balanceNano: 0,
        rechargedNano: 0,
        spentNano: 0,
        requestCount: 0,
        createdAt: ts,
        updatedAt: ts,
        recharges: [],
        usages: [],
      };
      keys.set(norm, rec);
    }
    return rec;
  }

  function pushRecent(arr, item) {
    arr.push(item);
    if (arr.length > MAX_RECENT_EVENTS) arr.shift();
  }

  function applyEvent(ev) {
    if (!ev || typeof ev !== "object") return false;
    if (ev.type === "recharge") {
      const targetUuid = normalizeUuid(ev.targetUuid);
      const amountNano = Number(ev.amountNano);
      if (!targetUuid || !Number.isSafeInteger(amountNano) || amountNano === 0) return false;
      if (amountNano < 0) {
        const existing = keys.get(targetUuid);
        if (!existing || existing.balanceNano + amountNano < 0) return false;
      }
      const rec = ensureKey(targetUuid, ev.ts);
      rec.balanceNano += amountNano;
      rec.rechargedNano += amountNano;
      rec.updatedAt = ev.ts;
      totalRechargedNano += amountNano;
      eventCount += 1;
      const rE = { id: ev.id, ts: ev.ts, targetUuid, amountNano, amountCny: formatCny(amountNano), isNewUuid: Boolean(ev.isNewUuid), by: ev.by || "admin", note: ev.note || "" };
      pushRecent(recentRecharges, rE);
      pushRecent(rec.recharges, { id: rE.id, ts: rE.ts, amountNano, amountCny: rE.amountCny, note: rE.note });
      return true;
    }
    if (ev.type === "usage") {
      const uuid = normalizeUuid(ev.uuid);
      const costNano = Number(ev.costNano);
      if (!uuid || !Number.isSafeInteger(costNano) || costNano < 0) return false;
      const rec = ensureKey(uuid, ev.ts);
      rec.balanceNano -= costNano;
      rec.spentNano += costNano;
      rec.requestCount += 1;
      rec.updatedAt = ev.ts;
      totalSpentNano += costNano;
      eventCount += 1;
      const pt = Number(ev.promptTokens ?? 0), ct = Number(ev.cachedTokens ?? 0), outt = Number(ev.completionTokens ?? 0), rt = Number(ev.reasoningTokens ?? 0), cc = formatCny(costNano);
      pushRecent(recentUsages, { id: ev.id, ts: ev.ts, uuid, model: ev.model || "", tier: ev.tier || resolvedTier, isPeak: Boolean(ev.isPeak), promptTokens: pt, cachedTokens: ct, completionTokens: outt, reasoningTokens: rt, costNano, costCny: cc });
      pushRecent(rec.usages, { id: ev.id, ts: ev.ts, model: ev.model || "", tier: ev.tier || resolvedTier, isPeak: Boolean(ev.isPeak), promptTokens: pt, cachedTokens: ct, missTokens: Math.max(0, pt - ct), completionTokens: outt, reasoningTokens: rt, costNano, costCny: cc });
      return true;
    }
    return false;
  }

  function replay() {
    const raw = readFileSync(logPath, "utf8");
    if (!raw) return;
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const ev = JSON.parse(line);
        applyEvent(ev);
      } catch (err) {
        console.warn(`[billing] Skipping malformed JSONL line ${i + 1}: ${err?.message ?? err}`);
      }
    }
  }

  replay();

  function appendEvent(ev, validate = null) {
    const run = async () => {
      if (typeof validate === "function") validate();
      const line = JSON.stringify(ev) + "\n";
      appendFileSync(logPath, line, { encoding: "utf8", mode: 0o600 });
      applyEvent(ev);
      return ev;
    };
    const p = writeQueue.then(run, run);
    writeQueue = p.catch(() => {});
    return p;
  }

  function serializeKey(rec) {
    return {
      uuid: rec.uuid,
      isRoot: Boolean(normalizedRoot && rec.uuid === normalizedRoot),
      balanceNano: rec.balanceNano,
      balanceCny: formatCny(rec.balanceNano),
      rechargedNano: rec.rechargedNano,
      rechargedCny: formatCny(rec.rechargedNano),
      spentNano: rec.spentNano,
      spentCny: formatCny(rec.spentNano),
      requestCount: rec.requestCount,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      status: rec.balanceNano > 0 ? "active" : "insufficient_balance",
    };
  }

  function getPricingInfo(date = new Date()) {
    const tierDef = getTierRates(resolvedTier);
    const parts = getBeijingParts(date);
    const isPeak = isBeijingPeak(date, holidays);
    const active = isPeak ? tierDef.peak : tierDef.offPeak;
    return {
      tier: tierDef.name,
      label: tierDef.label,
      currency: "CNY",
      unit: "per_1m_tokens",
      isPeak,
      periodLabel: isPeak ? "高峰时段" : "空闲时段 (半价)",
      beijingTime: parts.display,
      peakWindow: "北京时间周一至周五 09:00-12:00、14:00-18:00（法定节假日与周末全天空闲半价）",
      rates: {
        cacheHit: nanoPerTokenToCnyPerM(active.hit),
        cacheMiss: nanoPerTokenToCnyPerM(active.miss),
        output: nanoPerTokenToCnyPerM(active.out),
      },
      schedule: {
        offPeak: {
          cacheHit: nanoPerTokenToCnyPerM(tierDef.offPeak.hit),
          cacheMiss: nanoPerTokenToCnyPerM(tierDef.offPeak.miss),
          output: nanoPerTokenToCnyPerM(tierDef.offPeak.out),
        },
        peak: {
          cacheHit: nanoPerTokenToCnyPerM(tierDef.peak.hit),
          cacheMiss: nanoPerTokenToCnyPerM(tierDef.peak.miss),
          output: nanoPerTokenToCnyPerM(tierDef.peak.out),
        },
      },
    };
  }

  return {
    logPath,
    pricingTier: resolvedTier,
    getEventCount: () => eventCount,
    getPricingInfo,
    hasKey(uuid) {
      const norm = normalizeUuid(uuid);
      return Boolean(norm && keys.has(norm));
    },
    getBalanceNano(uuid) {
      const norm = normalizeUuid(uuid);
      const rec = keys.get(norm);
      return rec ? rec.balanceNano : 0;
    },
    getPublicBalance(uuid) {
      const norm = normalizeUuid(uuid);
      const rec = keys.get(norm);
      const pricing = getPricingInfo();
      if (!rec) {
        return {
          uuid: norm,
          exists: false,
          balanceNano: 0,
          balanceCny: "0.00",
          rechargedNano: 0,
          rechargedCny: "0.00",
          spentNano: 0,
          spentCny: "0.00",
          requestCount: 0,
          status: "insufficient_balance",
          recentRecharges: [],
          recentUsages: [],
          ...pricing,
        };
      }
      return {
        uuid: rec.uuid,
        exists: true,
        balanceNano: rec.balanceNano,
        balanceCny: formatCny(rec.balanceNano),
        rechargedNano: rec.rechargedNano,
        rechargedCny: formatCny(rec.rechargedNano),
        spentNano: rec.spentNano,
        spentCny: formatCny(rec.spentNano),
        requestCount: rec.requestCount,
        status: rec.balanceNano > 0 ? "active" : "insufficient_balance",
        recentRecharges: [...rec.recharges].reverse(),
        recentUsages: [...rec.usages].reverse(),
        ...pricing,
      };
    },
    async recharge({ targetUuid = "", amountNano, note = "", by = "admin" }) {
      if (!Number.isSafeInteger(amountNano) || amountNano === 0) {
        throw new Error("amountNano must be a non-zero safe integer");
      }
      const trimmed = typeof targetUuid === "string" ? targetUuid.trim() : "";
      let finalUuid;
      if (!trimmed) {
        if (amountNano < 0) {
          throw new Error("负数记账必须指定已存在的目标 UUID");
        }
        finalUuid = randomUUID().toLowerCase();
      } else {
        if (!isValidUuid(trimmed)) {
          throw new Error("Invalid target UUID format");
        }
        finalUuid = normalizeUuid(trimmed);
      }
      const ev = {
        type: "recharge",
        id: randomUUID(),
        ts: new Date().toISOString(),
        targetUuid: finalUuid,
        amountNano,
        isNewUuid: false,
        by: String(by || "admin"),
        note: typeof note === "string" ? note.trim().slice(0, 200) : "",
      };
      await appendEvent(ev, () => {
        if (amountNano < 0) {
          const current = keys.get(finalUuid);
          if (!current) {
            throw new Error("目标 UUID 不存在，无法扣减额度");
          }
          if (current.balanceNano + amountNano < 0) {
            throw new Error("扣减后额度不能小于 0（当前可用额度 " + formatCny(current.balanceNano) + "）");
          }
        }
        ev.isNewUuid = !keys.has(finalUuid);
      });
      const rec = keys.get(finalUuid);
      return {
        event: ev,
        uuid: finalUuid,
        isNewUuid: ev.isNewUuid,
        amountCny: formatCny(amountNano),
        key: serializeKey(rec),
        totalRechargedNano,
        totalRechargedCny: formatCny(totalRechargedNano),
        eventCount,
      };
    },
    async recordUsage({ uuid, model = "gemini-helium", usage, date = new Date() }) {
      const norm = normalizeUuid(uuid);
      if (!norm) return null;
      const calc = calculateUsageCostNano(usage, { tier: resolvedTier, date, holidays });
      const ev = {
        type: "usage",
        id: randomUUID(),
        ts: date instanceof Date ? date.toISOString() : new Date(date).toISOString(),
        uuid: norm,
        model: String(model || "gemini-helium"),
        tier: calc.tier,
        isPeak: calc.isPeak,
        promptTokens: calc.promptTokens,
        cachedTokens: calc.cachedTokens,
        completionTokens: calc.completionTokens,
        reasoningTokens: calc.reasoningTokens,
        costNano: calc.costNano,
      };
      await appendEvent(ev);
      const rec = keys.get(norm);
      return { event: ev, key: serializeKey(rec), costNano: calc.costNano, costCny: formatCny(calc.costNano) };
    },
    getAdminOverview() {
      const totalBalanceNano = totalRechargedNano - totalSpentNano;
      const allKeys = [...keys.values()].map(serializeKey).sort((a, b) => {
        if (a.isRoot !== b.isRoot) return a.isRoot ? -1 : 1;
        return (b.updatedAt || "").localeCompare(a.updatedAt || "");
      });
      return {
        mode: "jsonl-event-sourced",
        totalRechargedNano,
        totalRechargedCny: formatCny(totalRechargedNano),
        totalSpentNano,
        totalSpentCny: formatCny(totalSpentNano),
        totalBalanceNano,
        totalBalanceCny: formatCny(totalBalanceNano),
        keyCount: allKeys.length,
        eventCount,
        pricing: getPricingInfo(),
        keys: allKeys,
        recentRecharges: [...recentRecharges].reverse(),
        recentUsages: [...recentUsages].reverse(),
      };
    },
  };
}
