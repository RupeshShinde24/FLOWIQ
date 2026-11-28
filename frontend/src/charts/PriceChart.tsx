
import { useEffect, useMemo, useRef } from 'react';
import {
  CandlestickSeries,
  ColorType,
  LineStyle,
  createSeriesMarkers,
  type CandlestickData,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
} from 'lightweight-charts';
import { createChart } from 'lightweight-charts';
import type { CandlePayload, ChartTimeframe } from '../types/terminal';

export interface LiquidationZoneLevel {
  price: number;
  side: 'LONG' | 'SHORT';
  label?: string;
}

export interface LiquidationMarkerPoint {
  timestamp: number;
  side: 'LONG' | 'SHORT';
  price: number;
  sizeUsd?: number;
}

interface PriceChartProps {
  candles: CandlePayload[];
  timeframe?: ChartTimeframe;
  showMarketStructure?: boolean;
  liquidationZones?: LiquidationZoneLevel[];
  liquidationMarkers?: LiquidationMarkerPoint[];
}

const TIMEFRAME_SECONDS: Record<ChartTimeframe, number> = {
  '15s': 15,
  '1m': 60,
  '5m': 300,
  '15m': 900,
};

interface AggregationResult {
  candles: CandlestickData<Time>[];
  sourceIntervalSeconds: number | null;
  effectiveIntervalSeconds: number;
}

function sameCandle(a: CandlestickData<Time>, b: CandlestickData<Time>): boolean {
  return (
    a.time === b.time &&
    a.open === b.open &&
    a.high === b.high &&
    a.low === b.low &&
    a.close === b.close
  );
}

function toEpochSeconds(timestamp: number): number | null {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;

  // Backend timestamps are milliseconds; also tolerate Unix seconds.
  const seconds = timestamp > 100_000_000_000
    ? Math.floor(timestamp / 1000)
    : Math.floor(timestamp);

  return seconds > 0 ? seconds : null;
}

function detectSourceInterval(timestamps: number[]): number | null {
  const unique = Array.from(new Set(timestamps)).sort((a, b) => a - b);

  if (unique.length < 2) return null;

  const differences: number[] = [];

  for (let i = 1; i < unique.length; i += 1) {
    const difference = unique[i] - unique[i - 1];

    // Ignore large gaps caused by missing or unrecorded candles.
    if (difference > 0 && difference <= 3600) {
      differences.push(difference);
    }
  }

  if (differences.length === 0) return null;

  differences.sort((a, b) => a - b);
  const middle = Math.floor(differences.length / 2);

  return differences.length % 2 === 0
    ? Math.round((differences[middle - 1] + differences[middle]) / 2)
    : differences[middle];
}

function aggregateCandles(
  raw: CandlePayload[],
  timeframe: ChartTimeframe
): AggregationResult {
  const requestedInterval = TIMEFRAME_SECONDS[timeframe];

  const valid = raw.flatMap((candle) => {
    const timestamp = toEpochSeconds(candle.timestamp);

    if (
      timestamp === null ||
      typeof candle.open !== 'number' ||
      typeof candle.high !== 'number' ||
      typeof candle.low !== 'number' ||
      typeof candle.close !== 'number' ||
      !Number.isFinite(candle.open) ||
      !Number.isFinite(candle.high) ||
      !Number.isFinite(candle.low) ||
      !Number.isFinite(candle.close) ||
      candle.open <= 0 ||
      candle.high <= 0 ||
      candle.low <= 0 ||
      candle.close <= 0
    ) {
      return [];
    }

    // Reject internally inconsistent OHLC records rather than
    // silently drawing misleading candles.
    if (
      candle.high < Math.max(candle.open, candle.close) ||
      candle.low > Math.min(candle.open, candle.close) ||
      candle.high < candle.low
    ) {
      return [];
    }

    return [{
      timestamp,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
    }];
  });

  if (valid.length === 0) {
    return {
      candles: [],
      sourceIntervalSeconds: null,
      effectiveIntervalSeconds: requestedInterval,
    };
  }

  const sorted = [...valid].sort((a, b) => a.timestamp - b.timestamp);
  const sourceIntervalSeconds = detectSourceInterval(
    sorted.map((item) => item.timestamp)
  );

  // Never manufacture finer candles from coarser source data.
  const effectiveIntervalSeconds = sourceIntervalSeconds
    ? Math.max(requestedInterval, sourceIntervalSeconds)
    : requestedInterval;

  const buckets = new Map<number, CandlestickData<Time>>();

  for (const item of sorted) {
    const bucketTime = Math.floor(
      item.timestamp / effectiveIntervalSeconds
    ) * effectiveIntervalSeconds;

    const existing = buckets.get(bucketTime);

    if (!existing) {
      buckets.set(bucketTime, {
        time: bucketTime as Time,
        open: item.open,
        high: item.high,
        low: item.low,
        close: item.close,
      });
      continue;
    }

    buckets.set(bucketTime, {
      time: bucketTime as Time,
      open: existing.open,
      high: Math.max(existing.high, item.high),
      low: Math.min(existing.low, item.low),
      close: item.close,
    });
  }

  return {
    candles: Array.from(buckets.values()).sort(
      (a, b) => Number(a.time) - Number(b.time)
    ),
    sourceIntervalSeconds,
    effectiveIntervalSeconds,
  };
}

function formatUsd(value?: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return '';
  }

  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}K`;

  return `$${value.toFixed(0)}`;
}

function buildLiquidationMarkers(
  events: LiquidationMarkerPoint[]
): SeriesMarker<Time>[] {
  const validEvents = events.flatMap((event) => {
    const timestamp = toEpochSeconds(event.timestamp);

    if (
      timestamp === null ||
      typeof event.price !== 'number' ||
      !Number.isFinite(event.price) ||
      event.price <= 0 ||
      (event.side !== 'LONG' && event.side !== 'SHORT')
    ) {
      return [];
    }

    return [{
      timestamp,
      side: event.side,
      price: event.price,
      sizeUsd: event.sizeUsd,
    }];
  });

  // Combine same-second events of the same side to keep markers readable.
  const grouped = new Map<string, {
    timestamp: number;
    side: 'LONG' | 'SHORT';
    count: number;
    totalUsd: number;
    hasSize: boolean;
  }>();

  for (const event of validEvents) {
    const key = `${event.timestamp}:${event.side}`;
    const existing = grouped.get(key);

    if (existing) {
      existing.count += 1;

      if (
        typeof event.sizeUsd === 'number' &&
        Number.isFinite(event.sizeUsd) &&
        event.sizeUsd > 0
      ) {
        existing.totalUsd += event.sizeUsd;
        existing.hasSize = true;
      }
    } else {
      const hasSize =
        typeof event.sizeUsd === 'number' &&
        Number.isFinite(event.sizeUsd) &&
        event.sizeUsd > 0;

      grouped.set(key, {
        timestamp: event.timestamp,
        side: event.side,
        count: 1,
        totalUsd: hasSize ? event.sizeUsd! : 0,
        hasSize,
      });
    }
  }

  return Array.from(grouped.values())
    .sort((a, b) => a.timestamp - b.timestamp)
    .map((event) => {
      const isLong = event.side === 'LONG';
      const amount = event.hasSize ? formatUsd(event.totalUsd) : '';
      const countLabel = event.count > 1 ? ` ×${event.count}` : '';

      return {
        time: event.timestamp as Time,
        position: isLong ? 'aboveBar' : 'belowBar',
        color: isLong ? '#f23645' : '#089981',
        shape: isLong ? 'arrowDown' : 'arrowUp',
        text: `${isLong ? 'LONG' : 'SHORT'} LIQ${countLabel}${amount ? ` ${amount}` : ''}`,
        size: event.count > 3 ? 3 : event.count,
      };
    });
}


function formatChartTime(time: Time): string {
  let timestampSeconds: number;

  if (typeof time === 'number') {
    // Lightweight Charts numeric time is Unix seconds.
    timestampSeconds = time;
  } else if (typeof time === 'string') {
    // Calendar date: YYYY-MM-DD
    timestampSeconds = Date.parse(`${time}T00:00:00Z`) / 1000;
  } else {
    // BusinessDay
    timestampSeconds =
      Date.UTC(time.year, time.month - 1, time.day) / 1000;
  }

  if (!Number.isFinite(timestampSeconds)) return '';

  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(timestampSeconds * 1000));
}


export function PriceChart({
  candles,
  timeframe = '15s',
  showMarketStructure = true,
  liquidationZones = [],
  liquidationMarkers = [],
}: PriceChartProps) {
  const chartContainerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const markerPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);

  const zoneLinesRef = useRef<IPriceLine[]>([]);
  const structureLinesRef = useRef<IPriceLine[]>([]);
  const appliedCandlesRef = useRef<CandlestickData<Time>[]>([]);
  const markerSignatureRef = useRef<string>('');
  const zoneSignatureRef = useRef<string>('');
  const structureSignatureRef = useRef<string>('');

  const aggregation = useMemo(
    () => aggregateCandles(candles, timeframe),
    [candles, timeframe]
  );

  const formattedCandles = aggregation.candles;

  const formattedMarkers = useMemo(
    () => buildLiquidationMarkers(liquidationMarkers),
    [liquidationMarkers]
  );

  useEffect(() => {
    const container = chartContainerRef.current;
    if (!container) return;

  const chart = createChart(container, {
    
    localization: {
      timeFormatter: formatChartTime,
    },

      layout: {
        background: {
          type: ColorType.Solid,
          color: '#131722',
        },
        textColor: '#d1d9e6',
        fontFamily: "'Inter', 'Segoe UI Variable', 'Aptos', system-ui, sans-serif",
        fontSize: 12,
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: '#22283a' },
        horzLines: { color: '#22283a' },
      },
      width: Math.max(container.clientWidth, 100),
      height: Math.max(container.clientHeight, 100),
      
      timeScale: {
        timeVisible: true,
        secondsVisible: true,
        borderColor: '#262c3a',
        rightOffset: 8,
        barSpacing: 8,
        minBarSpacing: 3,

        tickMarkFormatter: (time: Time) => {
          let timestamp: number;

          if (typeof time === 'number') {
            timestamp = time;
          } else if (typeof time === 'string') {
            timestamp = Date.parse(`${time}T00:00:00Z`) / 1000;
          } else {
            timestamp =
              Date.UTC(time.year, time.month - 1, time.day) / 1000;
          }

          return new Intl.DateTimeFormat('en-IN', {
            timeZone: 'Asia/Kolkata',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23',
          }).format(new Date(timestamp * 1000));
        },
      },

      rightPriceScale: {
        borderColor: '#262c3a',
        scaleMargins: {
          top: 0.12,
          bottom: 0.12,
        },
      },
      crosshair: {
        vertLine: {
          color: 'rgba(148, 163, 184, 0.45)',
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: '#334155',
        },
        horzLine: {
          color: 'rgba(148, 163, 184, 0.45)',
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: '#334155',
        },
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: true,
      },
      handleScale: {
        mouseWheel: true,
        pinch: true,
        axisPressedMouseMove: true,
      },
    });

    chartRef.current = chart;

    const series = chart.addSeries(CandlestickSeries, {
      upColor: '#089981',
      downColor: '#f23645',
      borderVisible: false,
      wickUpColor: '#089981',
      wickDownColor: '#f23645',
      priceLineVisible: true,
      lastValueVisible: true,
    });

    seriesRef.current = series;

    const syncSize = () => {
      const currentContainer = chartContainerRef.current;
      const currentChart = chartRef.current;

      if (!currentContainer || !currentChart) return;

      currentChart.applyOptions({
        width: Math.max(currentContainer.clientWidth, 100),
        height: Math.max(currentContainer.clientHeight, 100),
      });
    };

    const resizeObserver = new ResizeObserver(syncSize);
    resizeObserver.observe(container);
    window.addEventListener('resize', syncSize);

    return () => {
      resizeObserver.disconnect();
      window.removeEventListener('resize', syncSize);

      markerPluginRef.current?.detach();
      markerPluginRef.current = null;

      zoneLinesRef.current = [];
      structureLinesRef.current = [];
      appliedCandlesRef.current = [];
      markerSignatureRef.current = '';
      zoneSignatureRef.current = '';
      structureSignatureRef.current = '';

      chart.remove();

      chartRef.current = null;
      seriesRef.current = null;
    };
  }, []);

  // Apply full history only when needed. For ordinary live updates, update
  // the latest candle and append any new candles incrementally.
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;

    const previous = appliedCandlesRef.current;
    const next = formattedCandles;

    const unchanged =
      previous.length === next.length &&
      previous.every((candle, index) => sameCandle(candle, next[index]));

    if (unchanged) return;

    let usedIncrementalUpdate = false;
    const appendCount = next.length - previous.length;
    const commonPrefixLength = Math.min(previous.length, next.length);
    const prefixBeforeLatestMatches = Array.from(
      { length: Math.max(0, commonPrefixLength - 1) },
      (_, index) => index,
    ).every((index) => sameCandle(previous[index], next[index]));

    // Lightweight Charts update() accepts only the latest bar or a newer bar.
    // Use it when the prior history is unchanged and only the tail advanced.
    if (
      previous.length > 0 &&
      next.length > 0 &&
      appendCount >= 0 &&
      appendCount <= 20 &&
      prefixBeforeLatestMatches
    ) {
      try {
        for (let index = previous.length - 1; index < next.length; index += 1) {
          series.update(next[index]);
        }
        usedIncrementalUpdate = true;
      } catch {
        // Fall back to a complete replacement if the chart rejects an update.
        usedIncrementalUpdate = false;
      }
    }

    if (!usedIncrementalUpdate) {
      series.setData(next);
    }

    appliedCandlesRef.current = next;

    if (next.length > 0) {
      // Fit only when the chart first receives data; preserve the user's zoom.
      const chart = chartRef.current;
      if (chart && !chart.timeScale().getVisibleLogicalRange()) {
        chart.timeScale().fitContent();
      }
    }
  }, [formattedCandles]);

  // Actual liquidation events are plotted as time-based markers.
  // Estimated exposure zones remain separate price lines below.
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;

    const signature = JSON.stringify(formattedMarkers);
    if (signature === markerSignatureRef.current && markerPluginRef.current) {
      return;
    }

    if (!markerPluginRef.current) {
      markerPluginRef.current = createSeriesMarkers(series, formattedMarkers);
    } else {
      markerPluginRef.current.setMarkers(formattedMarkers);
    }

    markerSignatureRef.current = signature;
  }, [formattedMarkers]);

  // Estimated liquidation exposure zones.
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;

    const validZones = liquidationZones.filter((zone) =>
      Number.isFinite(zone.price) &&
      zone.price > 0 &&
      (zone.side === 'LONG' || zone.side === 'SHORT')
    );
    const signature = JSON.stringify(validZones);
    if (signature === zoneSignatureRef.current) return;

    for (const line of zoneLinesRef.current) {
      series.removePriceLine(line);
    }

    zoneLinesRef.current = [];

    for (const zone of validZones) {
      const isLong = zone.side === 'LONG';

      const line = series.createPriceLine({
        price: zone.price,
        color: isLong
          ? 'rgba(242, 54, 69, 0.75)'
          : 'rgba(56, 189, 248, 0.75)',
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: zone.label ?? (
          isLong ? 'Est. Long Liq Exposure' : 'Est. Short Liq Exposure'
        ),
      });

      zoneLinesRef.current.push(line);
    }

    zoneSignatureRef.current = signature;
  }, [liquidationZones]);

  // Recent range boundaries. These are range extremes, not confirmed
  // swing pivots or exchange-provided support/resistance levels.
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;

    const recent = formattedCandles.slice(-20);
    const swingHigh = recent.length
      ? Math.max(...recent.map((bar) => bar.high))
      : null;
    const swingLow = recent.length
      ? Math.min(...recent.map((bar) => bar.low))
      : null;
    const signature = JSON.stringify({
      enabled: showMarketStructure,
      swingHigh,
      swingLow,
    });

    if (signature === structureSignatureRef.current) return;

    for (const line of structureLinesRef.current) {
      series.removePriceLine(line);
    }
    structureLinesRef.current = [];
    structureSignatureRef.current = signature;

    if (!showMarketStructure || recent.length === 0) return;

    if (swingHigh !== null && Number.isFinite(swingHigh)) {
      structureLinesRef.current.push(
        series.createPriceLine({
          price: swingHigh,
          color: 'rgba(245, 158, 11, 0.75)',
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: '20-Bar Range High',
        })
      );
    }

    if (swingLow !== null && Number.isFinite(swingLow)) {
      structureLinesRef.current.push(
        series.createPriceLine({
          price: swingLow,
          color: 'rgba(8, 153, 129, 0.75)',
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: '20-Bar Range Low',
        })
      );
    }
  }, [formattedCandles, showMarketStructure]);

  const finerTimeframeUnavailable =
    aggregation.sourceIntervalSeconds !== null &&
    aggregation.effectiveIntervalSeconds > TIMEFRAME_SECONDS[timeframe];

  return (
    <div
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        minHeight: '0',
        backgroundColor: '#131722',
      }}
    >
      <div
        ref={chartContainerRef}
        style={{
          width: '100%',
          height: '100%',
          minHeight: '0',
        }}
      />

      {finerTimeframeUnavailable && (
        <div
          style={{
            position: 'absolute',
            top: '8px',
            right: '10px',
            pointerEvents: 'none',
            fontSize: '0.65rem',
            fontFamily: 'var(--font-mono)',
            color: '#fbbf24',
            backgroundColor: 'rgba(11, 14, 20, 0.82)',
            padding: '4px 7px',
            borderRadius: '4px',
            border: '1px solid rgba(245, 158, 11, 0.35)',
          }}
        >
          Source candles are coarser than {timeframe}
        </div>
      )}

      {liquidationMarkers.length > 0 && (
        <div
          style={{
            position: 'absolute',
            top: '8px',
            left: '10px',
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            pointerEvents: 'none',
            fontSize: '0.7rem',
            fontFamily: 'var(--font-mono)',
            backgroundColor: 'rgba(11, 14, 20, 0.82)',
            padding: '4px 7px',
            borderRadius: '4px',
            border: '1px solid var(--border-color)',
          }}
        >
          <span style={{ color: 'var(--text-muted)' }}>
            Liquidation Events:
          </span>
          <span
            style={{
              color: 'var(--color-highlight)',
              fontWeight: 700,
            }}
          >
            {liquidationMarkers.length}
          </span>
        </div>
      )}

      {formattedCandles.length === 0 && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'none',
            color: '#94a3b8',
            fontSize: '0.8rem',
            fontFamily: 'var(--font-mono)',
          }}
        >
          Waiting for valid candle data…
        </div>
      )}
    </div>
  );
}
