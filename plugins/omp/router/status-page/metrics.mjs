// Pure snapshot-wide metrics (M01–M12, M24–M27) and operational notices.
// Zero database, DOM, or Node/Bun built-in imports.

import {
  DASH,
  formatCount,
  formatCurrencyPair,
  formatPercent,
  formatRelative,
  formatTokens,
  formatTokensExact,
  UNKNOWN_LABEL,
} from "./format.mjs";
import {
  catalogState,
  globalStore,
  iso,
  metric,
  numberOr,
  storeState,
  unavailable,
} from "./primitives.mjs";
import { contextFor, healthFor } from "./views.mjs";

function sinceText(epoch) {
  const parsed = Date.parse(epoch?.since ?? "");
  if (!Number.isFinite(parsed)) return "尚未启用计数器";
  return `${new Date(parsed).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function tokenMetric(id, label, field, seenField, context, input) {
  const global = globalStore(input);
  const totals = context.tokenTotals;
  const seen = totals.coverage[seenField];
  const available = global && totals.available && seen > 0;
  const reason = !global ? "共享状态不可用" : seen > 0 ? null : "无数据";
  return metric(id, label, available ? formatTokens(totals.totals[field]) : DASH, {
    exact: available ? formatTokensExact(totals.totals[field]) : UNKNOWN_LABEL,
    unit: "tokens",
    scope: "global",
    available,
    reason,
    detail: `自 ${sinceText(totals.epoch)} 起 · 已上报 ${formatCount(seen)} / ${formatCount(totals.coverage.complete)} 请求 · 含直连/非流式`,
    coverage: { observed: seen, complete: totals.coverage.complete },
  });
}

/** M01–M12 and M24–M27. M04/M13–M19/M20–M23 belong to their rows. */
export function buildSnapshotMetrics(input = {}) {
  const context = contextFor(input);
  const metrics = {};
  const global = globalStore(input);
  const period = context.period;

  metrics.M01 = metric("M01", "当前时段", period.label, {
    exact: period.label,
    unit: "text",
    scope: "global",
  });
  metrics.M02 = period.nextSwitch
    ? metric("M02", "下次切换", period.nextSwitch.label, {
        exact: `${period.nextSwitch.label} · ${period.nextSwitch.at}`,
        unit: "text",
        scope: "global",
        detail: period.nextSwitch.at,
      })
    : metric("M02", "下次切换", "21 天内无时段切换", {
        exact: "21 天内无时段切换",
        unit: "text",
        scope: "global",
        tone: "muted",
      });

  const liveWorkers = context.workers.filter((worker) => !worker.stale);
  const oldest = liveWorkers.reduce((max, worker) => Math.max(max, worker.ageMs), 0);
  if (!global) {
    metrics.M03 = unavailable("M03", "全局在途上游请求", "共享状态不可用", {
      unit: "count",
      scope: "global_approx",
      detail: "全局近似",
    });
  } else if (liveWorkers.length === 0) {
    metrics.M03 = unavailable("M03", "全局在途上游请求", "无活跃 worker 心跳", {
      unit: "count",
      scope: "global_approx",
      detail: "全局近似 · 0 workers",
    });
  } else {
    const sum = liveWorkers.reduce((total, worker) => total + worker.inFlight, 0);
    metrics.M03 = metric("M03", "全局在途上游请求", formatCount(sum), {
      exact: formatTokensExact(sum),
      unit: "count",
      scope: "global_approx",
      detail: `全局近似 · ${liveWorkers.length} workers · 最旧 ${Math.round(oldest / 1000)}s`,
    });
  }

  const catalog = catalogState(input);
  if (!global) {
    metrics.M05 = unavailable("M05", "可用/冷却/繁忙账号通道", "共享状态不可用", {
      unit: "count",
      scope: "global",
    });
  } else if (!catalog.ready) {
    metrics.M05 = metric("M05", "可用/冷却/繁忙账号通道", "目录加载中", {
      available: false,
      keepValue: true,
      exact: "目录加载中",
      reason: "目录加载中",
      unit: "count",
      scope: "global",
    });
  } else {
    const counts = { alive: 0, cooling: 0, busy: 0 };
    const seen = new Set();
    for (const route of context.routeInputs) {
      for (const channel of route.channels) {
        for (const unit of channel.units) {
          const key = `${unit.unitRef}\0${channel.model}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const health = healthFor(context, unit.unitRef, channel.model)?.health ?? "alive";
          if (health in counts) counts[health] += 1;
        }
      }
    }
    const total = counts.alive + counts.cooling + counts.busy;
    metrics.M05 = metric(
      "M05",
      "可用/冷却/繁忙账号通道",
      `可用 ${counts.alive} · 冷却 ${counts.cooling} · 繁忙 ${counts.busy} · 通道 ${total}`,
      {
        exact: `可用 ${counts.alive} · 冷却 ${counts.cooling} · 繁忙 ${counts.busy} · 通道 ${total}`,
        unit: "count",
        scope: "global",
      },
    );
  }

  const routeCount = context.routeInputs.length;
  const models = new Set();
  for (const route of context.routeInputs) for (const channel of route.channels) models.add(channel.model);
  metrics.M06 = metric("M06", "Lazy 路由/实际模型", `${routeCount} 条路由 · ${models.size} 个模型`, {
    exact: `${routeCount} 条路由 · ${models.size} 个模型`,
    unit: "count",
    scope: "global",
    detail: "当前计划",
  });

  const affinity = context.affinity;
  if (!affinity.available) {
    metrics.M07 = unavailable("M07", "路由前缀亲和命中率", global ? "无数据" : "共享状态不可用", {
      unit: "percent",
      scope: "global",
      detail: "近 5 分钟",
    });
  } else if (affinity.lookups === 0) {
    metrics.M07 = unavailable("M07", "路由前缀亲和命中率", "无数据", {
      unit: "percent",
      scope: "global",
      detail: "近 5 分钟 · 命中 0 / 查询 0",
    });
  } else {
    metrics.M07 = metric("M07", "路由前缀亲和命中率", formatPercent(affinity.hits, affinity.lookups), {
      exact: `${affinity.hits}/${affinity.lookups}`,
      unit: "percent",
      scope: "global",
      detail: `近 5 分钟 · 命中 ${formatCount(affinity.hits)} / 查询 ${formatCount(affinity.lookups)}`,
      coverage: { observed: affinity.lookups, complete: affinity.lookups },
    });
  }

  metrics.M08 = tokenMetric("M08", "累计未缓存输入", "uncachedInput", "uncachedInput", context, input);
  metrics.M09 = tokenMetric("M09", "累计缓存输入", "cachedInput", "cachedInput", context, input);
  metrics.M10 = tokenMetric("M10", "累计输出", "output", "output", context, input);

  const totals = context.tokenTotals;
  const coverage = totals.coverage;
  const m11Available = global && totals.available && coverage.complete > 0;
  const coverageText = `未缓存 ${formatPercent(coverage.uncachedInput, coverage.complete)} · 缓存 ${formatPercent(coverage.cachedInput, coverage.complete)} · 输出 ${formatPercent(coverage.output, coverage.complete)}`;
  metrics.M11 = m11Available
    ? metric("M11", "Token 上报覆盖率", formatPercent(coverage.uncachedInput, coverage.complete), {
        exact: `未缓存 ${coverage.uncachedInput}/${coverage.complete} · 缓存 ${coverage.cachedInput}/${coverage.complete} · 输出 ${coverage.output}/${coverage.complete}`,
        unit: "percent",
        scope: "global",
        detail: `${coverageText} · 含直连/非流式`,
        coverage: {
          observed: Math.max(coverage.uncachedInput, coverage.cachedInput, coverage.output),
          complete: coverage.complete,
        },
      })
    : unavailable("M11", "Token 上报覆盖率", global ? "无数据" : "共享状态不可用", {
        unit: "percent",
        scope: "global",
        detail: `${coverageText} · 含直连/非流式`,
      });

  const official = totals.officialValue;
  const m12Priced = official !== null && official.pricedModels > 0;
  const m12Available = global && totals.available && m12Priced;
  const m12Reason = !global
    ? "共享状态不可用"
    : !official
      ? "无数据"
      : official.totalModels > 0
        ? "无已定价模型"
        : "无数据";
  const m12Detail = official
    ? `按官方标价估算 · 非账单 · ${official.pricedModels}/${official.totalModels} 模型已定价 · 基准日 ${official.ratesAsOf}`
    : "";
  metrics.M12 = m12Available
    ? metric("M12", "累计官方 API 价格等效价值", formatCurrencyPair(official.valueUsd), {
        exact: formatCurrencyPair(official.valueUsd),
        unit: "usd",
        scope: "global",
        detail: m12Detail,
        tone: "muted",
      })
    : unavailable("M12", "累计官方 API 价格等效价值", m12Reason, {
        unit: "usd",
        scope: "global",
        detail: m12Detail,
      });

  const liveReady =
    liveWorkers.length > 0 ? liveWorkers.every((worker) => worker.catalogReady) : catalog.aggregateReady;
  metrics.M24 = liveReady
    ? metric("M24", "目录就绪", "就绪", {
        exact: "就绪",
        unit: "text",
        scope: "global",
        detail: `${liveWorkers.filter((worker) => worker.catalogReady).length}/${liveWorkers.length} worker 就绪`,
        tone: "positive",
      })
    : unavailable("M24", "目录就绪", "目录加载中", {
        unit: "text",
        scope: "global",
        detail: `${liveWorkers.filter((worker) => worker.catalogReady).length}/${liveWorkers.length} worker 就绪`,
      });

  metrics.M25 = unavailable("M25", "另一时段预览", "未保留该时段预览", {
    unit: "text",
    scope: "n/a",
  });

  const store = storeState(input);
  if (store.mode === "sqlite" && store.available) {
    metrics.M26 = metric("M26", "共享状态", "SQLite · 可用", {
      exact: "SQLite · 可用",
      unit: "text",
      scope: "global",
      detail: "共享存储可用",
      tone: "positive",
    });
  } else if (store.mode === "memory") {
    metrics.M26 = metric("M26", "共享状态", "memory · 仅本 worker", {
      available: false,
      keepValue: true,
      exact: "memory · 仅本 worker",
      reason: "共享状态不可用",
      unit: "text",
      scope: "global",
      detail: "内存模式 · 仅本 worker",
      tone: "warning",
    });
  } else {
    metrics.M26 = unavailable("M26", "共享状态", store.reason ?? "共享状态不可用", {
      unit: "text",
      scope: "global",
      detail: "共享存储不可用",
      tone: "warning",
    });
  }

  const generatedAt = iso(input?.now) ?? new Date().toISOString();
  const snapshotId = context.snapshotId ?? (typeof input?.snapshotId === "string" ? input.snapshotId : DASH);
  metrics.M27 = metric("M27", "上次更新/快照", formatRelative(generatedAt, numberOr(input?.now, Date.now())), {
    exact: generatedAt,
    unit: "text",
    scope: "n/a",
    detail: snapshotId,
  });

  return metrics;
}

export function buildNotices(input = {}) {
  const context = contextFor(input);
  const notices = [];
  const store = storeState(input);
  if (store.mode === "memory") {
    notices.push({
      level: "warning",
      code: "memory_store",
      title: "共享状态不可用",
      message: "当前为内存模式，全局统计显示 —；每 worker 的值只代表本 worker。",
      action: null,
    });
  } else if (!store.available) {
    notices.push({
      level: "error",
      code: "store_unavailable",
      title: "共享状态不可用",
      message: "全局统计显示 —；路由仍可使用，页面会自动重试。",
      action: "retry",
    });
  }
  if (!catalogState(input).ready) {
    notices.push({
      level: "info",
      code: "catalog_loading",
      title: "目录加载中",
      message: "账号通道将在目录就绪后显示，不代表没有账号。",
      action: null,
    });
  }
  if (context.workers.some((worker) => worker.stale && worker.heartbeatAt !== null)) {
    notices.push({
      level: "warning",
      code: "worker_stale",
      title: "worker 心跳过期",
      message: "过期 worker 不计入全局在途；容量行会在 5 分钟后回收。",
      action: null,
    });
  }
  return notices;
}
