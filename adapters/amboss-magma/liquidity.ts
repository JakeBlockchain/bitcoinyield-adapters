/**
 * Magma liquidity metrics. None of these is TVL; index.ts explains why.
 */

import { math } from "@bitcoinyield/adapters";

const DAY_MS = 86_400_000;

export interface OrderDetail {
  date: string;
  size: string;
  status: string;
  lnr: string;
}

export interface DailyVolume {
  created_at: string;
  amount: string;
}

/** Amboss's OrderMonitoringStatus values. Undocumented upstream. */
const KNOWN_STATUSES = new Set([
  "ACTIVE",
  "FINISHED",
  "FINISHED_EARLY",
  "NOT_MONITORED",
]);

// Plausible BTC/USD range for the implied-price check below. Wide on purpose:
// it only has to separate a real conversion from an unrelated remainder.
const MIN_IMPLIED_PRICE = 10_000;
const MAX_IMPLIED_PRICE = 1_000_000;

/**
 * Sums BTC capacity across orders Amboss still monitors as ACTIVE.
 *
 * `order_details` has no asset field, and Taproot Asset (USDT) orders report
 * `size` in micro-dollars: a "30 BTC" order is a $3,000 one. Amboss's daily
 * volume series values the same orders in real sats, so each day is checked
 * against it. A day that matches exactly holds only BTC orders. On any other
 * day the USDT orders are the cheapest by rate, and removing them must leave
 * a remainder that converts at a plausible BTC price.
 *
 * Returns null whenever a day cannot be reconciled or the response changes
 * shape, never a partial sum.
 */
export function activeLeasedSats(
  orders: OrderDetail[],
  volumes: DailyVolume[],
  sinceMs: number,
): number | null {
  if (!Array.isArray(orders) || !Array.isArray(volumes)) return null;
  if (orders.length === 0) return null;

  const volumeByDay = new Map<string, number>();
  for (const v of volumes) {
    const sats = toSats(v.amount);
    const day = toDay(v.created_at);
    if (sats === null || day === null) return null;
    volumeByDay.set(day, sats);
  }

  const ordersByDay = new Map<
    string,
    Array<{ size: number; rate: number; active: boolean }>
  >();
  for (const o of orders) {
    const day = toDay(o.date);
    const size = toSats(o.size);
    const rate = Number(o.lnr);
    if (
      day === null ||
      size === null ||
      !Number.isFinite(rate) ||
      !KNOWN_STATUSES.has(o.status)
    )
      return null;
    // The first requested day can be a partial bucket.
    if (Date.parse(day) < sinceMs + DAY_MS) continue;
    const list = ordersByDay.get(day) ?? [];
    list.push({ size, rate, active: o.status === "ACTIVE" });
    ordersByDay.set(day, list);
  }

  let total = 0;
  for (const [day, list] of ordersByDay) {
    if (!list.some((o) => o.active)) continue;
    const volume = volumeByDay.get(day);
    if (volume === undefined) return null;

    const btcOrders = dropAssetOrders(list, volume);
    if (btcOrders === null) return null;
    for (const o of btcOrders) if (o.active) total += o.size;
  }
  return total;
}

function dropAssetOrders<T extends { size: number; rate: number }>(
  list: T[],
  volume: number,
): T[] | null {
  const excess = list.reduce((sum, o) => sum + o.size, 0) - volume;
  if (excess === 0) return list;
  if (excess < 0) return null;

  const cheapestFirst = [...list].sort((a, b) => a.rate - b.rate);
  let units = 0;
  for (let k = 0; k < cheapestFirst.length; k++) {
    units += cheapestFirst[k]!.size;
    const convertedSats = units - excess;
    if (convertedSats <= 0) continue;
    // micro-dollars -> dollars, sats -> BTC
    const impliedPrice = units / 1e6 / (convertedSats / 1e8);
    if (impliedPrice >= MIN_IMPLIED_PRICE && impliedPrice <= MAX_IMPLIED_PRICE)
      return cheapestFirst.slice(k + 1);
  }
  return null;
}

/** Whole, non-negative sats or null. Never 0 as a stand-in for "missing". */
export function toSats(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const sats = Number(value);
  return Number.isSafeInteger(sats) ? sats : null;
}

export function satsToBtc(sats: number | null): number | null {
  return sats === null ? null : math.fromUnits(sats, 8);
}

function toDay(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}
