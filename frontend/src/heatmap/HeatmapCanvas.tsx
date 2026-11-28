import { useEffect, useRef, useState, type PointerEvent } from 'react';

export type HeatmapFocusMode = 'SPOT' | 'ALL';

/** Wire contract emitted by backend/app/heatmap. */
export interface HeatmapBucket {
  instrument?: string;
  timestamp: number;
  mid_price: number;
  bids: Record<string, number>;
  asks: Record<string, number>;
  trades?: TradePrint[];
}

export interface LiquidationMarkerPoint {
  timestamp: number;
  price: number;
  side: 'LONG' | 'SHORT';
  sizeUsd?: number;
}

export interface LiquidationZoneLevel {
  price: number;
  side: 'LONG' | 'SHORT';
}

interface TradePrint {
  id?: string | number;
  timestamp: number;
  bucket_timestamp?: number;
  price: number;
  quantity: number;
  side: 'buy' | 'sell' | 'unknown';
  aggressor_source?: string;
}

type HeatmapBucketWithTrades = HeatmapBucket & {
  trades?: TradePrint[];
};

interface HeatmapProps {
  buckets: HeatmapBucket[];
  currentMidPrice: number | null;
  liquidationZones?: LiquidationZoneLevel[];
  liquidationMarkers?: LiquidationMarkerPoint[];
  showVolumeProfile?: boolean;
  zoomLevel?: number;
  panOffsetRatio?: number;
  focusMode?: HeatmapFocusMode;
  onWheelZoom?: (deltaY: number) => void;
}

interface LevelStats {
  bidQty: number;
  askQty: number;
  totalQty: number;
  observations: number;
  firstIndex: number;
  lastIndex: number;
  lastSeenIndex: number;
  averageQty: number;
}

interface TradeLevelStats {
  price: number;
  totalQty: number;
  buyQty: number;
  sellQty: number;
  firstIndex: number;
  lastIndex: number;
}

interface TradeBubble {
  timestamp: number;
  price: number;
  quantity: number;
  side: 'buy' | 'sell';
  source: 'exchange_confirmed' | 'other';
}

interface ScreenBubble extends TradeBubble {
  x: number;
  y: number;
  radius: number;
}

const PALETTE = {
  canvas: '#030408',
  grid: 'rgba(137, 151, 174, 0.075)',
  axis: '#8993a5',
  askLow: [62, 20, 102] as const,
  askHigh: [171, 75, 246] as const,
  bidLow: [0, 70, 31] as const,
  bidHigh: [0, 235, 54] as const,
  fresh: '#FF8A00',
  persistent: '#FFD400',
  highVolume: '#00D9FF',
  buy: ['#d9ffff', '#00cce9', '#087caa'] as const,
  sell: ['#ffe3ff', '#dc20d0', '#781080'] as const,
};

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

function quantile(values: number[], q: number): number {
  if (!values.length) return 1;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))] || 1;
}

function mixColor(
  low: readonly [number, number, number],
  high: readonly [number, number, number],
  intensity: number,
  alpha: number
): string {
  const t = clamp(intensity, 0, 1);
  const r = Math.round(low[0] + (high[0] - low[0]) * t);
  const g = Math.round(low[1] + (high[1] - low[1]) * t);
  const b = Math.round(low[2] + (high[2] - low[2]) * t);
  return `rgba(${r}, ${g}, ${b}, ${clamp(alpha, 0, 1)})`;
}

function drawSphere(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  side: 'buy' | 'sell',
  confirmed: boolean
): void {
  const r = clamp(radius, 2.4, 15.5);
  const colors = side === 'buy' ? PALETTE.buy : PALETTE.sell;

  ctx.save();
  ctx.shadowColor = side === 'buy'
    ? 'rgba(0, 193, 226, 0.23)'
    : 'rgba(211, 28, 199, 0.22)';
  ctx.shadowBlur = Math.min(8, r * 0.55);
  ctx.shadowOffsetX = 0.7;
  ctx.shadowOffsetY = 1.1;

  const gradient = ctx.createRadialGradient(
    x - r * 0.34,
    y - r * 0.38,
    Math.max(0.4, r * 0.08),
    x + r * 0.08,
    y + r * 0.08,
    r * 1.08
  );
  gradient.addColorStop(0, colors[0]);
  gradient.addColorStop(0.34, colors[1]);
  gradient.addColorStop(1, colors[2]);

  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = gradient;
  ctx.fill();

  ctx.shadowBlur = 0;
  ctx.lineWidth = confirmed ? 0.9 : 0.65;
  ctx.strokeStyle = side === 'buy'
    ? 'rgba(170, 250, 255, 0.68)'
    : 'rgba(255, 181, 250, 0.66)';
  ctx.stroke();

  // Small specular highlight gives the bubble its glass-like 3D finish.
  ctx.beginPath();
  ctx.arc(x - r * 0.29, y - r * 0.31, Math.max(0.8, r * 0.17), 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255,255,255,0.42)';
  ctx.fill();
  ctx.restore();
}

function collectTrades(buckets: HeatmapBucket[]): TradeBubble[] {
  const deduped = new Map<string, TradeBubble>();

  for (const bucket of buckets as HeatmapBucketWithTrades[]) {
    for (const trade of bucket.trades ?? []) {
      if (
        !Number.isFinite(trade.timestamp) ||
        !Number.isFinite(trade.price) ||
        !Number.isFinite(trade.quantity) ||
        trade.quantity <= 0 ||
        (trade.side !== 'buy' && trade.side !== 'sell')
      ) {
        continue;
      }

      const key = trade.id != null
        ? String(trade.id)
        : `${trade.timestamp}:${trade.price}:${trade.quantity}:${trade.side}`;

      deduped.set(key, {
        timestamp: Number(trade.bucket_timestamp ?? trade.timestamp),
        price: trade.price,
        quantity: trade.quantity,
        side: trade.side,
        source: trade.aggressor_source === 'exchange_confirmed'
          ? 'exchange_confirmed'
          : 'other',
      });
    }
  }

  return Array.from(deduped.values()).sort((a, b) => a.timestamp - b.timestamp);
}

function buildLevelStats(buckets: HeatmapBucket[]): {
  levels: Map<number, LevelStats>;
  sideLevels: Array<{
    price: number;
    side: 'bid' | 'ask';
    observations: number;
    firstIndex: number;
    lastIndex: number;
    streakStartIndex: number;
    streakObservations: number;
    totalQty: number;
    averageQty: number;
  }>;
  quantityValues: number[];
} {
  const levels = new Map<number, LevelStats>();
  const sideMap = new Map<string, {
    price: number;
    side: 'bid' | 'ask';
    observations: number;
    firstIndex: number;
    lastIndex: number;
    streakStartIndex: number;
    streakObservations: number;
    totalQty: number;
    averageQty: number;
  }>();
  const quantityValues: number[] = [];

  buckets.forEach((bucket, index) => {
    const addSide = (bookSide: Record<string, number>, side: 'bid' | 'ask') => {
      for (const [priceText, rawQty] of Object.entries(bookSide ?? {})) {
        const price = Number(priceText);
        const qty = Number(rawQty);
        if (!Number.isFinite(price) || !Number.isFinite(qty) || qty <= 0) continue;

        quantityValues.push(qty);
        const level = levels.get(price) ?? {
          bidQty: 0,
          askQty: 0,
          totalQty: 0,
          observations: 0,
          firstIndex: index,
          lastIndex: index,
          lastSeenIndex: index,
          averageQty: 0,
        };
        if (side === 'bid') level.bidQty += qty;
        else level.askQty += qty;
        level.totalQty += qty;
        level.observations += 1;
        level.firstIndex = Math.min(level.firstIndex, index);
        level.lastIndex = index;
        level.lastSeenIndex = index;
        levels.set(price, level);

        const sideKey = `${side}:${price}`;
        const sideLevel = sideMap.get(sideKey) ?? {
          price, side, observations: 0, firstIndex: index, lastIndex: index,
          streakStartIndex: index, streakObservations: 0,
          totalQty: 0, averageQty: 0,
        };
        if (index - sideLevel.lastIndex > 2) {
          sideLevel.streakStartIndex = index;
          sideLevel.streakObservations = 0;
        }
        sideLevel.observations += 1;
        sideLevel.streakObservations += 1;
        sideLevel.firstIndex = Math.min(sideLevel.firstIndex, index);
        sideLevel.lastIndex = index;
        sideLevel.totalQty += qty;
        sideMap.set(sideKey, sideLevel);
      }
    };
    addSide(bucket.bids, 'bid');
    addSide(bucket.asks, 'ask');
  });

  for (const level of levels.values()) {
    level.averageQty = level.totalQty / Math.max(1, level.observations);
  }
  const sideLevels = Array.from(sideMap.values());
  for (const level of sideLevels) {
    level.averageQty = level.totalQty / Math.max(1, level.observations);
  }
  return { levels, sideLevels, quantityValues };
}

function buildExecutedVolumeStats(buckets: HeatmapBucket[]): {
  levels: TradeLevelStats[];
  quantities: number[];
} {
  const byPrice = new Map<number, TradeLevelStats>();

  buckets.forEach((bucket, index) => {
    const trades = (bucket as HeatmapBucketWithTrades).trades ?? [];
    for (const trade of trades) {
      const price = Number(trade.price);
      const quantity = Number(trade.quantity);
      if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(quantity) || quantity <= 0) continue;
      if (trade.side !== 'buy' && trade.side !== 'sell') continue;

      const level = byPrice.get(price) ?? {
        price, totalQty: 0, buyQty: 0, sellQty: 0, firstIndex: index, lastIndex: index,
      };
      level.totalQty += quantity;
      if (trade.side === 'buy') level.buyQty += quantity;
      else level.sellQty += quantity;
      level.lastIndex = index;
      byPrice.set(price, level);
    }
  });

  const levels = Array.from(byPrice.values());
  return { levels, quantities: levels.map((level) => level.totalQty) };
}


interface HeatmapDerivedData {
  bookMin: number;
  bookMax: number;
  levels: Map<number, LevelStats>;
  sideLevels: ReturnType<typeof buildLevelStats>['sideLevels'];
  quantityValues: number[];
  executedVolume: ReturnType<typeof buildExecutedVolumeStats>;
  trades: TradeBubble[];
  volumeByBucket: Array<{
    timestamp: number;
    buyVolume: number;
    sellVolume: number;
    total: number;
  }>;
  quantityQ90: number;
  quantityQ995: number;
  volumeQ90: number;
  tradeP50: number;
  tradeP80: number;
  tradeP90: number;
  tradeP95: number;
  tradeP99: number;
}

// Reuse expensive historical calculations while the bucket array is unchanged.
// This is especially useful for price, zoom, pan and resize updates.
const derivedDataCache = new WeakMap<HeatmapBucket[], HeatmapDerivedData>();

function getDerivedData(buckets: HeatmapBucket[]): HeatmapDerivedData {
  const cached = derivedDataCache.get(buckets);
  if (cached) return cached;

  let bookMin = Infinity;
  let bookMax = -Infinity;

  for (const bucket of buckets) {
    for (const priceText of Object.keys(bucket.bids ?? {})) {
      const price = Number(priceText);
      if (!Number.isFinite(price)) continue;
      bookMin = Math.min(bookMin, price);
      bookMax = Math.max(bookMax, price);
    }
    for (const priceText of Object.keys(bucket.asks ?? {})) {
      const price = Number(priceText);
      if (!Number.isFinite(price)) continue;
      bookMin = Math.min(bookMin, price);
      bookMax = Math.max(bookMax, price);
    }
  }

  const { levels, sideLevels, quantityValues } = buildLevelStats(buckets);
  const executedVolume = buildExecutedVolumeStats(buckets);
  const trades = collectTrades(buckets);

  const quantityQ90 = quantile(quantityValues, 0.90);
  const quantityQ995 = quantile(quantityValues, 0.995);
  const volumeQ90 = quantile(executedVolume.quantities, 0.90);
  const tradeQuantities = trades.map((trade) => trade.quantity);
  const tradeP50 = Math.log1p(quantile(tradeQuantities, 0.50));
  const tradeP80 = Math.log1p(quantile(tradeQuantities, 0.80));
  const tradeP90 = Math.log1p(quantile(tradeQuantities, 0.90));
  const tradeP95 = Math.log1p(quantile(tradeQuantities, 0.95));
  const tradeP99 = Math.log1p(quantile(tradeQuantities, 0.99));

  const volumeByBucket = buckets.map((bucket) => {
    let buyVolume = 0;
    let sellVolume = 0;
    for (const trade of (bucket as HeatmapBucketWithTrades).trades ?? []) {
      if (!Number.isFinite(trade.quantity) || trade.quantity <= 0) continue;
      if (trade.side === 'buy') buyVolume += trade.quantity;
      else if (trade.side === 'sell') sellVolume += trade.quantity;
    }
    return {
      timestamp: bucket.timestamp,
      buyVolume,
      sellVolume,
      total: buyVolume + sellVolume,
    };
  });

  const result: HeatmapDerivedData = {
    bookMin,
    bookMax,
    levels,
    sideLevels,
    quantityValues,
    executedVolume,
    trades,
    volumeByBucket,
    quantityQ90,
    quantityQ995,
    volumeQ90,
    tradeP50,
    tradeP80,
    tradeP90,
    tradeP95,
    tradeP99,
  };

  derivedDataCache.set(buckets, result);
  return result;
}

function drawLegend(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number
): void {
  const entries = [
    { label: 'FRESH', color: PALETTE.fresh },
    { label: 'PERSISTENT', color: PALETTE.persistent },
    { label: 'HIGH VOLUME', color: PALETTE.highVolume },
  ];
  ctx.save();
  ctx.font = '600 8px Arial, sans-serif';
  ctx.textBaseline = 'middle';
  let cursor = x;
  for (const entry of entries) {
    ctx.fillStyle = entry.color;
    ctx.fillRect(cursor, y - 3, 7, 6);
    cursor += 11;
    ctx.fillStyle = 'rgba(205, 215, 229, 0.78)';
    ctx.fillText(entry.label, cursor, y);
    cursor += ctx.measureText(entry.label).width + 12;
  }
  ctx.restore();
}

function drawTag(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  color: string
): void {
  ctx.save();
  ctx.font = '700 11px Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(0,0,0,0.85)';
  ctx.shadowBlur = 5;
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
  ctx.restore();
}

export function HeatmapCanvas({
  buckets,
  currentMidPrice,
  liquidationZones = [],
  liquidationMarkers = [],
  showVolumeProfile = true,
  zoomLevel = 1,
  panOffsetRatio = 0,
  focusMode = 'SPOT',
  onWheelZoom,
}: HeatmapProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [resizeTick, setResizeTick] = useState(0);
  const [interaction, setInteraction] = useState({
    zoomX: 1,
    zoomY: 1,
    panX: 0,
    panY: 0,
  });
  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startPanX: number;
    startPanY: number;
  } | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setResizeTick((value) => value + 1));
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  // Mouse wheel zooms price; Shift + wheel zooms time. Drag pans the view.
  // Double-click resets both axes to the automatically centred full-data view.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      setInteraction((current) => event.shiftKey
        ? { ...current, zoomX: clamp(current.zoomX * factor, 0.35, 24) }
        : { ...current, zoomY: clamp(current.zoomY * factor, 0.35, 24) });
      onWheelZoom?.(event.deltaY);
    };

    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', handleWheel);
  }, [onWheelZoom]);

  const handlePointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startPanX: interaction.panX,
      startPanY: interaction.panY,
    };
    setIsDragging(true);
  };

  const handlePointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    setInteraction((current) => ({
      ...current,
      panX: drag.startPanX - ((event.clientX - drag.startX) / rect.width) / current.zoomX,
      panY: drag.startPanY + ((event.clientY - drag.startY) / rect.height) / current.zoomY,
    }));
  };

  const handlePointerUp = (event: PointerEvent<HTMLCanvasElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setIsDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleDoubleClick = () => {
    setInteraction({ zoomX: 1, zoomY: 1, panX: 0, panY: 0 });
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const rect = canvas.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = PALETTE.canvas;
    ctx.fillRect(0, 0, width, height);

    const volumeStripHeight = clamp(height * 0.075, 38, 58);
    const plotHeight = Math.max(40, height - volumeStripHeight);
    const profileWidth = showVolumeProfile
      ? clamp(width * 0.085, 76, 116)
      : 0;
    const axisWidth = 58;
    const plotWidth = Math.max(1, width - profileWidth - axisWidth);

    if (!buckets.length) {
      ctx.fillStyle = '#778195';
      ctx.font = '12px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Waiting for synchronized order-book data…', plotWidth / 2, plotHeight / 2);
      return;
    }

    const firstTimestamp = buckets[0].timestamp;
    const lastTimestamp = buckets[buckets.length - 1].timestamp;
    const baseTimeRange = Math.max(1000, lastTimestamp - firstTimestamp);
    const safeTimeZoom = clamp(interaction.zoomX, 0.35, 24);
    const visibleTimeRange = Math.max(1000, baseTimeRange / safeTimeZoom);
    const timeCenter = (firstTimestamp + lastTimestamp) / 2 + interaction.panX * baseTimeRange;
    const visibleStart = timeCenter - visibleTimeRange / 2;
    const timeToX = (timestamp: number) =>
      ((timestamp - visibleStart) / visibleTimeRange) * plotWidth;

    const derived = getDerivedData(buckets);
    let bookMin = derived.bookMin;
    let bookMax = derived.bookMax;

    if (!Number.isFinite(bookMin) || !Number.isFinite(bookMax)) {
      ctx.fillStyle = '#778195';
      ctx.font = '12px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('No valid price levels in the current book snapshots', plotWidth / 2, plotHeight / 2);
      return;
    }

    // Auto-fit the book, live spot and liquidation zones around the vertical
    // centre so the useful market content is not pinned to the bottom edge.
    if (currentMidPrice && Number.isFinite(currentMidPrice) && currentMidPrice > 0) {
      bookMin = Math.min(bookMin, currentMidPrice);
      bookMax = Math.max(bookMax, currentMidPrice);
    }
    for (const zone of liquidationZones) {
      if (Number.isFinite(zone.price) && zone.price > 0) {
        bookMin = Math.min(bookMin, zone.price);
        bookMax = Math.max(bookMax, zone.price);
      }
    }

    const baseRange = Math.max(
      bookMax - bookMin,
      currentMidPrice ? currentMidPrice * 0.0012 : 0.5,
      0.5
    );
    const safeZoom = clamp(zoomLevel * interaction.zoomY, 0.35, 24);
    const center = (bookMin + bookMax) / 2 + (panOffsetRatio + interaction.panY) * baseRange * 0.5;
    const visibleRange = Math.max(baseRange / safeZoom, 0.5);
    const padding = visibleRange * 0.055;
    const minPrice = center - visibleRange / 2 - padding;
    const maxPrice = center + visibleRange / 2 + padding;
    const priceRange = Math.max(0.000001, maxPrice - minPrice);
    const priceToY = (price: number) =>
      plotHeight - ((price - minPrice) / priceRange) * plotHeight;

    // Quiet grid: only enough structure to read price and time.
    ctx.strokeStyle = PALETTE.grid;
    ctx.lineWidth = 0.7;
    for (let i = 0; i <= 8; i += 1) {
      const y = (plotHeight / 8) * i;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotWidth + profileWidth, y);
      ctx.stroke();
    }
    for (let i = 0; i <= 10; i += 1) {
      const x = (plotWidth / 10) * i;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, plotHeight);
      ctx.stroke();
    }

    const { levels, sideLevels } = derived;
    const q90 = derived.quantityQ90;
    const q995 = derived.quantityQ995;
    const logScale = Math.log1p(Math.max(q995, 1));
    const rowHeight = clamp((plotHeight / Math.max(90, levels.size)) * 1.15, 1.5, 4.2);

    const lastObservedTimestamp = buckets[buckets.length - 1].timestamp;
    const freshWindowMs = 2 * 60 * 1000;
    const persistentMinimumMs = 5 * 60 * 1000;
    const persistentCoverageMinimum = 0.55;

    type DepthLevel = {
      price: number;
      strength: number;
      side: 'bid' | 'ask';
      firstIndex: number;
      lastIndex: number;
    };
    const persistentLevels: DepthLevel[] = [];
    const freshLevels: DepthLevel[] = [];

    // MBP persistence: a price level must survive for five minutes and appear
    // in at least 55% of the snapshots in its observed span. This does not claim
    // that one individual order stayed at the price; MBO data would be needed for that.
    for (const level of sideLevels) {
      const firstBucket = buckets[level.firstIndex];
      const lastBucket = buckets[level.lastIndex];
      if (!firstBucket || !lastBucket) continue;

      const elapsedMs = Math.max(0, lastBucket.timestamp - firstBucket.timestamp);
      const spanBuckets = Math.max(1, level.lastIndex - level.firstIndex + 1);
      const coverage = level.observations / spanBuckets;
      const strength = level.averageQty;

      if (
        elapsedMs >= persistentMinimumMs &&
        coverage >= persistentCoverageMinimum &&
        level.observations >= 30
      ) {
        persistentLevels.push({
          price: level.price, strength, side: level.side,
          firstIndex: level.firstIndex, lastIndex: level.lastIndex,
        });
      } else if (
        buckets[level.streakStartIndex]?.timestamp >= lastObservedTimestamp - freshWindowMs &&
        level.streakObservations >= 2
      ) {
        freshLevels.push({
          price: level.price, strength, side: level.side,
          firstIndex: level.streakStartIndex, lastIndex: level.lastIndex,
        });
      }
    }

    // High volume is calculated exclusively from executed trade prints (volume-at-price),
    // never from resting bid/ask quantity.
    const executedVolume = derived.executedVolume;
    const volumeQ90 = derived.volumeQ90;
    const highVolumeLevels = executedVolume.levels
      .filter((level) => level.totalQty >= volumeQ90)
      .sort((a, b) => b.totalQty - a.totalQty);

    // The dense resting-depth raster background is intentionally disabled.
    // Resting liquidity remains represented by the persistent/fresh overlays
    // and the right-side depth profile; executed trades remain separate bubbles.

    // Strong, persistent shelves are outlined in yellow; newly formed shelves in orange.
    const drawLiquidityOutlines = (
      items: Array<{ price: number; strength: number; side: 'bid' | 'ask'; firstIndex: number; lastIndex: number }>,
      color: string,
      fillColor: string,
      minimumStrength: number,
      limit: number
    ) => {
      const selected = items
        .filter((item) => item.strength >= minimumStrength)
        .sort((a, b) => b.strength - a.strength)
        .slice(0, limit);

      for (const item of selected) {
        const y = priceToY(item.price);
        if (y < 2 || y > plotHeight - 2) continue;
        const firstBucket = buckets[item.firstIndex];
        const lastBucket = buckets[item.lastIndex];
        const xStart = firstBucket ? timeToX(firstBucket.timestamp) : 0;
        const xEnd = lastBucket ? timeToX(lastBucket.timestamp) : plotWidth;
        const bandWidth = Math.max(5, xEnd - xStart);
        const thickness = clamp(rowHeight * 2.3, 4, 8);

        ctx.save();
        ctx.shadowColor = color;
        ctx.shadowBlur = 5;
        ctx.fillStyle = fillColor;
        ctx.fillRect(xStart, y - thickness / 2, bandWidth, thickness);
        ctx.shadowBlur = 0;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.25;
        ctx.strokeRect(xStart, y - thickness / 2, bandWidth, thickness);
        ctx.restore();
      }
    };

    drawLiquidityOutlines(
      persistentLevels, PALETTE.persistent, 'rgba(255, 212, 0, 0.12)', q90, 4
    );
    drawLiquidityOutlines(
      freshLevels, PALETTE.fresh, 'rgba(255, 138, 0, 0.13)', q90, 4
    );

    // High-volume bands are based on actual executed volume at price.
    const strongestHighVolume = highVolumeLevels.slice(0, 6);
    for (const item of strongestHighVolume) {
      const y = priceToY(item.price);
      if (y < 2 || y > plotHeight - 2) continue;
      const start = buckets[item.firstIndex];
      const end = buckets[item.lastIndex];
      const xStart = start ? timeToX(start.timestamp) : 0;
      const xEnd = end ? timeToX(end.timestamp) : plotWidth;
      const bandWidth = Math.max(4, xEnd - xStart);
      const thickness = clamp(rowHeight * 2.2, 4, 7);
      ctx.save();
      ctx.shadowColor = PALETTE.highVolume;
      ctx.shadowBlur = 5;
      ctx.fillStyle = 'rgba(0, 217, 255, 0.13)';
      ctx.fillRect(xStart, y - thickness / 2, bandWidth, thickness);
      ctx.shadowBlur = 0;
      ctx.strokeStyle = 'rgba(0, 217, 255, 0.88)';
      ctx.lineWidth = 1.15;
      ctx.strokeRect(xStart, y - thickness / 2, bandWidth, thickness);
      ctx.restore();
    }

    drawLegend(ctx, 12, 15);
    if (strongestHighVolume.length) {
      drawTag(ctx, 'HIGH VOLUME', plotWidth * 0.30, clamp(priceToY(strongestHighVolume[0].price) - 13, 12, plotHeight - 12), PALETTE.highVolume);
    }
    if (freshLevels.length) {
      const strongest = [...freshLevels].filter((item) => item.strength >= q90).sort((a, b) => b.strength - a.strength)[0];
      if (strongest) drawTag(ctx, 'FRESH LIQUIDITY', plotWidth * 0.57, clamp(priceToY(strongest.price) + 22, 12, plotHeight - 12), PALETTE.fresh);
    }
    if (persistentLevels.length) {
      const strongest = [...persistentLevels].filter((item) => item.strength >= q90).sort((a, b) => b.strength - a.strength)[0];
      if (strongest) drawTag(ctx, 'PERSISTENT LIQUIDITY', plotWidth * 0.49, clamp(priceToY(strongest.price) - 20, 12, plotHeight - 12), PALETTE.persistent);
    }

    // Liquidation levels remain contextual overlays, not substitutes for order-book liquidity.
    for (const zone of liquidationZones) {
      if (!Number.isFinite(zone.price)) continue;
      const y = priceToY(zone.price);
      if (y < 0 || y > plotHeight) continue;
      ctx.save();
      ctx.strokeStyle = zone.side === 'LONG'
        ? 'rgba(255, 74, 91, 0.43)'
        : 'rgba(0, 214, 151, 0.43)';
      ctx.lineWidth = 0.8;
      ctx.setLineDash([3, 5]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotWidth, y);
      ctx.stroke();
      ctx.restore();
    }

    // Keep only meaningful executed-trade bubbles. Tiny prints are omitted to
    // reduce visual clutter and canvas work; larger prints remain visible.
    const visibleTrades = derived.trades.filter((trade) =>
      trade.timestamp >= firstTimestamp && trade.timestamp <= lastTimestamp
    );

    // Show only the top 10% of executed prints by quantity in the visible history.
    const highVolumeThreshold = Math.expm1(derived.tradeP90);
    const highVolumeTrades = visibleTrades.filter(
      (trade) => trade.quantity >= highVolumeThreshold,
    );

    const sizeFloorLog = derived.tradeP90;
    const sizeCeilingLog = Math.max(derived.tradeP99, sizeFloorLog + 0.0001);
    const sizeLogRange = sizeCeilingLog - sizeFloorLog;

    // Bubble diameter scales from 7px to 18px (about 1:2.6).
    // Log-volume mapping keeps relative trade size visible without hiding price.
    const MIN_TRADE_BUBBLE_RADIUS = 3.5;
    const MAX_TRADE_BUBBLE_RADIUS = 9;

    const candidates: ScreenBubble[] = highVolumeTrades
      .map((trade) => {
        const logQuantity = Math.log1p(trade.quantity);
        const normalized = clamp(
          (logQuantity - sizeFloorLog) / sizeLogRange,
          0,
          1,
        );
        return {
          ...trade,
          x: timeToX(trade.timestamp),
          y: priceToY(trade.price),
          radius:
            MIN_TRADE_BUBBLE_RADIUS +
            normalized * (MAX_TRADE_BUBBLE_RADIUS - MIN_TRADE_BUBBLE_RADIUS),
        };
      })
      .filter((bubble) =>
        bubble.x >= -18 && bubble.x <= plotWidth + 18 &&
        bubble.y >= -18 && bubble.y <= plotHeight + 18
      )
      .sort((a, b) => b.quantity - a.quantity);

    // Large prints retain priority; suppress only overlapping large bubbles.
    const accepted: ScreenBubble[] = [];
    const maxBubbles = 24;
    const collisionGrid = new Map<string, ScreenBubble[]>();
    const cellSize = 34;

    for (const bubble of candidates) {
      if (accepted.length >= maxBubbles) break;

      const cellX = Math.floor(bubble.x / cellSize);
      const cellY = Math.floor(bubble.y / cellSize);
      let collides = false;

      // A bubble can overlap only its own cell or one of the eight neighbours.
      for (let gx = cellX - 1; gx <= cellX + 1 && !collides; gx += 1) {
        for (let gy = cellY - 1; gy <= cellY + 1 && !collides; gy += 1) {
          const nearby = collisionGrid.get(`${gx}:${gy}`);
          if (!nearby) continue;

          for (const other of nearby) {
            const dx = bubble.x - other.x;
            const dy = bubble.y - other.y;
            const minDistance = (bubble.radius + other.radius) * 1.08;
            if (dx * dx + dy * dy < minDistance * minDistance) {
              collides = true;
              break;
            }
          }
        }
      }

      if (!collides) {
        accepted.push(bubble);
        const key = `${cellX}:${cellY}`;
        const cell = collisionGrid.get(key);
        if (cell) cell.push(bubble);
        else collisionGrid.set(key, [bubble]);
      }
    }

    accepted.sort((a, b) => a.timestamp - b.timestamp);
    for (const bubble of accepted) {
      drawSphere(
        ctx,
        bubble.x,
        bubble.y,
        bubble.radius,
        bubble.side,
        bubble.source === 'exchange_confirmed'
      );
    }

    // Draw the mid-price path AFTER the bubbles so the price movement remains
    // visible. Each segment is direction-coloured: green for rising, red for
    // falling, and neutral grey for unchanged prices.
    const pricePoints: Array<{ x: number; y: number; price: number }> = [];
    for (const bucket of buckets) {
      const mid = Number(bucket.mid_price);
      if (!Number.isFinite(mid) || mid <= 0) continue;
      pricePoints.push({
        x: timeToX(bucket.timestamp),
        y: priceToY(mid),
        price: mid,
      });
    }

    if (pricePoints.length > 1) {
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      // Soft dark underlay keeps the path distinct over liquidity overlays.
      ctx.beginPath();
      pricePoints.forEach((point, index) => {
        if (index === 0) ctx.moveTo(point.x, point.y);
        else ctx.lineTo(point.x, point.y);
      });
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.92)';
      ctx.lineWidth = 4.2;
      ctx.stroke();

      for (let i = 1; i < pricePoints.length; i += 1) {
        const previous = pricePoints[i - 1];
        const current = pricePoints[i];
        const color = current.price > previous.price
          ? '#25e6a1'
          : current.price < previous.price
            ? '#ff5368'
            : '#e8edf5';

        ctx.beginPath();
        ctx.moveTo(previous.x, previous.y);
        ctx.lineTo(current.x, current.y);
        ctx.strokeStyle = color;
        ctx.lineWidth = 2.1;
        ctx.stroke();
      }

      const latest = pricePoints[pricePoints.length - 1];
      ctx.beginPath();
      ctx.arc(latest.x, latest.y, 3.2, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.strokeStyle = '#25e6a1';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.restore();
    }

    // Liquidation prints are shown separately as small outlined markers.
    for (const marker of liquidationMarkers) {
      if (!Number.isFinite(marker.price) || !Number.isFinite(marker.timestamp)) continue;
      const x = timeToX(marker.timestamp);
      const y = priceToY(marker.price);
      if (x < -12 || x > plotWidth + 12 || y < -12 || y > plotHeight + 12) continue;
      const radius = typeof marker.sizeUsd === 'number' && marker.sizeUsd > 0
        ? clamp(2.5 + Math.log10(marker.sizeUsd + 1) * 1.25, 3, 8)
        : 4;
      ctx.save();
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.strokeStyle = marker.side === 'LONG' ? 'rgba(255, 92, 104, 0.9)' : 'rgba(0, 221, 166, 0.9)';
      ctx.lineWidth = 1.15;
      ctx.stroke();
      ctx.restore();
    }

    // Right-side resting-liquidity profile: averaged book depth by price and side.
    if (showVolumeProfile && profileWidth > 0) {
      const profileX = plotWidth;
      ctx.fillStyle = 'rgba(3, 5, 9, 0.96)';
      ctx.fillRect(profileX, 0, profileWidth, plotHeight);

      const profileValues = Array.from(levels.entries())
        .filter(([price]) => price >= minPrice && price <= maxPrice)
        .map(([price, stats]) => ({
          price,
          bid: stats.bidQty / Math.max(1, stats.observations),
          ask: stats.askQty / Math.max(1, stats.observations),
        }));
      const profileMax = profileValues.reduce((maximum, item) => Math.max(maximum, item.bid + item.ask), 1);
      const barMaxWidth = profileWidth - 22;

      for (const item of profileValues) {
        const y = priceToY(item.price);
        if (y < 0 || y > plotHeight) continue;
        const bidWidth = (item.bid / profileMax) * barMaxWidth;
        const askWidth = (item.ask / profileMax) * barMaxWidth;
        if (bidWidth > 0.5) {
          ctx.fillStyle = 'rgba(0, 222, 65, 0.64)';
          ctx.fillRect(profileX + 2, y - 1.5, bidWidth, 3);
        }
        if (askWidth > 0.5) {
          ctx.fillStyle = 'rgba(161, 65, 232, 0.67)';
          ctx.fillRect(profileX + 2, y + 0.3, askWidth, 1.8);
        }
      }
    }

    // Current price and right-side scale.
    ctx.save();
    ctx.fillStyle = PALETTE.canvas;
    ctx.fillRect(plotWidth + profileWidth, 0, axisWidth, plotHeight);
    ctx.font = '9px monospace';
    ctx.fillStyle = PALETTE.axis;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    for (let i = 0; i <= 8; i += 1) {
      const y = (plotHeight / 8) * i;
      const price = maxPrice - (priceRange / 8) * i;
      ctx.fillText(price.toFixed(1), plotWidth + profileWidth + 4, y);
    }

    if (currentMidPrice && Number.isFinite(currentMidPrice)) {
      const liveY = priceToY(currentMidPrice);
      if (liveY >= 0 && liveY <= plotHeight) {
        ctx.strokeStyle = 'rgba(230, 239, 244, 0.56)';
        ctx.lineWidth = 0.8;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(0, liveY);
        ctx.lineTo(plotWidth + profileWidth, liveY);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#16a66a';
        ctx.fillRect(plotWidth + profileWidth + 1, liveY - 8, axisWidth - 2, 16);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 9px monospace';
        ctx.fillText(currentMidPrice.toFixed(1), plotWidth + profileWidth + 4, liveY);
      }
    }
    ctx.restore();

    // Bottom executed-volume histogram, split by aggressor side.
    const volumeTop = plotHeight;
    ctx.fillStyle = '#030408';
    ctx.fillRect(0, volumeTop, width, volumeStripHeight);
    ctx.strokeStyle = 'rgba(160, 175, 195, 0.14)';
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.moveTo(0, volumeTop);
    ctx.lineTo(width, volumeTop);
    ctx.stroke();

    const volumeByBucket = derived.volumeByBucket;
    const maxTradeVolume = volumeByBucket.reduce(
      (maximum, item) => Math.max(maximum, item.total),
      1
    );
    const histogramHeight = volumeStripHeight - 8;

    volumeByBucket.forEach((item, index) => {
      const x = timeToX(item.timestamp);
      const nextTimestamp = volumeByBucket[index + 1]?.timestamp ?? item.timestamp + 1000;
      const barWidth = Math.max(1, timeToX(nextTimestamp) - x + 0.2);
      const buyHeight = (item.buyVolume / maxTradeVolume) * histogramHeight;
      const sellHeight = (item.sellVolume / maxTradeVolume) * histogramHeight;
      if (buyHeight > 0.5) {
        ctx.fillStyle = 'rgba(0, 217, 255, 0.76)';
        ctx.fillRect(x, volumeTop + histogramHeight - buyHeight, barWidth, buyHeight);
      }
      if (sellHeight > 0.5) {
        ctx.fillStyle = 'rgba(220, 32, 208, 0.76)';
        ctx.fillRect(x, volumeTop + histogramHeight - sellHeight, barWidth, sellHeight);
      }
    });

    ctx.fillStyle = '#d6dce5';
    ctx.font = '600 9px Arial, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('VOLUME', 7, volumeTop + 4);

  }, [
    buckets,
    currentMidPrice,
    liquidationZones,
    liquidationMarkers,
    showVolumeProfile,
    zoomLevel,
    panOffsetRatio,
    focusMode,
    interaction,
    resizeTick,
  ]);

  return (
    <canvas
      ref={canvasRef}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onDoubleClick={handleDoubleClick}
      aria-label="Interactive liquidation heatmap. Drag to pan, mouse wheel to zoom price, Shift plus mouse wheel to zoom time, double-click to reset."
      title="Drag to pan • Mouse wheel to zoom price • Shift + wheel to zoom time • Double-click to reset"
      style={{
        width: '100%',
        height: '100%',
        minHeight: '240px',
        display: 'block',
        background: PALETTE.canvas,
        cursor: isDragging ? 'grabbing' : 'grab',
        touchAction: 'none',
        userSelect: 'none',
      }}
    />
  );
}
