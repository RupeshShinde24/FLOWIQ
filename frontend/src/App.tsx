import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import './App.css';
import { PriceChart, type LiquidationMarkerPoint, type LiquidationZoneLevel } from './charts/PriceChart';
import { HeatmapCanvas } from './heatmap/HeatmapCanvas';
import { FootprintTable } from './footprint/FootprintTable';
import { VolumeProfile } from './volume_profile/VolumeProfile';
import { SignalPanel } from './candidates/SignalPanel';
import { TradeTape } from './components/TradeTape';
import { ErrorBoundary } from './components/ErrorBoundary';
import { useWebSocket } from './hooks/useWebSocket';
import { useAlerts } from './hooks/useAlerts';
import type {
  AlertEventItem,
  ChartTimeframe,
  DerivativesMetrics,
  NavItem,
  NavSectionId,
  SqueezeStatusSummary,
} from './types/terminal';

const DEFAULT_INSTRUMENT = 'BTCUSD';

const SUPPORTED_INSTRUMENTS = [
  { symbol: 'BTCUSD', name: 'Bitcoin' },
  { symbol: 'ETHUSD', name: 'Ethereum' },
  { symbol: 'SOLUSD', name: 'Solana' },
] as const;
const ALERT_COOLDOWN_MS = 15_000;
const MAX_PERSISTENT_ALERTS = 60;
const HISTORY_LOOKBACK_DAYS = [1, 3, 7] as const;

type AlertFilterCategory = 'ALL' | 'SQUEEZE' | 'LIQUIDATION' | 'SIGNAL';
type HistoryLookbackDays = (typeof HISTORY_LOOKBACK_DAYS)[number];
type ChartDisplayMode = 'LINE' | 'AREA';
type DerivativesChartMetric = 'PRICE' | 'FUNDING' | 'OPEN_INTEREST' | 'VOLUME' | 'LIQUIDATION';
type HistoryCalendarMetric = 'PNL' | 'WIN_RATE' | 'TRADES';

interface ScenarioItem {
  title: string;
  bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  confidence: number;
  trigger: string;
  invalidation: string;
}

interface TelemetrySnapshot {
  mid_price: number | null;
  open_interest: number | null;
  oi_change_pct: number | null;
  funding_rate: number | null;
  futures_volume_24h: number | null;
  cvd: number | null;
  delta_1m: number | null;
  long_liq_pressure: number | null;
  short_liq_pressure: number | null;
  captured_at: string;
}

interface IntelligenceResponse {
  status: string;
  source: string;
  instrument: string;
  regime?: string;
  confidence?: number;
  summary: string;
  scenarios?: ScenarioItem[];
  telemetry_snapshot?: TelemetrySnapshot;
}

interface DerivativesHistoryPoint {
  timestamp: number;
  fundingRate: number | null;
  openInterest: number | null;
  oiChangePct: number | null;
  futuresVolume24h: number | null;
}

interface HistoricalLevel {
  price: number;
  volume: number;
  buy_volume?: number;
  sell_volume?: number;
}

interface HistoricalValidationStats {
  total_signals: number;
  wins: number;
  losses: number;
  win_rate: number | null;
}

interface HistoricalProfileResponse {
  status: string;
  instrument?: string;
  days_scanned?: number;
  poc?: number | null;
  total_volume?: number;
  levels?: HistoricalLevel[];
  validation?: HistoricalValidationStats;
  message?: string;
}

interface SqueezeChecklistItem {
  label: string;
  met: boolean;
}

interface EnhancedSqueezeSummary extends SqueezeStatusSummary {
  checklist: SqueezeChecklistItem[];
  dataReady: boolean;
}

const NAV_ITEMS: NavItem[] = [
  {
    id: 'market-overview',
    label: 'Derivatives Intelligence',
    shortLabel: 'Derivatives',
    description: 'Open interest, funding, futures volume and long/short positioning',
  },
  {
    id: 'liquidation-intel',
    label: 'Liquidation Intelligence',
    shortLabel: 'Liquidations',
    description: 'Actual events, estimated exposure, long/short clusters and liquidation heatmap',
  },
  {
    id: 'order-flow',
    label: 'Order Flow Intelligence',
    shortLabel: 'Order Flow',
    description: 'DOM, depth heatmap, CVD, delta, footprint and absorption',
  },
  {
    id: 'squeeze-detection',
    label: 'Squeeze Detection',
    shortLabel: 'Squeeze',
    description: 'Short and long squeezes, price/OI divergence and evidence-based confirmation',
  },
  {
    id: 'ai-intelligence',
    label: 'Gemini AI Intelligence',
    shortLabel: 'Gemini AI',
    description: 'Market interpretation, scenarios, risk and invalidation levels',
  },
  {
    id: 'historical-analytics',
    label: 'Historical Research',
    shortLabel: 'Research',
    description: 'Market replay, squeeze validation, signal performance and strategy analytics',
  },
  {
    id: 'alerts-events',
    label: 'Alerts & Events',
    shortLabel: 'Alerts',
    description: 'Supporting market alerts and notifications',
  },
  {
    id: 'system-monitoring',
    label: 'System Monitoring',
    shortLabel: 'Monitoring',
    description: 'Supporting feeds, configuration and diagnostics',
  },
];

// Keep expensive visualizations from re-rendering when unrelated dashboard
// state changes. Each panel still updates immediately when its own data changes.
const MemoPriceChart = memo(PriceChart);
const MemoHeatmapCanvas = memo(HeatmapCanvas);
const MemoFootprintTable = memo(FootprintTable);
const MemoVolumeProfile = memo(VolumeProfile);
const MemoSignalPanel = memo(SignalPanel);
const MemoTradeTape = memo(TradeTape);

function formatSigned(value: number | null | undefined, decimals = 2, suffix = ''): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const prefix = value > 0 ? '+' : '';
  return `${prefix}${value.toFixed(decimals)}${suffix}`;
}

function formatNumber(value: number | null | undefined, decimals = 2, fallback = '—'): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return value.toFixed(decimals);
}

export function App() {
  const [instrument, setInstrument] = useState<string>(DEFAULT_INSTRUMENT);
  const selectedInstrument = SUPPORTED_INSTRUMENTS.find((item) => item.symbol === instrument) ?? SUPPORTED_INSTRUMENTS[0];
  const instrumentBase = selectedInstrument.symbol.replace(/USD$/, '');
  const instrumentName = selectedInstrument.name;
  const [activeSection, setActiveSection] = useState<NavSectionId>('market-overview');
  const [timeframe] = useState<ChartTimeframe>('15s');
  const [chartMode, setChartMode] = useState<ChartDisplayMode>('LINE');
  const [derivativesChartMetric, setDerivativesChartMetric] = useState<DerivativesChartMetric>('PRICE');
  const [derivativesHistory, setDerivativesHistory] = useState<DerivativesHistoryPoint[]>([]);
  const [showMarketStructure] = useState<boolean>(true);
  const [aiReport, setAiReport] = useState<IntelligenceResponse | null>(null);
  const [aiLoading, setAiLoading] = useState<boolean>(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiLastSyncedAt, setAiLastSyncedAt] = useState<number | null>(null);
  const [historyDays, setHistoryDays] = useState<HistoryLookbackDays>(7);
  const [historyProfile, setHistoryProfile] = useState<HistoricalProfileResponse | null>(null);
  const [historyLoading, setHistoryLoading] = useState<boolean>(false);
  const [historyCalendarMode, setHistoryCalendarMode] = useState<HistoryCalendarMetric>('PNL');

  const [persistentAlerts, setPersistentAlerts] = useState<AlertEventItem[]>([]);
  const [alertFilter, setAlertFilter] = useState<AlertFilterCategory>('ALL');
  const lastAlertKeyAtRef = useRef<Record<string, number>>({});

  const {
    isConnected,
    connectionState,
    feedHealth,
    lastMessageAt,
    domData,
    cvdData,
    candles,
    footprint,
    heatmapBuckets,
    currentMidPrice,
    signalData,
    vpData,
    rawTrades,
    signalHistory,
    derivativesData,
    liquidationData,
  } = useWebSocket(instrument);

  useAlerts(signalData);

  useEffect(() => {
    setDerivativesHistory([]);
    setAiReport(null);
    setAiError(null);
    setAiLastSyncedAt(null);
    setHistoryProfile(null);
  }, [instrument]);

  const fetchIntelligence = useCallback(async () => {
    setAiLoading(true);
    try {
      const res = await fetch(
        `http://127.0.0.1:8000/api/intelligence/${encodeURIComponent(instrument)}`,
        { headers: { Accept: 'application/json' } }
      );
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as IntelligenceResponse;
      if (!data || typeof data.summary !== 'string') {
        throw new Error('The intelligence endpoint returned an invalid response.');
      }
      setAiReport(data);
      setAiError(null);
      setAiLastSyncedAt(Date.now());
    } catch (err) {
      // Keep the last successful report visible; show the refresh failure separately.
      setAiError(err instanceof Error ? err.message : String(err));
    } finally {
      setAiLoading(false);
    }
  }, [instrument]);

  const fetchHistoricalProfile = useCallback(
    async (days: HistoryLookbackDays = historyDays) => {
      setHistoryLoading(true);
      try {
        const res = await fetch(
          `http://127.0.0.1:8000/api/history/profile/${encodeURIComponent(instrument)}?days=${days}`
        );
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = (await res.json()) as HistoricalProfileResponse;
        setHistoryProfile(data);
      } catch (err) {
        setHistoryProfile({
          status: 'error',
          message: `Failed to load historical profile: ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        setHistoryLoading(false);
      }
    },
    [instrument, historyDays]
  );

  useEffect(() => {
    if (activeSection === 'ai-intelligence') {
      void fetchIntelligence();
    } else if (activeSection === 'historical-analytics') {
      void fetchHistoricalProfile(historyDays);
    }
  }, [activeSection, historyDays, fetchIntelligence, fetchHistoricalProfile]);

  useEffect(() => {
    if (activeSection !== 'ai-intelligence') return;
    const refreshId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchIntelligence();
      }
    }, 30_000);
    return () => window.clearInterval(refreshId);
  }, [activeSection, fetchIntelligence]);

  const derivativesMetrics: DerivativesMetrics = useMemo(() => {
    const isAvail = Boolean(derivativesData?.available);
    const estLiq =
      typeof liquidationData?.estimated_liquidation_24h_usd === 'number'
        ? liquidationData.estimated_liquidation_24h_usd
        : derivativesData?.liquidation_24h_usd ?? null;

    return {
      available: isAvail,
      openInterest: derivativesData?.open_interest ?? null,
      oiChangePct: derivativesData?.oi_change_pct ?? null,
      fundingRate: derivativesData?.funding_rate ?? null,
      futuresVolume24h: derivativesData?.futures_volume_24h ?? null,
      longShortRatio: derivativesData?.long_short_ratio ?? null,
      liquidation24hUsd: estLiq,
      markPrice: derivativesData?.mark_price ?? currentMidPrice,
      indexPrice: derivativesData?.index_price ?? null,
      sourceLabel: isAvail
        ? derivativesData?.source ?? 'Binance FAPI'
        : 'Binance Unreachable / Fallback',
    };
  }, [derivativesData, liquidationData, currentMidPrice]);

  // Keep a short, honest session history from actual incoming derivatives
  // snapshots. These are observed samples, not backfilled or synthetic candles.
  useEffect(() => {
    if (!derivativesMetrics.available) return;
    const sample: DerivativesHistoryPoint = {
      timestamp: Date.now(),
      fundingRate: derivativesMetrics.fundingRate,
      openInterest: derivativesMetrics.openInterest,
      oiChangePct: derivativesMetrics.oiChangePct,
      futuresVolume24h: derivativesMetrics.futuresVolume24h,
    };
    setDerivativesHistory((previous) => {
      const last = previous[previous.length - 1];
      if (last && sample.timestamp - last.timestamp < 8_000) return previous;
      return [...previous, sample].slice(-240);
    });
  }, [
    derivativesMetrics.available,
    derivativesMetrics.fundingRate,
    derivativesMetrics.openInterest,
    derivativesMetrics.oiChangePct,
    derivativesMetrics.futuresVolume24h,
  ]);

  const positioningNote = useMemo(() => {
    const oiChg = derivativesMetrics.oiChangePct;
    const funding = derivativesMetrics.fundingRate;
    const delta = cvdData?.delta_1m ?? cvdData?.delta;

    if (typeof oiChg === 'number' && Math.abs(oiChg) >= 0.5) {
      if (typeof delta === 'number' && oiChg > 0 && delta > 0) return 'Expanding OI with net buying delta — active trend/squeeze build.';
      if (typeof delta === 'number' && oiChg > 0 && delta < 0) return 'Expanding OI with selling delta — fresh short/hedge positioning.';
      if (oiChg < 0) return 'Contracting OI — leverage unwinding / position closing.';
    }
    if (typeof funding === 'number' && Math.abs(funding) >= 0.05) {
      return funding > 0
        ? 'Elevated positive funding — longs paying shorts; watch long-liq risk.'
        : 'Negative funding — shorts paying longs; watch short-squeeze risk.';
    }
    return 'Balanced derivatives positioning; monitor CVD, delta, and liquidation pressure.';
  }, [derivativesMetrics.oiChangePct, derivativesMetrics.fundingRate, cvdData?.delta_1m, cvdData?.delta]);

  const liquidationZones: LiquidationZoneLevel[] = useMemo(() => {
    if (!liquidationData || liquidationData.status !== 'ok' || !Array.isArray(liquidationData.zones)) {
      return [];
    }

    return liquidationData.zones
      .filter((zone) => Number.isFinite(zone.price) && zone.price > 0)
      .map((zone) => ({
        price: zone.price,
        side: zone.side === 'SHORT' ? 'SHORT' : 'LONG',
        label: zone.label,
      }));
  }, [liquidationData]);

  const liquidationMarkers: LiquidationMarkerPoint[] = useMemo(() => [], []);

  const flowBiasBuyPct = useMemo(() => {
    if (domData?.status !== 'ok' || typeof domData.imbalance !== 'number' || !Number.isFinite(domData.imbalance)) {
      return null;
    }
    const clamped = Math.max(-1, Math.min(1, domData.imbalance));
    return Number((((clamped + 1) / 2) * 100).toFixed(1));
  }, [domData?.status, domData?.imbalance]);

  const squeezeSummaries: EnhancedSqueezeSummary[] = useMemo(() => {
    const deltaValue = cvdData?.delta_1m ?? cvdData?.delta;
    const imbalanceValue = domData?.imbalance;
    const longPressureValue = liquidationData?.long_liq_pressure;
    const shortPressureValue = liquidationData?.short_liq_pressure;
    const dataReady =
      typeof deltaValue === 'number' && Number.isFinite(deltaValue) &&
      domData?.status === 'ok' && typeof imbalanceValue === 'number' && Number.isFinite(imbalanceValue) &&
      liquidationData?.status === 'ok' &&
      typeof longPressureValue === 'number' && Number.isFinite(longPressureValue) &&
      typeof shortPressureValue === 'number' && Number.isFinite(shortPressureValue);

    const delta = typeof deltaValue === 'number' && Number.isFinite(deltaValue) ? deltaValue : null;
    const imbalance = typeof imbalanceValue === 'number' && Number.isFinite(imbalanceValue) ? imbalanceValue : null;
    const longLiqPressure = typeof longPressureValue === 'number' && Number.isFinite(longPressureValue) ? longPressureValue : null;
    const shortLiqPressure = typeof shortPressureValue === 'number' && Number.isFinite(shortPressureValue) ? shortPressureValue : null;
    const estLiq24h = liquidationData?.estimated_liquidation_24h_usd;

    const longChecklist: SqueezeChecklistItem[] = [
      {
        label: `Long liquidation pressure >= 45% (now ${longLiqPressure === null ? 'N/A' : `${longLiqPressure.toFixed(1)}%`})`,
        met: dataReady && longLiqPressure !== null && longLiqPressure >= 45,
      },
      {
        label: `Ask-dominated order book < -0.10 (now ${imbalance === null ? 'N/A' : imbalance.toFixed(3)})`,
        met: dataReady && imbalance !== null && imbalance < -0.1,
      },
      {
        label: `Negative 1m order-flow delta < 0 (now ${delta === null ? 'N/A' : delta.toFixed(1)})`,
        met: dataReady && delta !== null && delta < 0,
      },
    ];

    const shortChecklist: SqueezeChecklistItem[] = [
      {
        label: `Short liquidation pressure >= 45% (now ${shortLiqPressure === null ? 'N/A' : `${shortLiqPressure.toFixed(1)}%`})`,
        met: dataReady && shortLiqPressure !== null && shortLiqPressure >= 45,
      },
      {
        label: `Bid-supported order book > +0.10 (now ${imbalance === null ? 'N/A' : formatSigned(imbalance, 3)})`,
        met: dataReady && imbalance !== null && imbalance > 0.1,
      },
      {
        label: `Positive 1m order-flow delta > 0 (now ${delta === null ? 'N/A' : formatSigned(delta, 1)})`,
        met: dataReady && delta !== null && delta > 0,
      },
    ];

    const longMetCount = longChecklist.filter((c) => c.met).length;
    const shortMetCount = shortChecklist.filter((c) => c.met).length;
    const longScore = dataReady ? Math.round((longMetCount / longChecklist.length) * 100) : 0;
    const shortScore = dataReady ? Math.round((shortMetCount / shortChecklist.length) * 100) : 0;

    const classify = (metCount: number): SqueezeStatusSummary['classification'] => {
      if (!dataReady) return 'Neutral';
      if (metCount >= 3) return 'Potential setup';
      if (metCount >= 2) return 'Watch';
      return 'Neutral';
    };

    const liqContext =
      typeof estLiq24h === 'number' && Number.isFinite(estLiq24h)
        ? ` | Est. 24h exposure: $${estLiq24h.toLocaleString()}`
        : '';

    return [
      {
        side: 'LONG_SQUEEZE',
        classification: classify(longMetCount),
        score: longScore,
        dataReady,
        positioning: derivativesMetrics.available
          ? `Funding ${formatSigned(derivativesMetrics.fundingRate, 4, '%')} | Long pressure ${longLiqPressure === null ? 'N/A' : `${longLiqPressure.toFixed(1)}%`}${liqContext}`
          : `Long pressure ${longLiqPressure === null ? 'N/A' : `${longLiqPressure.toFixed(1)}%`}${liqContext}`,
        invalidationCondition: 'Reclaim of recent swing high with positive delta & bid support',
        evidence: dataReady ? longChecklist.filter((c) => c.met).map((c) => c.label) : [],
        checklist: longChecklist,
      },
      {
        side: 'SHORT_SQUEEZE',
        classification: classify(shortMetCount),
        score: shortScore,
        dataReady,
        positioning: derivativesMetrics.available
          ? `Funding ${formatSigned(derivativesMetrics.fundingRate, 4, '%')} | Short pressure ${shortLiqPressure === null ? 'N/A' : `${shortLiqPressure.toFixed(1)}%`}${liqContext}`
          : `Short pressure ${shortLiqPressure === null ? 'N/A' : `${shortLiqPressure.toFixed(1)}%`}${liqContext}`,
        invalidationCondition: 'Loss of recent swing low with negative delta & ask pressure',
        evidence: dataReady ? shortChecklist.filter((c) => c.met).map((c) => c.label) : [],
        checklist: shortChecklist,
      },
    ];
  }, [cvdData?.delta_1m, cvdData?.delta, domData?.status, domData?.imbalance, derivativesMetrics, liquidationData]);

  const aiRegimeSummary = useMemo(() => {
    const fallbackRegime = (() => {
      const shortSq = squeezeSummaries.find((s) => s.side === 'SHORT_SQUEEZE');
      const longSq = squeezeSummaries.find((s) => s.side === 'LONG_SQUEEZE');
      const delta = cvdData?.delta_1m ?? cvdData?.delta;
      const imb = domData?.imbalance;

      if (shortSq?.dataReady && shortSq.score >= 67) {
        return { regime: 'BULLISH / SHORT SQUEEZE WATCH', confidence: shortSq.score };
      }
      if (longSq?.dataReady && longSq.score >= 67) {
        return { regime: 'BEARISH / LONG SQUEEZE WATCH', confidence: longSq.score };
      }
      if (typeof delta === 'number' && typeof imb === 'number' && delta > 0 && imb > 0.05) {
        return { regime: 'CONSTRUCTIVE BID FLOW', confidence: 64 };
      }
      if (typeof delta === 'number' && typeof imb === 'number' && delta < 0 && imb < -0.05) {
        return { regime: 'DEFENSIVE ASK PRESSURE', confidence: 64 };
      }
      return { regime: 'INSUFFICIENT DATA / WAITING FOR CONFIRMATION', confidence: 0 };
    })();

    const regime = aiReport?.regime || fallbackRegime.regime;
    const confidence =
      typeof aiReport?.confidence === 'number' ? aiReport.confidence : fallbackRegime.confidence;

    const accent =
      regime.includes('BULLISH') || regime.includes('BID')
        ? 'var(--color-buy)'
        : regime.includes('BEARISH') || regime.includes('ASK')
        ? 'var(--color-sell)'
        : 'var(--color-highlight)';

    return {
      regime,
      confidence,
      accent,
    };
  }, [aiReport?.regime, aiReport?.confidence, squeezeSummaries, cvdData?.delta_1m, cvdData?.delta, domData?.imbalance]);

  useEffect(() => {
    const now = Date.now();
    const candidates: Array<{ key: string; event: AlertEventItem }> = [];

    if (signalData) {
      const sigTs = signalData.generated_at ?? now;
      candidates.push({
        key: `signal-${signalData.direction}-${signalData.entry}-${sigTs}`,
        event: {
          id: `signal-${sigTs}`,
          timestamp: sigTs,
          category: 'SIGNAL',
          severity: 'info',
          title: `${signalData.direction} Setup (${signalData.instrument})`,
          detail: `Entry ${signalData.entry} | SL ${signalData.sl} | TP ${signalData.tp} | R:R ${signalData.risk_reward}`,
        },
      });
    }

    if (liquidationData) {
      const estText =
        typeof liquidationData.estimated_liquidation_24h_usd === 'number'
          ? `Est. 24h Liq: $${liquidationData.estimated_liquidation_24h_usd.toLocaleString()}`
          : 'Live liquidation pressure active';

      if (liquidationData.long_liq_pressure >= 60) {
        candidates.push({
          key: 'liq-long-high',
          event: {
            id: `liq-long-${now}`,
            timestamp: now,
            category: 'LIQUIDATION',
            severity: 'warning',
            title: `Elevated Long Liquidation Pressure (${liquidationData.long_liq_pressure.toFixed(1)}%)`,
            detail: `${instrument} — ${estText}`,
          },
        });
      }
      if (liquidationData.short_liq_pressure >= 60) {
        candidates.push({
          key: 'liq-short-high',
          event: {
            id: `liq-short-${now}`,
            timestamp: now,
            category: 'LIQUIDATION',
            severity: 'warning',
            title: `Elevated Short Liquidation Pressure (${liquidationData.short_liq_pressure.toFixed(1)}%)`,
            detail: `${instrument} — ${estText}`,
          },
        });
      }
    }

    squeezeSummaries.forEach((sq) => {
      if (sq.dataReady && sq.classification !== 'Neutral') {
        const label = sq.side === 'SHORT_SQUEEZE' ? 'SHORT SQUEEZE' : 'LONG SQUEEZE';
        const reason = sq.evidence.join(' • ') || sq.positioning;
        candidates.push({
          key: `squeeze-${sq.side}-${sq.classification}`,
          event: {
            id: `squeeze-${sq.side}-${now}`,
            timestamp: now,
            category: 'SQUEEZE',
            severity: sq.classification === 'Potential setup' ? 'critical' : 'warning',
            title: `${label} — ${sq.classification.toUpperCase()} (${sq.score}/100)`,
            detail: reason,
          },
        });
      }
    });

    if (candidates.length === 0) return;

    const freshEvents: AlertEventItem[] = [];
    for (const { key, event } of candidates) {
      const lastSeen = lastAlertKeyAtRef.current[key] ?? 0;
      if (now - lastSeen >= ALERT_COOLDOWN_MS) {
        lastAlertKeyAtRef.current[key] = now;
        freshEvents.push(event);
      }
    }

    if (freshEvents.length > 0) {
      setPersistentAlerts((prev) => [...freshEvents, ...prev].slice(0, MAX_PERSISTENT_ALERTS));
    }
  }, [signalData, liquidationData, squeezeSummaries, instrument]);

  const displayedAlerts: AlertEventItem[] = useMemo(() => {
    const closedItems: AlertEventItem[] = signalHistory.map((item, index) => ({
      id: `hist-${item.generated_at ?? index}-${index}`,
      timestamp: item.closed_at ?? item.generated_at ?? Date.now(),
      category: 'SIGNAL',
      severity: item.status === 'WIN' ? 'info' : 'warning',
      title: `Closed ${item.direction} — ${item.status}`,
      detail: `Entry ${item.entry} -> Exit ${item.exit_price} (${formatSigned(item.pnl_points, 2)} pts)`,
    }));

    const combined = [...persistentAlerts, ...closedItems];
    if (alertFilter === 'ALL') return combined;
    return combined.filter((ev) => ev.category === alertFilter);
  }, [persistentAlerts, signalHistory, alertFilter]);

  const asks = useMemo(() => (domData?.asks ? [...domData.asks].slice(0, 24).reverse() : []), [domData?.asks]);
  const bids = useMemo(() => (domData?.bids ? domData.bids.slice(0, 24) : []), [domData?.bids]);

  const renderOrderFlowTerminal = () => {
    const recentTrades = rawTrades.slice(-36).reverse();
    const maxTradeQty = Math.max(0, ...recentTrades.map((trade) => trade.quantity));
    const maxBookQty = Math.max(
      0,
      ...asks.map(([, quantity]) => quantity),
      ...bids.map(([, quantity]) => quantity),
    );
    const cvd = cvdData?.cvd ?? null;
    const delta = cvdData?.delta ?? null;
    const imbalance = domData?.imbalance ?? null;
    const spread = domData?.spread ?? null;
    const footprintVolume = footprint?.total_volume ?? null;
    const footprintDelta = footprint?.delta ?? null;
    const flowAligned =
      typeof cvd === 'number' &&
      typeof delta === 'number' &&
      Math.sign(cvd) !== 0 &&
      Math.sign(delta) !== 0 &&
      Math.sign(cvd) === Math.sign(delta);

    return (
      <main className="of-terminal" aria-label="Order Flow Intelligence terminal">
        <div className="of-top-strip">
          <div className="of-top-stat">
            <span>MARKET MID</span>
            <strong>{typeof currentMidPrice === 'number' ? currentMidPrice.toFixed(1) : '—'}</strong>
          </div>
          <div className="of-top-stat">
            <span>BOOK IMBALANCE</span>
            <strong className={typeof imbalance === 'number' ? (imbalance >= 0 ? 'positive' : 'negative') : ''}>
              {typeof imbalance === 'number' ? formatSigned(imbalance, 3) : '—'}
            </strong>
          </div>
          <div className="of-top-stat">
            <span>SPREAD</span>
            <strong>{typeof spread === 'number' ? spread.toFixed(1) : '—'}</strong>
          </div>
          <div className="of-top-stat">
            <span>CVD</span>
            <strong className={typeof cvd === 'number' ? (cvd >= 0 ? 'positive' : 'negative') : ''}>
              {typeof cvd === 'number' ? formatSigned(cvd, 2) : '—'}
            </strong>
          </div>
          <div className="of-top-stat">
            <span>DELTA (1M)</span>
            <strong className={typeof delta === 'number' ? (delta >= 0 ? 'positive' : 'negative') : ''}>
              {typeof delta === 'number' ? formatSigned(delta, 2) : '—'}
            </strong>
          </div>
          <div className="of-feed-state">
            <i />
            {domData && cvdData && footprint ? 'ORDER FLOW LIVE' : 'AWAITING FLOW DATA'}
          </div>
        </div>

        <div className="of-three-column">
          <section className="panel of-panel of-footprint-panel" aria-label="Live footprint chart">
            <div className="panel-header">
              <span>FOOTPRINT · BID × ASK</span>
              <span>{footprint ? 'LIVE PRINTS' : 'WAITING'}</span>
            </div>
            <div className="of-footprint-summary">
              <div>
                <span>VOLUME</span>
                <strong>{typeof footprintVolume === 'number' ? footprintVolume.toFixed(2) : '—'}</strong>
              </div>
              <div>
                <span>DELTA</span>
                <strong className={typeof footprintDelta === 'number' ? (footprintDelta >= 0 ? 'positive' : 'negative') : ''}>
                  {typeof footprintDelta === 'number' ? formatSigned(footprintDelta, 2) : '—'}
                </strong>
              </div>
            </div>
            <div className="of-footprint-body">
              <ErrorBoundary fallbackTitle="Footprint Error">
                <MemoFootprintTable data={footprint} />
              </ErrorBoundary>
            </div>
            <div className="of-panel-footnote">
              Ask volume = aggressive buying · Bid volume = aggressive selling
            </div>
          </section>

          <section className="panel of-panel of-tape-panel" aria-label="Time and sales and executed trade flow">
            <div className="panel-header">
              <span>TIME &amp; SALES · LIVE EXECUTIONS</span>
              <span>{rawTrades.length} PRINTS</span>
            </div>
            <div className="of-tape-content">
              <div className="of-trade-volume">
                <div className="of-subheading">
                  <span>RECENT TRADE VOLUME</span>
                  <span>{recentTrades.length} OBSERVED TRADES</span>
                </div>
                <div className="of-volume-bars" aria-label="Observed trade volume bars">
                {recentTrades.length === 0 ? (
                  <span className="of-empty-inline">Waiting for executed trades…</span>
                ) : (
                  recentTrades.slice().reverse().map((trade, index) => {
                    const buy = trade.side.toUpperCase() === 'BUY';
                    const height = maxTradeQty > 0 ? Math.max(4, (trade.quantity / maxTradeQty) * 100) : 4;
                    return (
                      <span
                        key={`${trade.timestamp}-${trade.price}-${trade.quantity}-${index}`}
                        className={buy ? 'of-volume-bar buy' : 'of-volume-bar sell'}
                        style={{ height: `${height}%` }}
                        title={`${trade.side} · ${trade.quantity.toFixed(4)} ${instrumentBase} @ ${trade.price.toFixed(1)}`}
                      />
                    );
                  })
                )}
                </div>
              </div>
              <div className="of-tape-table">
                <ErrorBoundary fallbackTitle="Time & Sales Error">
                  <MemoTradeTape trades={rawTrades} />
                </ErrorBoundary>
              </div>
            </div>
            <div className="of-panel-footnote">
              Trade direction uses the connector's normalized aggressor side.
            </div>
          </section>

          <section className="panel of-panel of-dom-panel" aria-label="Depth of market ladder and volume profile">
            <div className="panel-header">
              <span>{instrument} · DEPTH OF MARKET</span>
              <span>{domData?.status ? domData.status.toUpperCase() : 'SYNCING'}</span>
            </div>
            <div className="of-dom-summary">
              <span>IMB <strong className={typeof imbalance === 'number' ? (imbalance >= 0 ? 'positive' : 'negative') : ''}>{typeof imbalance === 'number' ? formatSigned(imbalance, 3) : '—'}</strong></span>
              <span>SPREAD <strong>{typeof spread === 'number' ? spread.toFixed(1) : '—'}</strong></span>
            </div>
            <div className="of-dom-table-wrap">
              {!domData ? (
                <div className="loading">Waiting for order book…</div>
              ) : (
                <table className="of-dom-table">
                  <thead>
                    <tr><th>BID SIZE</th><th>PRICE</th><th>ASK SIZE</th></tr>
                  </thead>
                  <tbody>
                    {Array.from({ length: Math.max(asks.length, bids.length) }, (_, index) => {
                      const ask = asks[index];
                      const bid = bids[index];
                      const askWidth = ask && maxBookQty > 0 ? (ask[1] / maxBookQty) * 100 : 0;
                      const bidWidth = bid && maxBookQty > 0 ? (bid[1] / maxBookQty) * 100 : 0;
                      return (
                        <tr key={`depth-${index}`}>
                          <td className="of-bid-cell">
                            {bid ? <><span className="of-depth-fill bid" style={{ width: `${bidWidth}%` }} /><strong>{bid[1].toFixed(2)}</strong></> : '—'}
                          </td>
                          <td className="of-price-cell">{bid ? bid[0].toFixed(1) : ask ? ask[0].toFixed(1) : '—'}</td>
                          <td className="of-ask-cell">
                            {ask ? <><span className="of-depth-fill ask" style={{ width: `${askWidth}%` }} /><strong>{ask[1].toFixed(2)}</strong></> : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
            <div className="panel-header of-volume-profile-heading">
              <span>VOLUME PROFILE · 7D</span>
              <span>{vpData ? 'FEED DATA' : 'NO PROFILE'}</span>
            </div>
            <div className="of-volume-profile">
              <ErrorBoundary fallbackTitle="Volume Profile Error">
                <MemoVolumeProfile data={vpData} />
              </ErrorBoundary>
            </div>
          </section>
        </div>

        <section className="panel of-flow-evidence" aria-label="Order flow evidence">
          <div className="panel-header">
            <span>ORDER FLOW EVIDENCE</span>
            <span>LIVE FEED · {instrument}</span>
          </div>
          <div className="of-evidence-grid">
            <div className="of-evidence-item">
              <span>CVD / DELTA ALIGNMENT</span>
              <strong className={flowAligned ? 'positive' : ''}>
                {typeof cvd === 'number' && typeof delta === 'number'
                  ? (flowAligned ? 'ALIGNED' : 'DIVERGENT')
                  : 'INSUFFICIENT DATA'}
              </strong>
              <small>Compares cumulative and one-minute aggressive flow direction</small>
            </div>
            <div className="of-evidence-item">
              <span>BOOK PRESSURE</span>
              <strong className={typeof imbalance === 'number' ? (imbalance >= 0 ? 'positive' : 'negative') : ''}>
                {typeof imbalance === 'number'
                  ? (imbalance > 0 ? 'BID-SIDE' : imbalance < 0 ? 'ASK-SIDE' : 'BALANCED')
                  : 'UNAVAILABLE'}
              </strong>
              <small>Derived from the live DOM imbalance supplied by the feed</small>
            </div>
            <div className="of-evidence-item">
              <span>ABSORPTION / EXHAUSTION</span>
              <strong>NOT CONFIRMED</strong>
              <small>Requires validated resting-level interaction and executed-flow evidence</small>
            </div>
          </div>
        </section>
      </main>
    );
  };

  const renderSecondarySection = () => {
    const currentNav = NAV_ITEMS.find((n) => n.id === activeSection);

    if (activeSection === 'market-overview') {
      const liveMetric = (value: number | null | undefined, decimals = 2, suffix = '') =>
        typeof value === 'number' && Number.isFinite(value)
          ? `${value.toFixed(decimals)}${suffix}`
          : 'N/A';
      const compactUsd = (value: number | null | undefined) => {
        if (typeof value !== 'number' || !Number.isFinite(value)) return 'N/A';
        const abs = Math.abs(value);
        if (abs >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(2)}B`;
        if (abs >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
        if (abs >= 1_000) return `$${(value / 1_000).toFixed(2)}K`;
        return `$${value.toFixed(2)}`;
      };
      const chartTabs: { id: DerivativesChartMetric; label: string }[] = [
        { id: 'PRICE', label: `${instrumentBase} Price` },
        { id: 'FUNDING', label: 'Weighted Funding Rate' },
        { id: 'OPEN_INTEREST', label: 'Open Interest' },
        { id: 'VOLUME', label: 'Volume' },
        { id: 'LIQUIDATION', label: 'Liquidation' },
      ];
      const chartMetricAvailable = derivativesChartMetric === 'PRICE';
      const markPrice = derivativesMetrics.markPrice;
      // Use only observed WebSocket trades for the volume histogram. Each bar
      // represents one received trade; no interpolation or synthetic history.
      const recentVolumeTrades = rawTrades.slice(-32);
      const maxTradeQuantity = Math.max(0, ...recentVolumeTrades.map((trade) => trade.quantity));
      const observedLiquidationZones = (liquidationData?.zones ?? [])
        .filter((zone) => Number.isFinite(zone.price) && Number.isFinite(zone.intensity))
        .sort((a, b) => a.price - b.price);

      const liquidation24h = derivativesMetrics.liquidation24hUsd;
      const exposureWindows = liquidationData?.estimated_exposure_windows;
      const liquidationBreakdowns = (['1h', '4h', '12h', '24h'] as const).map((windowLabel) => {
        const sample = exposureWindows?.[windowLabel];
        const average = sample?.average_estimated_exposure_usd ?? null;
        const sampleCount = sample?.sample_count ?? 0;
        const observedSeconds = sample?.observed_span_seconds ?? 0;
        const available = sample?.status === 'ok' && typeof average === 'number' && Number.isFinite(average);
        return {
          label: windowLabel,
          value: available ? compactUsd(average) : 'Warming up',
          detail: available
            ? `${sampleCount.toLocaleString()} samples · ${Math.floor(observedSeconds / 60)}m observed · average model estimate`
            : 'Collecting rolling exposure samples',
          available,
        };
      });
      const liquidationFeedReady = liquidationData?.status === 'ok';
      // The current derivatives endpoint is a live snapshot, not a historical
      // candle API. Show its real value when a chart tab is selected rather
      // than drawing synthetic history or leaving the workspace empty.
      const chartSnapshot = (() => {
        switch (derivativesChartMetric) {
          case 'FUNDING':
            return { label: 'Current funding rate', value: liveMetric(derivativesMetrics.fundingRate, 4, '%'), detail: 'Perpetual-market snapshot' };
          case 'OPEN_INTEREST':
            return { label: 'Current open interest', value: liveMetric(derivativesMetrics.openInterest, 0), detail: `OI change ${formatSigned(derivativesMetrics.oiChangePct, 2, '%')}` };
          case 'VOLUME':
            return { label: '24h futures volume', value: liveMetric(derivativesMetrics.futuresVolume24h, 0), detail: 'Rolling 24-hour feed value' };
          case 'LIQUIDATION':
            return { label: 'Estimated 24h liquidation exposure', value: compactUsd(liquidation24h), detail: 'Exposure estimate; not an exchange-reported historical liquidation series' };
          default:
            return null;
        }
      })();
      const observedMetricSeries = derivativesHistory
        .map((point) => ({
          timestamp: point.timestamp,
          value: derivativesChartMetric === 'FUNDING' ? point.fundingRate : point.openInterest,
        }))
        .filter((point): point is { timestamp: number; value: number } =>
          typeof point.value === 'number' && Number.isFinite(point.value)
        );
      const seriesValues = observedMetricSeries.map((point) => point.value);
      const seriesMin = seriesValues.length ? Math.min(...seriesValues) : 0;
      const seriesMax = seriesValues.length ? Math.max(...seriesValues) : 1;
      const seriesRange = seriesMax - seriesMin || Math.max(Math.abs(seriesMax) * 0.001, 1);
      const seriesPoints = observedMetricSeries.map((point, index) => ({
        x: observedMetricSeries.length <= 1 ? 500 : 24 + (index / (observedMetricSeries.length - 1)) * 952,
        y: 184 - ((point.value - seriesMin) / seriesRange) * 145,
      }));
      const seriesPath = seriesPoints.map((point, index) => `${index === 0 ? 'M' : 'L'} ${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(' ');

      return (
        <div className="section-view derivatives-intelligence-view">
          <style>{`
            .derivatives-intelligence-view{display:flex;flex-direction:column;gap:8px;padding:0;color:var(--text-main)}
            .di-heading-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:1px 3px 0;flex-wrap:wrap}
            .di-eyebrow,.di-card-title,.di-context-item>span{font-size:.66rem;font-weight:800;letter-spacing:.09em;color:#8fa3bd}
            .di-heading-row h2{font-size:1.08rem;line-height:1.2;margin:0;font-weight:820;letter-spacing:-.02em}
            .di-heading-row p,.di-chart-heading p{margin:0;color:var(--text-muted);font-size:.78rem}
            .di-feed-state{display:flex;align-items:flex-end;flex-direction:column;gap:5px}.di-source{font-size:.68rem;color:var(--text-dim)}
            .di-overview-grid{display:grid;grid-template-columns:1.08fr 1.08fr 1.35fr .78fr;gap:8px;align-items:stretch}
            .di-card,.di-chart-card{min-width:0;background:linear-gradient(155deg,rgba(17,29,45,.98),rgba(9,16,27,.98));border:1px solid var(--border-color);border-radius:9px;box-shadow:var(--panel-shadow);overflow:hidden}
            .di-card{box-sizing:border-box;padding:10px 11px;min-height:0;height:100%;align-self:stretch;display:flex;flex-direction:column}.di-card-title{flex:0 0 auto;padding-bottom:7px;border-bottom:1px solid rgba(132,148,173,.13);margin-bottom:6px}.di-primary-stats .di-market-primary-grid{flex:1 1 auto;align-content:stretch;grid-auto-rows:minmax(0,1fr);margin:8px 0}.di-primary-stats .di-market-secondary-grid{flex:0 0 auto;margin-top:auto}.di-positioning-card .di-large-ratio{margin:8px 0 2px}.di-positioning-card .di-ratio-caption{padding-bottom:8px}.di-positioning-card .di-exchange-list{flex:1 1 auto;display:flex;flex-direction:column;justify-content:space-evenly}.di-liquidation-card .di-liquidation-grid{flex:1 1 auto;align-content:space-evenly;grid-auto-rows:minmax(0,1fr)}.di-trending-card .di-source-item{flex:1 1 0;align-content:center;padding:8px 0}.di-trending-card .di-source-item:last-child{border-bottom:0}
            .di-stat-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 10px;padding:11px 0;border-bottom:1px solid rgba(132,148,173,.1);align-items:center}.di-stat-row:last-child{border-bottom:0}
            .di-stat-row>span{font-size:.76rem;color:#c0ccdc}.di-stat-row strong{font-family:var(--font-mono);font-size:.88rem;font-weight:800;font-variant-numeric:tabular-nums}.di-stat-row em{grid-column:1/-1;font-style:normal;font-size:.65rem;color:var(--text-dim)}
            .di-market-primary-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px;margin:7px 0}.di-market-primary-tile{display:flex;flex-direction:column;gap:5px;min-width:0;padding:8px 9px;background:rgba(5,11,19,.58);border:1px solid rgba(132,148,173,.15);border-radius:7px}.di-market-primary-tile>span{font-size:.68rem;color:#c0ccdc;font-weight:650}.di-market-primary-tile>strong{font-family:var(--font-mono);font-size:1.02rem;line-height:1.15;font-weight:850;color:#edf5ff;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}.di-market-primary-tile>div{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:.64rem;color:var(--text-dim)}.di-market-primary-tile>div strong{font-family:var(--font-mono);font-size:.67rem}.di-market-secondary-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.di-market-secondary-tile{display:flex;flex-direction:column;gap:5px;padding:9px 10px;background:rgba(13,22,35,.65);border:1px solid rgba(132,148,173,.12);border-radius:6px;min-width:0}.di-market-secondary-tile span{font-size:.62rem;color:var(--text-muted)}.di-market-secondary-tile strong{font-family:var(--font-mono);font-size:.78rem;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}.di-market-secondary-tile small{font-size:.57rem;color:var(--text-dim);line-height:1.3}
            .positive{color:var(--color-buy)!important}.negative{color:var(--color-sell)!important}.neutral{color:var(--text-muted)!important}
            .di-large-ratio{font-family:var(--font-mono);font-size:1.8rem;font-weight:850;letter-spacing:-.05em;margin:12px 0 2px}.di-ratio-caption{font-size:.66rem;color:var(--text-dim);padding-bottom:10px}
            .di-exchange-list{display:flex;flex-direction:column;gap:0}.di-exchange-list>div{display:flex;justify-content:space-between;gap:8px;padding:7px 0;border-top:1px solid rgba(132,148,173,.1);font-size:.67rem}.di-exchange-list span{color:var(--text-muted)}.di-exchange-list strong{font-family:var(--font-mono);font-size:.67rem;text-align:right}
            .di-liquidation-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.di-liquidation-tile{display:flex;flex-direction:column;gap:5px;padding:10px;background:rgba(5,11,19,.62);border:1px solid rgba(132,148,173,.13);border-radius:6px;min-height:72px}.di-liquidation-tile span{font-size:.65rem;color:var(--text-muted)}.di-liquidation-tile strong{font-family:var(--font-mono);font-size:.9rem}.di-liquidation-tile small{font-size:.58rem;color:var(--text-dim);line-height:1.3}.di-card-heading-row{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:9px}.di-liquidation-status{font-family:var(--font-mono);font-size:.55rem;font-weight:800;letter-spacing:.05em;white-space:nowrap}.di-liquidation-status.is-live{color:var(--color-buy)}.di-liquidation-status.is-muted{color:var(--text-dim)}.di-liquidation-tile.is-available{border-color:rgba(24,184,137,.24)}.di-liquidation-tile.is-unavailable{opacity:.82}
            .di-source-item{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 0;border-bottom:1px solid rgba(132,148,173,.1);font-size:.72rem;font-weight:650}.di-source-item small{width:100%;padding-left:17px;color:var(--text-dim);font-size:.6rem;font-weight:400}.di-source-dot{width:8px;height:8px;border-radius:50%;background:#f59e0b;box-shadow:0 0 10px currentColor}.di-source-dot.btc{background:#f7931a}.di-source-dot.binance{background:#f0b90b}.di-source-dot.bybit{background:#8b9cff}
            .di-chart-card{padding:0}.di-chart-toolbar{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 12px;border-bottom:1px solid var(--border-color);flex-wrap:wrap}.di-chart-tabs,.di-chart-mode{display:flex;align-items:center;gap:5px;flex-wrap:wrap}.di-chart-tabs button,.di-chart-mode button,.di-chart-mode span{border:1px solid transparent;background:transparent;color:var(--text-muted);padding:7px 10px;border-radius:5px;font-size:.69rem;font-weight:700;cursor:pointer}.di-chart-tabs button:hover,.di-chart-mode button:hover{background:var(--bg-hover);color:var(--text-main)}.di-chart-tabs button.active,.di-chart-mode button.active{background:rgba(56,189,248,.13);border-color:rgba(56,189,248,.28);color:#67d3ff}.di-chart-mode span{border-color:var(--border-color);font-family:var(--font-mono);cursor:default}
            .di-chart-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 15px 8px}.di-chart-heading h3{font-size:.94rem;margin:0 0 4px;font-weight:800}.di-live-label{font-family:var(--font-mono);font-size:.61rem;color:var(--color-buy);white-space:nowrap}.di-chart-content{height:clamp(250px,34vh,330px);min-height:230px;padding:0 6px 5px}.di-chart-unavailable{height:100%;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:9px;text-align:center;padding:24px;background:repeating-linear-gradient(0deg,rgba(132,148,173,.025) 0,rgba(132,148,173,.025) 1px,transparent 1px,transparent 42px),repeating-linear-gradient(90deg,rgba(132,148,173,.025) 0,rgba(132,148,173,.025) 1px,transparent 1px,transparent 42px);color:var(--text-muted)}.di-chart-unavailable strong{font-size:.84rem;color:#d8e3f2}.di-chart-unavailable span{max-width:540px;font-size:.72rem;line-height:1.55}.di-snapshot-panel{display:flex;flex-direction:column;align-items:center;gap:7px;padding:18px 28px;min-width:min(420px,90%);background:rgba(11,22,36,.88);border:1px solid rgba(86,160,207,.22);border-radius:9px;box-shadow:0 8px 28px rgba(0,0,0,.18)}.di-snapshot-eyebrow{font-size:.61rem;letter-spacing:.12em;font-weight:800;color:#8fa3bd}.di-snapshot-panel .di-snapshot-value{font-family:var(--font-mono);font-size:1.7rem;letter-spacing:-.04em;color:#e7f2ff;font-variant-numeric:tabular-nums}.di-snapshot-label{font-size:.76rem;font-weight:700;color:#c4d2e3}.di-snapshot-panel small{font-size:.65rem;color:var(--text-dim);text-align:center}.di-history-note{display:flex;flex-direction:column;gap:6px;align-items:center;padding:0 20px}.di-history-note strong{font-size:.75rem}.di-history-note span{max-width:580px}
            .di-bottom-context{display:grid;grid-template-columns:repeat(4,minmax(0,1fr)) 2fr;gap:8px}.di-context-item{display:flex;flex-direction:column;gap:6px;min-width:0;padding:10px 12px;background:rgba(13,22,35,.85);border:1px solid var(--border-color);border-radius:7px}.di-context-item strong{font-family:var(--font-mono);font-size:.75rem;overflow-wrap:anywhere}.di-context-item:last-child strong{font-family:var(--font-sans);font-size:.68rem;line-height:1.45;font-weight:600;color:#c3d0e0}
            .di-observed-series-workspace{height:100%;min-height:250px;padding:8px 18px 12px;display:flex;flex-direction:column;justify-content:center;gap:12px}.di-observed-series-svg{width:100%;height:205px;overflow:visible}.di-observed-series-empty{min-height:175px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:9px;text-align:center}.di-observed-series-empty strong{font-family:var(--font-mono);font-size:1.8rem;color:#edf5ff}.di-observed-series-empty span{font-size:.76rem;color:#c4d2e3}.di-observed-series-empty small{font-size:.65rem;color:var(--text-dim)}.di-chart-legend i.series-funding{background:#38bdf8}.di-live-chart{height:100%;min-height:250px;padding:8px 18px 12px;display:flex;flex-direction:column;justify-content:center;gap:10px}.di-live-chart-summary{display:flex;justify-content:space-between;align-items:center;gap:10px;color:#8fa3bd;font-size:.63rem;font-weight:800;letter-spacing:.08em}.di-live-chart-summary strong{font-family:var(--font-mono);font-size:.82rem;color:#e7f2ff;letter-spacing:0}.di-volume-svg{width:100%;height:205px;overflow:visible}.di-chart-legend{display:flex;align-items:center;gap:16px;flex-wrap:wrap;color:var(--text-muted);font-size:.64rem}.di-chart-legend span{display:flex;align-items:center;gap:6px}.di-chart-legend i{display:inline-block;width:8px;height:8px;border-radius:2px}.di-chart-legend i.buy{background:#18b889}.di-chart-legend i.sell{background:#f05262}.di-chart-legend small{color:var(--text-dim);margin-left:auto}.di-chart-empty{height:100%;min-height:190px;display:grid;place-items:center;text-align:center;color:var(--text-muted);font-size:.76rem;padding:20px}.di-zone-chart{display:flex;flex-direction:column;gap:7px;max-height:205px;overflow:auto;padding-right:6px}.di-zone-row{display:grid;grid-template-columns:55px minmax(80px,1fr) 90px 55px;align-items:center;gap:10px;font-family:var(--font-mono);font-size:.66rem;color:#c4d2e3}.di-zone-row>span{font-size:.6rem;font-weight:800;color:#9fb0c5}.di-zone-row>strong{text-align:right}.di-zone-row>small{text-align:right;color:var(--text-dim)}.di-zone-track{height:9px;background:rgba(132,148,173,.12);border-radius:20px;overflow:hidden}.di-zone-track i{height:100%;display:block;border-radius:20px}.di-zone-track i.long{background:linear-gradient(90deg,#f05262,#ff8791)}.di-zone-track i.short{background:linear-gradient(90deg,#18b889,#62dfb6)}.di-snapshot-workspace{height:100%;min-height:250px;display:grid;grid-template-columns:minmax(220px,.9fr) minmax(260px,1.1fr);gap:18px;align-items:center;padding:20px}.di-snapshot-side{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}.di-snapshot-side>div{display:flex;flex-direction:column;gap:7px;padding:12px;background:rgba(11,22,36,.72);border:1px solid rgba(86,160,207,.16);border-radius:7px}.di-snapshot-side span{font-size:.63rem;color:#8fa3bd;font-weight:750;letter-spacing:.05em}.di-snapshot-side strong{font-family:var(--font-mono);font-size:.88rem;color:#e7f2ff}.di-snapshot-side p{grid-column:1/-1;margin:3px 0 0;font-size:.68rem;line-height:1.55;color:var(--text-dim)}
            @media(max-width:1200px){.di-overview-grid{grid-template-columns:repeat(2,minmax(0,1fr));align-items:stretch}.di-bottom-context{grid-template-columns:repeat(2,minmax(0,1fr))}.di-context-item:last-child{grid-column:1/-1}}
            @media(max-width:680px){.di-overview-grid{grid-template-columns:1fr;align-items:stretch}.di-card{height:auto;min-height:0}.di-feed-state{align-items:flex-start}.di-chart-content{height:360px;min-height:320px}.di-chart-toolbar{align-items:flex-start}.di-chart-tabs button{padding:6px 7px;font-size:.63rem}.di-bottom-context{grid-template-columns:1fr 1fr}.di-market-primary-tile{padding:10px 9px}.di-market-primary-tile>strong{font-size:.9rem}}
          `}</style>
          <section className="di-heading-row">
            <div className="section-heading-copy">
              <div className="section-heading-line">
                <h2>Derivatives Intelligence</h2>
                <span className="section-heading-dash" aria-hidden="true">—</span>
                <span className="di-eyebrow">{instrumentName.toUpperCase()} {instrumentBase} DERIVATIVES DATA ANALYSIS</span>
              </div>
              <p>Live positioning, leverage and perpetual-market conditions</p>
            </div>
            <div className="di-feed-state">
              <span className={`status-pill ${derivativesMetrics.available ? 'healthy' : 'stale'}`}>
                {derivativesMetrics.available ? '● DERIVATIVES LIVE' : '○ DERIVATIVES UNAVAILABLE'}
              </span>
              <span className="di-source">Source: {derivativesMetrics.sourceLabel}</span>
            </div>
          </section>

          <section className="di-overview-grid" aria-label="Derivatives overview">
            <div className="di-card di-primary-stats">
              <div className="di-card-title">MARKET ACTIVITY</div>
              <div className="di-market-primary-grid">
                <div className="di-market-primary-tile">
                  <span>Futures Volume (24h)</span>
                  <strong>{liveMetric(derivativesMetrics.futuresVolume24h, 0)}</strong>
                  <div><span>24h rolling feed</span><strong className="neutral">Change N/A</strong></div>
                </div>
                <div className="di-market-primary-tile">
                  <span>Open Interest</span>
                  <strong>{liveMetric(derivativesMetrics.openInterest, 0)}</strong>
                  <div>
                    <span>Feed-reported change</span>
                    <strong className={(derivativesMetrics.oiChangePct ?? 0) >= 0 ? 'positive' : 'negative'}>
                      {formatSigned(derivativesMetrics.oiChangePct, 2, '%')}
                    </strong>
                  </div>
                </div>
              </div>
              <div className="di-market-secondary-grid">
                <div className="di-market-secondary-tile">
                  <span>Funding Rate</span>
                  <strong className={(derivativesMetrics.fundingRate ?? 0) >= 0 ? 'positive' : 'negative'}>
                    {liveMetric(derivativesMetrics.fundingRate, 4, '%')}
                  </strong>
                  <small>Current perpetual-market snapshot</small>
                </div>
                <div className="di-market-secondary-tile">
                  <span>Volume Change</span>
                  <strong className="neutral">N/A</strong>
                  <small>Percentage change not supplied by feed</small>
                </div>
              </div>
            </div>

            <div className="di-card di-positioning-card">
              <div className="di-card-title">LONG / SHORT POSITIONING</div>
              <div className="di-large-ratio">{liveMetric(derivativesMetrics.longShortRatio, 3)}</div>
              <div className="di-ratio-caption">Global account ratio · current available feed</div>
              <div className="di-exchange-list">
                <div><span>Primary derivatives source</span><strong>{derivativesMetrics.sourceLabel}</strong></div>
                <div><span>Binance account ratio</span><strong>{'N/A'}</strong></div>
                <div><span>Top trader positioning</span><strong>{'N/A'}</strong></div>
              </div>
            </div>

            <div className="di-card di-liquidation-card">
              <div className="di-card-heading-row">
                <div className="di-card-title">LIQUIDATION VOLUME &amp; PRESSURE</div>
                <span className={`di-liquidation-status ${liquidationFeedReady ? 'is-live' : 'is-muted'}`}>
                  {liquidationFeedReady ? 'ESTIMATION FEED READY' : 'FEED UNAVAILABLE'}
                </span>
              </div>

              <div className="di-liquidation-grid">
                {liquidationBreakdowns.map((item) => (
                  <div className={`di-liquidation-tile ${item.available ? 'is-available' : 'is-unavailable'}`} key={item.label}>
                    <span>{item.label} Liquidations</span>
                    <strong>{item.value}</strong>
                    <small>{item.detail}</small>
                  </div>
                ))}
              </div>

            </div>

            <div className="di-card di-trending-card">
              <div className="di-card-title">DATA SOURCES</div>
              <div className="di-source-item"><span className="di-source-dot btc" />Primary {instrumentBase} derivatives feed <small>{derivativesMetrics.available ? derivativesMetrics.sourceLabel : 'Waiting for derivatives snapshot'}</small></div>
              <div className="di-source-item"><span className="di-source-dot binance" />Binance Futures <small>{derivativesMetrics.sourceLabel.toLowerCase().includes('binance') ? 'Active primary source' : 'Not used as an independent comparison feed'}</small></div>
              <div className="di-source-item"><span className="di-source-dot bybit" />Bybit <small>Comparison feed not connected</small></div>
            </div>
          </section>

          <section className="di-chart-card">
            <div className="di-chart-toolbar">
              <div className="di-chart-tabs" role="tablist" aria-label="Derivatives chart metric">
                {chartTabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={derivativesChartMetric === tab.id}
                    className={derivativesChartMetric === tab.id ? 'active' : ''}
                    onClick={() => setDerivativesChartMetric(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              {derivativesChartMetric === 'PRICE' && (
                <div className="di-chart-mode">
                  {(['LINE', 'AREA'] as ChartDisplayMode[]).map((mode) => (
                    <button key={mode} type="button" className={chartMode === mode ? 'active' : ''} onClick={() => setChartMode(mode)}>{mode}</button>
                  ))}
                  <span>{timeframe}</span>
                </div>
              )}
            </div>
            <div className="di-chart-heading">
              <div>
                <h3>{chartTabs.find((tab) => tab.id === derivativesChartMetric)?.label}</h3>
                <p>{chartMetricAvailable ? `${instrument} · current mark ${typeof markPrice === 'number' ? `$${markPrice.toFixed(1)}` : 'N/A'}` : 'Historical time-series is not currently included in the connected live snapshot.'}</p>
              </div>
              <span className="di-live-label">{chartMetricAvailable ? (candles.length ? 'LIVE PRICE SERIES' : 'WAITING FOR PRICE DATA') : derivativesChartMetric === 'VOLUME' ? (recentVolumeTrades.length ? 'LIVE TRADE VOLUME' : 'WAITING FOR TRADES') : derivativesChartMetric === 'LIQUIDATION' ? (observedLiquidationZones.length ? 'LIVE ESTIMATED CLUSTERS' : 'WAITING FOR CLUSTERS') : (observedMetricSeries.length > 1 ? 'LIVE OBSERVED SESSION SERIES' : 'LIVE SNAPSHOT · COLLECTING HISTORY')}</span>
            </div>
            <div className="di-chart-content">
              {chartMetricAvailable ? (
                <ErrorBoundary fallbackTitle="Derivatives Chart Error">
                  <MemoPriceChart
                    candles={candles}
                    timeframe={timeframe}
                    showMarketStructure={showMarketStructure}
                    liquidationZones={liquidationZones}
                    liquidationMarkers={liquidationMarkers}
                  />
                </ErrorBoundary>
              ) : derivativesChartMetric === 'VOLUME' ? (
                <div className="di-live-chart">
                  {recentVolumeTrades.length ? (
                    <>
                      <div className="di-live-chart-summary"><span>LAST {recentVolumeTrades.length} OBSERVED TRADES</span><strong>{formatNumber(recentVolumeTrades.reduce((sum, trade) => sum + trade.quantity, 0), 4)} {instrumentBase}</strong></div>
                      <svg className="di-volume-svg" viewBox="0 0 1000 230" preserveAspectRatio="none" role="img" aria-label="Volume by recent observed trade">
                        {[45, 100, 155, 210].map((y) => <line key={y} x1="0" x2="1000" y1={y} y2={y} stroke="rgba(143,163,189,.16)" strokeDasharray="4 5" />)}
                        {recentVolumeTrades.map((trade, index) => {
                          const slot = 1000 / recentVolumeTrades.length;
                          const barHeight = maxTradeQuantity > 0 ? Math.max(2, (trade.quantity / maxTradeQuantity) * 184) : 2;
                          const isBuy = /buy|bid|long/i.test(trade.side);
                          return <rect key={`${trade.timestamp}-${index}`} x={index * slot + slot * .18} y={210 - barHeight} width={Math.max(2, slot * .62)} height={barHeight} rx="2" fill={isBuy ? '#18b889' : '#f05262'} opacity=".9"><title>{`${trade.side} · ${trade.quantity} ${instrumentBase} · ${trade.price}`}</title></rect>;
                        })}
                      </svg>
                      <div className="di-chart-legend"><span><i className="buy"/> Buy-side trades</span><span><i className="sell"/> Sell-side trades</span><small>Trade sizes from the live tape; not exchange candle volume.</small></div>
                    </>
                  ) : <div className="di-chart-empty">Waiting for live trade messages to build the volume histogram.</div>}
                </div>
              ) : derivativesChartMetric === 'LIQUIDATION' ? (
                <div className="di-live-chart">
                  <div className="di-live-chart-summary"><span>ESTIMATED LIQUIDATION CLUSTERS</span><strong>{observedLiquidationZones.length} zones</strong></div>
                  {observedLiquidationZones.length ? (
                    <div className="di-zone-chart">
                      {observedLiquidationZones.slice(-18).reverse().map((zone, index) => {
                        const isLong = String(zone.side).toUpperCase() === 'LONG';
                        const width = Math.max(3, Math.min(100, zone.intensity));
                        return <div className="di-zone-row" key={`${zone.side}-${zone.price}-${index}`}><span>{isLong ? 'LONG' : 'SHORT'}</span><div className="di-zone-track"><i className={isLong ? 'long' : 'short'} style={{ width: `${width}%` }}/></div><strong>{zone.price.toFixed(1)}</strong><small>{zone.intensity.toFixed(1)}%</small></div>;
                      })}
                    </div>
                  ) : <div className="di-chart-empty">No estimated liquidation clusters are currently available from the feed.</div>}
                  <div className="di-chart-legend"><span><i className="buy"/> Long liquidation exposure</span><span><i className="sell"/> Short liquidation exposure</span><small>Current estimated price clusters; not historical executed liquidations.</small></div>
                </div>
              ) : derivativesChartMetric === 'FUNDING' || derivativesChartMetric === 'OPEN_INTEREST' ? (
                <div className="di-observed-series-workspace">
                  <div className="di-live-chart-summary">
                    <span>{derivativesChartMetric === 'FUNDING' ? 'OBSERVED FUNDING-RATE SAMPLES' : 'OBSERVED OPEN-INTEREST SAMPLES'}</span>
                    <strong>{observedMetricSeries.length} samples · session only</strong>
                  </div>
                  {observedMetricSeries.length > 1 ? (
                    <svg className="di-observed-series-svg" viewBox="0 0 1000 220" preserveAspectRatio="none" role="img" aria-label={`${chartTabs.find((tab) => tab.id === derivativesChartMetric)?.label} observed live session series`}>
                      {[39, 87, 135, 183].map((y) => <line key={y} x1="0" x2="1000" y1={y} y2={y} stroke="rgba(143,163,189,.16)" strokeDasharray="4 5" />)}
                      <path d={seriesPath} fill="none" stroke={derivativesChartMetric === 'FUNDING' ? '#38bdf8' : '#18b889'} strokeWidth="3" strokeLinejoin="round" strokeLinecap="round" />
                      {seriesPoints.map((point, index) => <circle key={`${observedMetricSeries[index].timestamp}-${index}`} cx={point.x} cy={point.y} r="3" fill={derivativesChartMetric === 'FUNDING' ? '#38bdf8' : '#18b889'} />)}
                    </svg>
                  ) : (
                    <div className="di-observed-series-empty">
                      <strong>{chartSnapshot?.value ?? 'N/A'}</strong>
                      <span>{chartSnapshot?.label} · {chartSnapshot?.detail}</span>
                      <small>Collecting actual feed snapshots. A trend line will appear after the next distinct samples arrive.</small>
                    </div>
                  )}
                  <div className="di-chart-legend"><span><i className={derivativesChartMetric === 'FUNDING' ? 'series-funding' : 'buy'} /> Actual feed samples</span><small>Session history starts when this dashboard is open; no synthetic or backfilled points.</small></div>
                </div>
              ) : (
                <div className="di-snapshot-workspace">
                  <div className="di-snapshot-panel">
                    <span className="di-snapshot-eyebrow">LATEST AVAILABLE FEED VALUE</span>
                    <strong className="di-snapshot-value">{chartSnapshot?.value ?? 'N/A'}</strong>
                    <span className="di-snapshot-label">{chartSnapshot?.label}</span>
                    <small>{chartSnapshot?.detail}</small>
                  </div>
                  <div className="di-snapshot-side">
                    <div><span>Funding Rate</span><strong>{liveMetric(derivativesMetrics.fundingRate, 4, '%')}</strong></div>
                    <div><span>Open Interest</span><strong>{liveMetric(derivativesMetrics.openInterest, 0)}</strong></div>
                    <div><span>OI Change</span><strong className={(derivativesMetrics.oiChangePct ?? 0) >= 0 ? 'positive' : 'negative'}>{formatSigned(derivativesMetrics.oiChangePct, 2, '%')}</strong></div>
                    <p>Liquidation exposure is an estimate from the connected engine, not a historical exchange-reported liquidation series.</p>
                  </div>
                </div>
              )}
            </div>
          </section>

          <section className="di-bottom-context">
            <div className="di-context-item"><span>MARK PRICE</span><strong>{typeof markPrice === 'number' ? `$${markPrice.toFixed(1)}` : 'N/A'}</strong></div>
            <div className="di-context-item"><span>CVD</span><strong>{cvdData ? formatSigned(cvdData.cvd, 0) : 'N/A'}</strong></div>
            <div className="di-context-item"><span>1M DELTA</span><strong>{cvdData ? formatSigned(cvdData.delta_1m ?? cvdData.delta, 0) : 'N/A'}</strong></div>
            <div className="di-context-item"><span>DOM IMBALANCE</span><strong>{domData ? formatSigned(domData.imbalance, 3) : 'N/A'}</strong></div>
            <div className="di-context-item"><span>POSITIONING READ</span><strong>{positioningNote}</strong></div>
          </section>
        </div>
      );
    }

    if (activeSection === 'liquidation-intel') {
      const liquidationReady = liquidationData?.status === 'ok';
      const validMidPrice =
        typeof currentMidPrice === 'number' &&
        Number.isFinite(currentMidPrice) &&
        currentMidPrice > 0
          ? currentMidPrice
          : typeof liquidationData?.mid_price === 'number' &&
              Number.isFinite(liquidationData.mid_price) &&
              liquidationData.mid_price > 0
            ? liquidationData.mid_price
            : null;
      const longPressure =
        liquidationReady && typeof liquidationData.long_liq_pressure === 'number' && Number.isFinite(liquidationData.long_liq_pressure)
          ? Math.max(0, Math.min(100, liquidationData.long_liq_pressure))
          : null;
      const shortPressure =
        liquidationReady && typeof liquidationData.short_liq_pressure === 'number' && Number.isFinite(liquidationData.short_liq_pressure)
          ? Math.max(0, Math.min(100, liquidationData.short_liq_pressure))
          : null;
      const estimated24h =
        typeof liquidationData?.estimated_liquidation_24h_usd === 'number' && Number.isFinite(liquidationData.estimated_liquidation_24h_usd)
          ? liquidationData.estimated_liquidation_24h_usd
          : null;
      const exposureWindows = liquidationData?.estimated_exposure_windows;
      const exposureWindowRows = (['1h', '4h', '12h', '24h'] as const).map((windowLabel) => {
        const sample = exposureWindows?.[windowLabel];
        const average = sample?.average_estimated_exposure_usd ?? null;
        const latest = sample?.latest_estimated_exposure_usd ?? null;
        const sampleCount = sample?.sample_count ?? 0;
        const observedSeconds = sample?.observed_span_seconds ?? 0;
        const available = sample?.status === 'ok' && typeof average === 'number' && Number.isFinite(average);
        return {
          label: windowLabel,
          average,
          latest,
          sampleCount,
          observedSeconds,
          available,
        };
      });
      const eventTotalsMessage = liquidationData?.liquidation_event_totals?.message
        ?? 'Exchange-confirmed liquidation event data is not connected.';
      const zoneRows = (liquidationData?.zones ?? [])
        .filter((zone) => Number.isFinite(zone.price) && zone.price > 0)
        .map((zone, index) => {
          const rawIntensity = typeof zone.intensity === 'number' && Number.isFinite(zone.intensity) ? zone.intensity : null;
          const intensityPct = rawIntensity === null ? null : Math.max(0, Math.min(100, rawIntensity <= 1 ? rawIntensity * 100 : rawIntensity));
          const distance = typeof zone.distance_pct === 'number' && Number.isFinite(zone.distance_pct)
            ? zone.distance_pct
            : validMidPrice !== null ? ((zone.price - validMidPrice) / validMidPrice) * 100 : null;
          return { ...zone, index, intensityPct, distancePct: distance };
        });
      const shortZones = zoneRows.filter((zone) => zone.side === 'SHORT').sort((a, b) => a.price - b.price);
      const longZones = zoneRows.filter((zone) => zone.side !== 'SHORT').sort((a, b) => b.price - a.price);
      const formatPrice = (value: number | null) => typeof value !== 'number' || !Number.isFinite(value) ? 'N/A' : value.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 2 });
      const formatUsd = (value: number | null) => typeof value !== 'number' || !Number.isFinite(value) ? 'N/A' : `$${value.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
      const sectionTitleStyle: CSSProperties = {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px',
        paddingBottom: '10px', marginBottom: '12px', borderBottom: '1px solid var(--border-color)',
        color: 'var(--text-muted)', fontSize: '.7rem', fontWeight: 800, letterSpacing: '.09em', textTransform: 'uppercase',
      };
      const renderPressure = (label: string, value: number | null, side: 'LONG' | 'SHORT') => {
        const color = side === 'LONG' ? 'var(--color-sell)' : 'var(--color-buy)';
        return (
          <div className="liquidation-pressure-meter" key={side}>
            <div className="liquidation-pressure-label">
              <span>{label}</span>
              <strong style={{ color }}>{value === null ? 'N/A' : `${value.toFixed(1)}%`}</strong>
            </div>
            <div className="liquidation-pressure-track">
              <div style={{ width: `${value ?? 0}%`, background: color }} />
            </div>
            <small>{value === null ? 'Waiting for a valid estimate' : 'Modelled exposure pressure · not executed liquidation volume'}</small>
          </div>
        );
      };
      const renderCluster = (zone: (typeof zoneRows)[number]) => {
        const isShort = zone.side === 'SHORT';
        const color = isShort ? 'var(--color-buy)' : 'var(--color-sell)';
        const distanceText = zone.distancePct === null ? 'Distance N/A' : `${zone.distancePct > 0 ? '+' : ''}${zone.distancePct.toFixed(2)}% from spot`;
        return (
          <div key={`${zone.side}-${zone.price}-${zone.index}`} style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) auto', gap: '7px 12px', alignItems: 'center', padding: '10px 11px', borderRadius: '7px', background: 'rgba(4,10,18,.58)', border: '1px solid rgba(132,148,173,.13)', borderLeft: `3px solid ${color}` }}>
            <div style={{ minWidth: 0, display: 'grid', gap: '3px' }}>
              <strong style={{ color: 'var(--text-main)', fontSize: '.74rem' }}>{zone.label || `${zone.side === 'SHORT' ? 'Short' : 'Long'} liquidation cluster`}</strong>
              <small style={{ color: 'var(--text-dim)', fontSize: '.62rem' }}>{distanceText}{typeof zone.leverage === 'number' && Number.isFinite(zone.leverage) ? ` · ${zone.leverage}x leverage` : ''}</small>
            </div>
            <strong style={{ color, fontFamily: 'var(--font-mono)', fontSize: '.8rem', whiteSpace: 'nowrap' }}>${formatPrice(zone.price)}</strong>
            <div style={{ gridColumn: '1 / -1', height: '4px', borderRadius: '99px', background: 'rgba(125,143,168,.12)', overflow: 'hidden' }}>
              <div style={{ width: `${zone.intensityPct ?? 0}%`, height: '100%', background: color, borderRadius: '99px' }} />
            </div>
          </div>
        );
      };

      return (
        <div className="section-view liquidation-intelligence-view">
          <div className="section-heading-row">
            <div className="section-heading-copy">
              <div className="section-heading-line">
                <h2>Liquidation Intelligence</h2>
                <span className="section-heading-dash" aria-hidden="true">—</span>
                <span className="kpi-label">{instrumentBase} DERIVATIVES · LIQUIDATION MONITOR</span>
              </div>
              <p>Actual liquidation events, modelled leverage exposure and liquidity context</p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '7px', padding: '6px 10px', border: '1px solid var(--border-color)', borderRadius: '99px', color: liquidationReady ? 'var(--color-buy)' : 'var(--text-muted)', fontSize: '.62rem', fontFamily: 'var(--font-mono)', fontWeight: 800 }}>
              <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: liquidationReady ? 'var(--color-buy)' : 'var(--text-dim)' }} />
              {liquidationReady ? 'ESTIMATION FEED LIVE' : 'ESTIMATION FEED WAITING'}
            </div>
          </div>

          <div className="liquidation-kpi-grid">
            {[
              { label: `Current ${instrumentBase} Reference`, value: validMidPrice === null ? 'N/A' : `$${formatPrice(validMidPrice)}`, detail: 'Live mid / mark reference', tone: 'var(--text-main)' },
              { label: 'Estimated 24h Exposure', value: formatUsd(estimated24h), detail: 'Model estimate · not verified executions', tone: 'var(--text-main)' },
              { label: 'Long Exposure Zones', value: String(longZones.length), detail: 'Below-spot liquidation risk', tone: 'var(--color-sell)' },
              { label: 'Short Exposure Zones', value: String(shortZones.length), detail: 'Above-spot liquidation risk', tone: 'var(--color-buy)' },
            ].map((item) => (
              <div key={item.label} className="liquidation-kpi-card">
                <div style={{ color: 'var(--text-muted)', fontSize: '.65rem', fontWeight: 800, letterSpacing: '.07em', textTransform: 'uppercase' }}>{item.label}</div>
                <div style={{ marginTop: '8px', color: item.tone, fontFamily: 'var(--font-mono)', fontSize: '1.15rem', fontWeight: 800 }}>{item.value}</div>
                <div style={{ marginTop: '5px', color: 'var(--text-dim)', fontSize: '.62rem' }}>{item.detail}</div>
              </div>
            ))}
          </div>

          <div className="liquidation-insight-grid">
            <section className="liquidation-insight-card liquidation-pressure-card">
              <div className="liquidation-insight-heading">
                <span>LONG / SHORT LIQUIDATION PRESSURE</span>
                <span>MODEL ESTIMATE</span>
              </div>
              <div className="liquidation-pressure-grid">
                {renderPressure('Long liquidation pressure · below spot', longPressure, 'LONG')}
                {renderPressure('Short liquidation pressure · above spot', shortPressure, 'SHORT')}
              </div>
              <p className="liquidation-pressure-note">Pressure values describe the liquidation engine's estimated exposure distribution. They are not counts or USD totals of executed liquidations.</p>
            </section>
            <section className="liquidation-insight-card liquidation-exposure-card">
              <div className="liquidation-insight-heading">
                <span>ESTIMATED EXPOSURE SUMMARY</span>
                <span className={liquidationReady ? 'is-live' : ''}>{liquidationReady ? 'ENGINE READY' : 'NO LIVE ESTIMATE'}</span>
              </div>
              <div className="liquidation-exposure-metrics">
                <div><span>Latest 24h exposure snapshot</span><strong>{formatUsd(estimated24h)}</strong></div>
                <div><span>Total price zones</span><strong>{zoneRows.length}</strong></div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(125px,1fr))', gap: '8px', marginTop: '11px' }}>
                {exposureWindowRows.map((item) => (
                  <div key={item.label} style={{ minWidth: 0, padding: '10px', borderRadius: '7px', border: '1px solid var(--border-color)', background: 'rgba(3,9,17,.48)' }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: '.62rem', fontWeight: 800 }}>{item.label} AVG. EXPOSURE</span>
                    <strong style={{ display: 'block', marginTop: '6px', color: item.available ? 'var(--text-main)' : 'var(--text-dim)', fontFamily: 'var(--font-mono)', fontSize: '.95rem' }}>{item.available ? formatUsd(item.average) : 'Warming up'}</strong>
                    <small style={{ display: 'block', marginTop: '5px', color: 'var(--text-dim)', fontSize: '.58rem', lineHeight: 1.45 }}>{item.sampleCount.toLocaleString()} samples · {Math.floor(item.observedSeconds / 60)}m observed</small>
                    <small style={{ display: 'block', marginTop: '3px', color: 'var(--text-dim)', fontSize: '.57rem' }}>Latest: {formatUsd(item.latest)}</small>
                  </div>
                ))}
              </div>
              <p className="liquidation-pressure-note">Rolling averages of model-generated exposure snapshots — not executed liquidation volume. Each window warms up from the time the engine starts; history is currently in memory only.</p>
            </section>
          </div>

          <div className="liquidation-market-grid">
            <section className="liquidation-market-card liquidation-heatmap-card">
              <div style={sectionTitleStyle}><span>Liquidation Heatmap &amp; Market Liquidity</span><span style={{ fontFamily: 'var(--font-mono)', fontSize: '.6rem' }}>{heatmapBuckets.length.toLocaleString()} depth buckets</span></div>
              <div className="liquidation-heatmap-canvas">
                <div className="liquidation-heatmap-canvas-inner">
                  <ErrorBoundary fallbackTitle="Liquidation Heatmap Error">
                    <MemoHeatmapCanvas buckets={heatmapBuckets} currentMidPrice={currentMidPrice} liquidationZones={liquidationZones} />
                  </ErrorBoundary>
                </div>
              </div>
              <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', paddingTop: '10px', borderTop: '1px solid var(--border-color)', color: 'var(--text-muted)', fontSize: '.62rem' }}>
                <span><i style={{ display: 'inline-block', width: '8px', height: '8px', borderRadius: '50%', background: 'var(--color-buy)', marginRight: '5px' }} />Bid liquidity / short exposure</span>
                <span><i style={{ display: 'inline-block', width: '8px', height: '8px', borderRadius: '50%', background: 'var(--color-sell)', marginRight: '5px' }} />Ask liquidity / long exposure</span>
                <span>Resting order-book liquidity and trade activity are context, not liquidation events.</span>
              </div>
            </section>

            <section className="liquidation-market-card liquidation-cluster-card">
              <div style={sectionTitleStyle}><span>Liquidation Price Clusters</span><span style={{ fontFamily: 'var(--font-mono)', fontSize: '.6rem' }}>{zoneRows.length} ZONES</span></div>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', padding: '8px 10px', borderRadius: '6px', background: 'rgba(3,9,17,.5)', marginBottom: '10px' }}>
                <span style={{ color: 'var(--text-muted)', fontSize: '.66rem' }}>Current spot reference</span><strong style={{ color: 'var(--text-main)', fontFamily: 'var(--font-mono)', fontSize: '.75rem' }}>{validMidPrice === null ? 'N/A' : `$${formatPrice(validMidPrice)}`}</strong>
              </div>
              <div style={{ flex: 1, overflowY: 'auto', display: 'grid', alignContent: 'start', gap: '7px', paddingRight: '2px' }}>
                {zoneRows.length === 0 ? <div className="empty-state">Waiting for valid liquidation-engine zones. No exposure levels are fabricated.</div> : <>
                  {shortZones.length > 0 && <><div style={{ color: 'var(--color-buy)', fontSize: '.62rem', fontWeight: 800, letterSpacing: '.06em', margin: '3px 0' }}>ABOVE SPOT · SHORT LIQUIDATION EXPOSURE</div>{shortZones.map(renderCluster)}</>}
                  {longZones.length > 0 && <><div style={{ color: 'var(--color-sell)', fontSize: '.62rem', fontWeight: 800, letterSpacing: '.06em', margin: '8px 0 3px' }}>BELOW SPOT · LONG LIQUIDATION EXPOSURE</div>{longZones.map(renderCluster)}</>}
                </>}
              </div>
            </section>
          </div>

          <section className="liquidation-events-card">
            <div style={sectionTitleStyle}><span>Actual Liquidation Events</span><span style={{ color: 'var(--text-dim)', fontSize: '.58rem' }}>EXCHANGE-CONFIRMED FEED NOT CONNECTED</span></div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', gap: '10px', marginBottom: '11px' }}>
              {['Time', 'Exchange', 'Side', 'Executed Price', 'Executed Size'].map((heading) => <div key={heading} style={{ color: 'var(--text-dim)', fontSize: '.62rem', fontWeight: 800, letterSpacing: '.06em', textTransform: 'uppercase', padding: '0 8px' }}>{heading}</div>)}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '76px', padding: '14px', borderRadius: '7px', border: '1px dashed var(--border-color)', background: 'rgba(3,9,17,.38)', textAlign: 'center', color: 'var(--text-muted)', fontSize: '.7rem', lineHeight: 1.55 }}>
              {eventTotalsMessage} Estimated zones, rolling exposure snapshots, order-book liquidity and trade bubbles are not substituted for executed liquidation records.
            </div>
          </section>
        </div>
      );
    }

    if (activeSection === 'squeeze-detection') {
      const longSqueeze = squeezeSummaries.find((item) => item.side === 'LONG_SQUEEZE')!;
      const shortSqueeze = squeezeSummaries.find((item) => item.side === 'SHORT_SQUEEZE')!;
      const squeezePrice = (value: number | null | undefined) => value == null || !Number.isFinite(value) ? 'N/A' : value.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 2 });
      const squeezeUsd = (value: number | null | undefined) => value == null || !Number.isFinite(value) ? 'N/A' : `$${value.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
      const longPressure = typeof liquidationData?.long_liq_pressure === 'number'
        ? Math.max(0, Math.min(100, liquidationData.long_liq_pressure)) : null;
      const shortPressure = typeof liquidationData?.short_liq_pressure === 'number'
        ? Math.max(0, Math.min(100, liquidationData.short_liq_pressure)) : null;
      const deltaNow = cvdData?.delta_1m ?? cvdData?.delta ?? null;
      const cvdNow = cvdData?.cvd ?? null;
      const oiNow = derivativesMetrics.openInterest;
      const fundingNow = derivativesMetrics.fundingRate;
      const history = derivativesHistory.slice(-120);
      const historyHasOI = history.filter((point) => typeof point.openInterest === 'number').length > 1;
      const historyHasFunding = history.filter((point) => typeof point.fundingRate === 'number').length > 1;
      const metricRange = (values: Array<number | null>) => {
        const valid = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
        if (valid.length < 2) return null;
        const min = Math.min(...valid);
        const max = Math.max(...valid);
        return { min, max: max === min ? min + 1 : max };
      };
      const renderHistoryLine = (values: Array<number | null>, stroke: string, label: string) => {
        const range = metricRange(values);
        if (!range) return <div className="sq-empty-chart">Collecting historical feed samples — no synthetic series is drawn.</div>;
        const points = values.map((value, index) => {
          if (value === null || !Number.isFinite(value)) return null;
          const x = 12 + (index / Math.max(1, values.length - 1)) * 976;
          const y = 112 - ((value - range.min) / (range.max - range.min)) * 94;
          return `${x.toFixed(1)},${y.toFixed(1)}`;
        }).filter((point): point is string => point !== null);
        return (
          <svg className="sq-history-svg" viewBox="0 0 1000 130" preserveAspectRatio="none" role="img" aria-label={`${label} observed historical values`}>
            {[20, 50, 80, 110].map((y) => <line key={y} x1="0" x2="1000" y1={y} y2={y} stroke="rgba(143,163,189,.14)" strokeDasharray="4 6" />)}
            {points.length > 1 && <polyline points={points.join(' ')} fill="none" stroke={stroke} strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />}
            {points.length > 0 && <circle cx={Number(points[points.length - 1].split(',')[0])} cy={Number(points[points.length - 1].split(',')[1])} r="4" fill={stroke} />}
          </svg>
        );
      };
      const longAligned = longSqueeze.checklist.filter((check) => check.met).length;
      const shortAligned = shortSqueeze.checklist.filter((check) => check.met).length;
      const squeezeState = (item: EnhancedSqueezeSummary) => {
        if (!item.dataReady) return 'INSUFFICIENT DATA';
        if (item.score >= 100) return 'SETUP';
        if (item.score >= 67) return 'WATCH';
        return 'NEUTRAL';
      };

      return (
        <div className="sq-page">
          <style>{`
            /* Balance the Squeeze Detection viewport: taller market charts, no trailing page gap. */
            .sq-page {
              min-height: 0;
              height: auto;
              padding-bottom: 0 !important;
              margin-bottom: 0 !important;
            }
            .sq-page > :last-child { margin-bottom: 0 !important; }
            .sq-page .sq-bias-strip {
              min-height: 42px;
              padding: 9px 12px;
              gap: 8px;
              justify-content: center;
            }
            /* Match every horizontal indicator to the 2.5px OI/funding history stroke. */
            .sq-page .sq-bias-track,
            .sq-page .sq-score-track,
            .sq-page .sq-pressure-track {
              height: 2.5px !important;
              min-height: 2.5px !important;
              border-radius: 3px;
            }
            .sq-page .sq-bias-track span,
            .sq-page .sq-bias-track i,
            .sq-page .sq-score-track span,
            .sq-page .sq-pressure-track span {
              height: 100%;
              min-height: 0;
              border-radius: 3px;
            }
            .sq-page .sq-metric {
              min-height: 62px;
              padding: 9px 11px;
              gap: 5px;
              justify-content: center;
            }
            .sq-page .sq-chart-grid { align-items: stretch; }
            .sq-page .sq-chart-panel {
              min-height: 210px;
              display: flex;
              flex-direction: column;
            }
            .sq-page .sq-price-panel { min-height: 210px; }
            .sq-page .sq-price-chart {
              height: 165px;
              min-height: 165px;
              flex: 1 1 auto;
            }
            .sq-page .sq-price-chart > div { height: 100%; min-height: 0; }
            .sq-page .sq-history-svg {
              height: 155px;
              min-height: 145px;
              flex: 1 1 auto;
            }
            .sq-page .sq-empty-chart {
              height: 155px;
              min-height: 145px;
            }
            .sq-page .sq-monitor {
              background: transparent !important;
              box-shadow: none !important;
              border-color: transparent !important;
              padding: 0 !important;
              gap: 7px;
            }
            .sq-page .sq-monitor > .panel-header {
              background: transparent !important;
              border-bottom: 1px solid var(--border-color);
              padding: 0 0 7px !important;
            }
            .sq-page .sq-monitor .sq-pressure-panel {
              background: transparent !important;
              border: 0 !important;
              padding: 3px 0 5px !important;
              border-radius: 0 !important;
            }
            .sq-page .sq-monitor { padding: 10px; gap: 7px; }
            .sq-page .sq-monitor .panel-header { padding-bottom: 6px; }
            .sq-page .sq-checks {
              display: grid;
              grid-template-columns: repeat(3, minmax(0, 1fr));
              align-items: stretch;
              gap: 5px;
            }
            .sq-page .sq-checks > span {
              grid-column: 1 / -1;
              margin-bottom: 0;
            }
            .sq-page .sq-check {
              min-width: 0;
              align-items: center;
              padding: 5px 6px;
              gap: 4px;
              font-size: .59rem;
              line-height: 1.25;
              overflow-wrap: anywhere;
            }
            .sq-page .sq-check b { flex: 0 0 11px; }
            .sq-page .sq-monitor-context { padding: 7px 8px; }
            .sq-page .sq-monitor-context>span,
            .sq-page .sq-checks>span { margin-bottom: 3px; }
            @media (max-width: 1100px) {
              .sq-page .sq-chart-panel,
              .sq-page .sq-price-panel { min-height: 190px; }
              .sq-page .sq-price-chart { height: 145px; min-height: 145px; }
              .sq-page .sq-history-svg { height: 135px; min-height: 125px; }
              .sq-page .sq-checks { grid-template-columns: repeat(3, minmax(0, 1fr)); }
            }
            @media (max-width: 720px) {
              .sq-page .sq-bias-strip { min-height: 40px; padding: 8px; }
              .sq-page .sq-metric { min-height: 58px; }
              .sq-page .sq-checks { grid-template-columns: 1fr; }
            }
          `}</style>
          <section className="sq-bias-strip panel">
            <div className="sq-bias-heading">
              <span>ORDER-BOOK &amp; TAKER FLOW BIAS</span>
              <strong>
                <b>{flowBiasBuyPct === null ? '—' : `${flowBiasBuyPct.toFixed(1)}%`} BID</b>
                <i> / </i>
                <em>{flowBiasBuyPct === null ? '—' : `${(100 - flowBiasBuyPct).toFixed(1)}%`} ASK</em>
              </strong>
            </div>
            <div className="sq-bias-track">
              <span style={{ width: `${flowBiasBuyPct ?? 50}%` }} />
              <i style={{ width: `${flowBiasBuyPct === null ? 50 : 100 - flowBiasBuyPct}%` }} />
            </div>
          </section>

          <div className="sq-metric-grid">
            <div className="panel sq-metric"><span>{instrumentBase} MARK PRICE</span><strong>{typeof currentMidPrice === 'number' ? `$${squeezePrice(currentMidPrice)}` : 'N/A'}</strong><small>Live market reference</small></div>
            <div className="panel sq-metric"><span>OPEN INTEREST</span><strong>{typeof oiNow === 'number' ? formatNumber(oiNow, 0) : 'N/A'}</strong><small>{typeof derivativesMetrics.oiChangePct === 'number' ? `${formatSigned(derivativesMetrics.oiChangePct, 2, '%')} change` : 'Change unavailable'}</small></div>
            <div className="panel sq-metric"><span>FUNDING RATE</span><strong className={typeof fundingNow === 'number' ? (fundingNow >= 0 ? 'positive' : 'negative') : ''}>{typeof fundingNow === 'number' ? formatSigned(fundingNow, 4, '%') : 'N/A'}</strong><small>Perpetual-market snapshot</small></div>
            <div className="panel sq-metric"><span>1M DELTA</span><strong className={typeof deltaNow === 'number' ? (deltaNow >= 0 ? 'positive' : 'negative') : ''}>{typeof deltaNow === 'number' ? formatSigned(deltaNow, 2) : 'N/A'}</strong><small>{typeof cvdNow === 'number' ? `CVD ${formatSigned(cvdNow, 2)}` : 'CVD unavailable'}</small></div>
            <div className="panel sq-metric"><span>EST. 24H LIQUIDATION EXPOSURE</span><strong>{typeof liquidationData?.estimated_liquidation_24h_usd === 'number' ? squeezeUsd(liquidationData.estimated_liquidation_24h_usd) : 'N/A'}</strong><small>Modelled exposure, not executed volume</small></div>
          </div>

          <div className="sq-chart-grid">
            <section className="panel sq-chart-panel sq-price-panel">
              <div className="panel-header"><span>{instrumentBase} PRICE &amp; MARKET STRUCTURE</span><span>LIVE CANDLES</span></div>
              <div className="sq-price-chart">
                <ErrorBoundary fallbackTitle="Squeeze Price Chart Error">
                  <MemoPriceChart candles={candles} timeframe={timeframe} showMarketStructure={showMarketStructure} liquidationZones={liquidationZones} liquidationMarkers={liquidationMarkers} />
                </ErrorBoundary>
              </div>
            </section>
            <section className="panel sq-chart-panel">
              <div className="panel-header"><span>OPEN INTEREST · OBSERVED HISTORY</span><span>{historyHasOI ? `${history.filter((point) => point.openInterest !== null).length} SAMPLES` : 'LIVE SNAPSHOT'}</span></div>
              {renderHistoryLine(history.map((point) => point.openInterest), '#27c89a', 'Open interest')}
              <div className="sq-chart-foot">
                <span>Latest OI</span><strong>{typeof oiNow === 'number' ? formatNumber(oiNow, 0) : 'N/A'}</strong>
              </div>
            </section>
            <section className="panel sq-chart-panel">
              <div className="panel-header"><span>FUNDING RATE · OBSERVED HISTORY</span><span>{historyHasFunding ? `${history.filter((point) => point.fundingRate !== null).length} SAMPLES` : 'LIVE SNAPSHOT'}</span></div>
              {renderHistoryLine(history.map((point) => point.fundingRate), '#e4b64c', 'Funding rate')}
              <div className="sq-chart-foot">
                <span>Latest funding</span><strong className={typeof fundingNow === 'number' ? (fundingNow >= 0 ? 'positive' : 'negative') : ''}>{typeof fundingNow === 'number' ? formatSigned(fundingNow, 4, '%') : 'N/A'}</strong>
              </div>
            </section>
          </div>

          <div className="sq-monitor-grid">
            {[longSqueeze, shortSqueeze].map((item) => {
              const isShort = item.side === 'SHORT_SQUEEZE';
              const aligned = isShort ? shortAligned : longAligned;
              const accent = isShort ? 'var(--color-buy)' : 'var(--color-sell)';
              const state = squeezeState(item);
              return (
                <section key={item.side} className={`panel sq-monitor ${isShort ? 'short' : 'long'}`}>
                  <div className="panel-header">
                    <span>{isShort ? 'SHORT SQUEEZE MONITOR' : 'LONG SQUEEZE MONITOR'}</span>
                    <strong style={{ color: item.dataReady ? accent : 'var(--text-muted)' }}>{state} · {item.dataReady ? `${item.score}/100` : '—'}</strong>
                  </div>
                  <div className="sq-score-row">
                    <div className="sq-score-track"><span style={{ width: `${item.score}%`, background: accent }} /></div>
                    <b>{item.dataReady ? `${aligned}/3` : '—'}</b>
                  </div>
                  <div className="sq-monitor-context sq-pressure-panel">
                    <div className="panel-header">
                      <span>{isShort ? 'SHORT LIQUIDATION PRESSURE · ABOVE SPOT' : 'LONG LIQUIDATION PRESSURE · BELOW SPOT'}</span>
                      <strong className={isShort ? 'positive' : 'negative'}>
                        {isShort
                          ? (shortPressure === null ? 'N/A' : `${shortPressure.toFixed(1)}%`)
                          : (longPressure === null ? 'N/A' : `${longPressure.toFixed(1)}%`)}
                      </strong>
                    </div>
                    <div className="sq-pressure-track">
                      <span
                        className={isShort ? 'short' : 'long'}
                        style={{ width: `${(isShort ? shortPressure : longPressure) ?? 0}%` }}
                      />
                    </div>
                    <small>
                      {isShort
                        ? 'Estimated short-side liquidation exposure from the connected model'
                        : 'Estimated long-side liquidation exposure from the connected model'}
                    </small>
                  </div>
                  <div className="sq-monitor-context">
                    <span>POSITIONING CONTEXT</span>
                    <p>{item.dataReady ? item.positioning : 'Waiting for valid synchronized order-book, order-flow and liquidation-pressure inputs.'}</p>
                  </div>
                  <div className="sq-monitor-context">
                    <span>INVALIDATION RULE</span>
                    <p>{item.invalidationCondition}</p>
                  </div>
                  <div className="sq-checks">
                    <span>PRELIMINARY CONFLUENCE CHECKS — NOT A PROBABILITY</span>
                    {item.checklist.map((check) => (
                      <div className={`sq-check ${check.met ? 'met' : ''}`} key={check.label}>
                        <b>{check.met ? '✓' : '·'}</b><span>{check.label}</span>
                      </div>
                    ))}
                  </div>
                  <div className="sq-threshold-note">Neutral: 0–1 checks · Watch: 2 checks · Setup: 3 checks. All checks require valid live inputs.</div>
                </section>
              );
            })}
          </div>
          <div className="sq-disclaimer">Squeeze scores are evidence-confluence counts, not probabilities or trade recommendations. Historical indicator charts display only samples received from the connected feed; missing history is not interpolated.</div>
        </div>
      );
    }

    if (activeSection === 'ai-intelligence') {
      const snap = aiReport?.telemetry_snapshot;
      const scenarios = aiReport?.scenarios ?? [];
      const confidence = Math.max(0, Math.min(100, aiRegimeSummary.confidence || 0));
      const regimeAccent = aiRegimeSummary.accent;
      const flowSentiment = flowBiasBuyPct;
      const telemetryValues = [
        snap?.mid_price ?? currentMidPrice,
        snap?.open_interest ?? derivativesMetrics.openInterest,
        snap?.funding_rate ?? derivativesMetrics.fundingRate,
        snap?.cvd ?? cvdData?.cvd,
        snap?.delta_1m ?? cvdData?.delta_1m ?? cvdData?.delta,
        snap?.long_liq_pressure ?? liquidationData?.long_liq_pressure,
        snap?.short_liq_pressure ?? liquidationData?.short_liq_pressure,
        flowSentiment,
      ];
      const telemetryAvailable = telemetryValues.filter((value) => typeof value === 'number' && Number.isFinite(value)).length;
      const telemetryCoverage = Math.round((telemetryAvailable / telemetryValues.length) * 100);
      const regimeLabel = aiRegimeSummary.regime || 'AWAITING ANALYSIS';
      const formatScenarioConfidence = (value: number) => `${Math.max(0, Math.min(100, value))}%`;

      return (
        <div className="ai-FLOWIQ-dashboard">
          <style>{`
            .ai-FLOWIQ-dashboard {
              display:grid;
              grid-template-columns:minmax(0,1fr);
              gap:12px;
              width:100%;
              min-width:0;
              padding:2px 0 0;
              color:var(--text-main);
              align-content:start;
            }
            .ai-FLOWIQ-dashboard * { box-sizing:border-box; }
            .ai-x-card {
              min-width:0;
              overflow:hidden;
              border:1px solid rgba(61,190,220,.22);
              border-radius:10px;
              background:linear-gradient(145deg,rgba(11,25,39,.98),rgba(5,12,21,.99));
              box-shadow:0 8px 24px rgba(0,0,0,.14),inset 0 1px 0 rgba(111,221,245,.035);
            }
            .ai-x-card-head {
              display:flex;
              align-items:center;
              justify-content:space-between;
              gap:10px;
              min-height:38px;
              padding:10px 13px;
              border-bottom:1px solid rgba(86,164,199,.16);
              background:rgba(16,35,52,.62);
              color:#a9c0d8;
              font-size:.66rem;
              font-weight:850;
              letter-spacing:.09em;
              text-transform:uppercase;
            }
            .ai-x-muted { color:#7188a5; }
            .ai-x-mono { font-family:var(--font-mono); }
            .ai-x-hero {
              display:grid;
              grid-template-columns:minmax(0,1fr) auto;
              align-items:center;
              gap:18px;
              padding:14px 16px;
              border-left:3px solid ${regimeAccent};
              background:
                radial-gradient(ellipse at 15% 0%,rgba(0,204,231,.10),transparent 48%),
                linear-gradient(110deg,rgba(9,24,38,.99),rgba(5,13,23,.99));
            }
            .ai-x-brandline { display:flex;align-items:center;gap:10px;margin-bottom:5px; }
            .ai-x-pulse {
              width:28px;height:28px;display:grid;place-items:center;border:1px solid rgba(0,220,245,.55);
              border-radius:8px;color:#16d9f2;font-size:17px;font-weight:900;
              box-shadow:0 0 18px rgba(0,210,245,.12);
            }
            .ai-x-brand { color:#d9f7ff;font-size:.76rem;font-weight:900;letter-spacing:.22em; }
            .ai-x-tagline { color:#7895ae;font-size:.62rem;letter-spacing:.12em;text-transform:uppercase; }
            .ai-x-hero-title { margin:0;color:#e9f7ff;font-size:1.08rem;font-weight:850;letter-spacing:.01em; }
            .ai-x-hero-sub { margin:4px 0 0;color:#8da7c0;font-size:.73rem; }
            .ai-x-actions { display:flex;align-items:center;gap:9px;flex-wrap:wrap;justify-content:flex-end; }
            .ai-x-source { color:#7e9ab5;font-family:var(--font-mono);font-size:.63rem;text-align:right; }
            .ai-x-refresh {
              padding:7px 12px;border:1px solid rgba(0,204,231,.35);border-radius:6px;
              background:rgba(0,190,220,.10);color:#8cefff;font-size:.68rem;font-weight:800;cursor:pointer;
            }
            .ai-x-refresh:disabled { opacity:.55;cursor:wait; }
            .ai-x-main-grid {
              display:grid;
              grid-template-columns:minmax(0,1.35fr) minmax(280px,.85fr);
              gap:12px;
              align-items:stretch;
            }
            .ai-x-price-card { display:flex;flex-direction:column;min-height:0;height:100%; }
            .ai-x-price-meta { display:flex;align-items:center;gap:12px;color:#7893ae;font-size:.67rem; }
            .ai-x-price-meta strong { color:#e6f5ff;font-family:var(--font-mono);font-size:.84rem; }
            .ai-x-price-canvas { flex:1 1 auto;height:auto;min-height:260px;padding:4px 7px 8px; }
            .ai-x-side-stack { display:grid;grid-template-rows:auto auto auto;align-content:start;align-items:start;gap:8px;min-width:0; }
            .ai-x-regime-card { padding:9px 11px; }
            .ai-x-regime-content { grid-template-columns:104px minmax(0,1fr);gap:9px;padding:7px 3px 2px; }
            .ai-x-regime-ring { width:98px;height:98px; }
            .ai-x-regime-ring:before { inset:7px; }
            .ai-x-sentiment { padding:9px 11px; }
            .ai-x-sentiment-row { margin:8px 0 6px; }
            .ai-x-sentiment-track { height:6px; }
            .ai-x-signals { padding-bottom:0; }
            .ai-x-signal-list { gap:5px;padding:7px; }
            .ai-x-signal { padding:6px 7px; }
            .ai-x-regime-card { padding:12px; }
            .ai-x-regime-content { display:grid;grid-template-columns:122px minmax(0,1fr);align-items:center;gap:12px;padding:12px 4px 4px; }
            .ai-x-regime-ring {
              width:116px;height:116px;border-radius:50%;display:grid;place-items:center;
              position:relative;margin:auto;
              box-shadow:0 0 24px rgba(0,207,232,.12);
            }
            .ai-x-regime-ring:before {
              content:"";position:absolute;inset:8px;border-radius:50%;
              background:radial-gradient(circle at 50% 35%,#102638,#07111d 72%);
              border:1px solid rgba(45,211,238,.25);
            }
            .ai-x-regime-ring-inner { position:relative;z-index:1;text-align:center;display:flex;flex-direction:column;gap:4px; }
            .ai-x-regime-ring-inner strong { color:${regimeAccent};font-size:.6rem;font-weight:900;letter-spacing:.06em; }
            .ai-x-regime-ring-inner b { color:#e7f7ff;font-family:var(--font-mono);font-size:1rem; }
            .ai-x-regime-ring-inner small { color:#7895ad;font-size:.55rem;letter-spacing:.08em; }
            .ai-x-regime-copy strong { display:block;color:#dff5ff;font-size:.8rem;line-height:1.35; }
            .ai-x-regime-copy p { margin:5px 0 0;color:#7892ad;font-size:.66rem;line-height:1.5; }
            .ai-x-sentiment { padding:12px; }
            .ai-x-sentiment-row { display:flex;justify-content:space-between;align-items:center;gap:8px;margin:12px 0 8px; }
            .ai-x-sentiment-row strong { color:#e7f7ff;font-family:var(--font-mono);font-size:.85rem; }
            .ai-x-sentiment-track { height:8px;border-radius:20px;background:rgba(235,76,91,.8);overflow:hidden; }
            .ai-x-sentiment-track span { display:block;height:100%;background:linear-gradient(90deg,#06b98d,#42e3bd);border-radius:20px; }
            .ai-x-sentiment-legend { display:flex;justify-content:space-between;margin-top:6px;color:#8299b2;font-size:.6rem; }
            .ai-x-signals { padding-bottom:5px; }
            .ai-x-signal-list { display:grid;gap:7px;padding:9px; }
            .ai-x-signal {
              display:grid;grid-template-columns:20px minmax(0,1fr) auto;gap:8px;align-items:center;
              padding:8px;border:1px solid rgba(84,150,190,.18);border-radius:7px;background:rgba(4,13,23,.62);
            }
            .ai-x-signal-icon { width:20px;height:20px;display:grid;place-items:center;border-radius:5px;background:rgba(0,208,231,.10);color:#42dff2;font-size:.72rem; }
            .ai-x-signal-title { color:#dceeff;font-size:.68rem;font-weight:800;line-height:1.35; }
            .ai-x-signal-sub { margin-top:3px;color:#7792ad;font-size:.59rem;line-height:1.35; }
            .ai-x-signal-badge { font-family:var(--font-mono);font-size:.6rem;font-weight:900;white-space:nowrap; }
            .ai-x-lower-grid { display:grid;grid-template-columns:minmax(0,1.35fr) minmax(280px,.85fr);gap:12px;align-items:stretch; }
            .ai-x-brief { padding:0 13px 13px; }
            .ai-x-brief-body { padding:12px;border:1px solid rgba(75,150,190,.16);border-radius:7px;background:rgba(3,11,20,.72);color:#c4d8e9;font-size:.72rem;line-height:1.65;white-space:pre-wrap;overflow-wrap:anywhere; }
            .ai-x-brief-foot { display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:9px;color:#708aa5;font-size:.61rem; }
            .ai-x-coverage { padding-bottom:12px; }
            .ai-x-coverage-top { display:flex;align-items:center;justify-content:space-between;gap:10px;padding:13px 13px 9px; }
            .ai-x-coverage-top strong { color:#4ee4d0;font-family:var(--font-mono);font-size:1.2rem; }
            .ai-x-coverage-track { height:7px;margin:0 13px 10px;border-radius:20px;background:rgba(122,148,176,.16);overflow:hidden; }
            .ai-x-coverage-track span { display:block;height:100%;border-radius:20px;background:linear-gradient(90deg,#05a9d0,#27d8c4); }
            .ai-x-coverage-grid { display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px;padding:0 13px; }
            .ai-x-coverage-item { display:flex;align-items:center;gap:6px;color:#8ba4bd;font-size:.61rem;min-width:0; }
            .ai-x-coverage-item i { width:6px;height:6px;flex:0 0 6px;border-radius:50%;background:#21c99b; }
            .ai-x-coverage-item i.off { background:#65758a; }
            .ai-x-error { padding:9px 12px;border:1px solid rgba(240,82,98,.3);border-radius:7px;background:rgba(100,24,35,.18);color:#ff9aa5;font-size:.68rem; }
            .ai-x-signal-panel { margin-top:0; }
            @media(max-width:1100px) {
              .ai-x-main-grid { grid-template-columns:minmax(0,1.35fr) minmax(250px,.9fr); }
              .ai-x-price-canvas { height:285px;min-height:285px; }
              .ai-x-lower-grid { grid-template-columns:1fr; }
            }
            @media(max-width:760px) {
              .ai-x-hero { grid-template-columns:1fr; }
              .ai-x-actions { justify-content:flex-start; }
              .ai-x-source { text-align:left; }
              .ai-x-main-grid { grid-template-columns:1fr; }
              .ai-x-side-stack { grid-template-columns:repeat(2,minmax(0,1fr));grid-template-rows:auto auto; }
              .ai-x-signals { grid-column:1/-1; }
              .ai-x-price-card { min-height:300px;height:auto; }
              .ai-x-price-canvas { height:260px;min-height:260px;flex:0 0 auto; }
            }
            @media(max-width:520px) {
              .ai-x-side-stack { grid-template-columns:1fr; }
              .ai-x-signals { grid-column:auto; }
              .ai-x-regime-content { grid-template-columns:104px minmax(0,1fr); }
              .ai-x-regime-ring { width:100px;height:100px; }
              .ai-x-coverage-grid { grid-template-columns:1fr 1fr; }
            }
          `}</style>

          <section className="ai-x-card ai-x-hero">
            <div>
              <div className="ai-x-brandline">
                <span className="ai-x-pulse">∿</span>
                <span className="ai-x-brand">FLOWIQ</span>
                <span className="ai-x-tagline">{instrumentBase} · AI market intelligence</span>
              </div>
              <div className="ai-x-heading-line">
                <h2 className="ai-x-hero-title">Market Intelligence Dashboard</h2>
                <span className="section-heading-dash" aria-hidden="true">—</span>
                <span className="ai-x-heading-descriptor">{instrumentBase} · AI MARKET INTELLIGENCE</span>
              </div>
              <p className="ai-x-hero-sub">Live {instrumentName} market structure, AI regime detection, order-flow sentiment and evidence-backed scenarios</p>
            </div>
            <div className="ai-x-actions">
              <span className="ai-x-source">
                {aiReport?.source ?? 'Deterministic telemetry'}
                {aiLastSyncedAt ? ` · Synced ${new Date(aiLastSyncedAt).toLocaleTimeString('en-US', { hour12: false })}` : ''}
              </span>
              <button className="ai-x-refresh" type="button" onClick={() => void fetchIntelligence()} disabled={aiLoading}>
                {aiLoading ? 'ANALYZING…' : '↻ REFRESH AI'}
              </button>
            </div>
          </section>

          {aiError && <div role="status" className="ai-x-error">Latest AI refresh failed: {aiError}. The last available report and live telemetry remain displayed.</div>}

          <div className="ai-x-main-grid">
            <section className="ai-x-card ai-x-price-card">
              <div className="ai-x-card-head">
                <span>{instrumentBase} PRICE &amp; MARKET STRUCTURE</span>
                <div className="ai-x-price-meta">
                  <strong>{typeof currentMidPrice === 'number' ? `$${currentMidPrice.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}` : 'PRICE N/A'}</strong>
                  <span>LIVE MARKET</span>
                </div>
              </div>
              <div className="ai-x-price-canvas">
                <ErrorBoundary fallbackTitle="AI Market Price Chart Error">
                  <MemoPriceChart candles={candles} timeframe={timeframe} showMarketStructure={showMarketStructure} liquidationZones={liquidationZones} liquidationMarkers={liquidationMarkers} />
                </ErrorBoundary>
              </div>
            </section>

            <div className="ai-x-side-stack">
              <section className="ai-x-card ai-x-regime-card">
                <div className="ai-x-card-head"><span>AI MARKET REGIME</span><span className="ai-x-mono ai-x-muted">LIVE ASSESSMENT</span></div>
                <div className="ai-x-regime-content">
                  <div className="ai-x-regime-ring" style={{ background: `conic-gradient(${regimeAccent} ${confidence}%, rgba(56,91,116,.22) ${confidence}% 100%)` }}>
                    <div className="ai-x-regime-ring-inner">
                      <strong>{regimeLabel.length > 16 ? regimeLabel.slice(0, 15) : regimeLabel}</strong>
                      <small>CONFIDENCE</small>
                      <b>{confidence > 0 ? `${confidence}%` : '—'}</b>
                    </div>
                  </div>
                  <div className="ai-x-regime-copy">
                    <strong>{aiReport?.status === 'ok' ? 'AI synthesis available' : 'Telemetry-based assessment'}</strong>
                    <p>{aiReport?.summary ? 'Regime and scenarios are based on the latest returned intelligence report.' : 'No full Gemini synthesis is available yet. The dashboard is showing the current deterministic market assessment.'}</p>
                  </div>
                </div>
              </section>

              <section className="ai-x-card ai-x-sentiment">
                <div className="ai-x-card-head" style={{ padding:0,minHeight:0,border:0,background:'transparent' }}>
                  <span>ORDER-BOOK SENTIMENT</span>
                  <span className="ai-x-mono ai-x-muted">BID / ASK</span>
                </div>
                <div className="ai-x-sentiment-row">
                  <strong>{flowSentiment === null ? 'N/A' : `${flowSentiment.toFixed(1)}% BID`}</strong>
                  <span className="ai-x-mono ai-x-muted">{flowSentiment === null ? 'Awaiting DOM' : `${(100 - flowSentiment).toFixed(1)}% ASK`}</span>
                </div>
                <div className="ai-x-sentiment-track"><span style={{ width: `${flowSentiment ?? 50}%` }} /></div>
                <div className="ai-x-sentiment-legend"><span>BUY-SIDE PRESSURE</span><span>SELL-SIDE PRESSURE</span></div>
              </section>

              <section className="ai-x-card ai-x-signals">
                <div className="ai-x-card-head"><span>TOP {instrumentBase} SIGNALS</span><span>{scenarios.length} AI SCENARIOS</span></div>
                <div className="ai-x-signal-list">
                  {scenarios.length > 0 ? scenarios.slice(0, 3).map((sc) => {
                    const color = sc.bias === 'BULLISH' ? 'var(--color-buy)' : sc.bias === 'BEARISH' ? 'var(--color-sell)' : 'var(--color-highlight)';
                    return (
                      <div className="ai-x-signal" key={sc.title}>
                        <span className="ai-x-signal-icon">{sc.bias === 'BULLISH' ? '↗' : sc.bias === 'BEARISH' ? '↘' : '•'}</span>
                        <div>
                          <div className="ai-x-signal-title">{sc.title}</div>
                          <div className="ai-x-signal-sub">{sc.trigger}</div>
                        </div>
                        <span className="ai-x-signal-badge" style={{ color }}>{formatScenarioConfidence(sc.confidence)}</span>
                      </div>
                    );
                  }) : (
                    <div className="ai-x-signal">
                      <span className="ai-x-signal-icon">…</span>
                      <div>
                        <div className="ai-x-signal-title">No active AI scenarios</div>
                        <div className="ai-x-signal-sub">Refresh intelligence to request the latest {instrumentBase} synthesis</div>
                      </div>
                      <span className="ai-x-signal-badge ai-x-muted">—</span>
                    </div>
                  )}
                </div>
              </section>
            </div>
          </div>

          <div className="ai-x-lower-grid">
            <section className="ai-x-card">
              <div className="ai-x-card-head"><span>MARKET INTELLIGENCE FEED</span><span className="ai-x-mono">{instrument}</span></div>
              <div className="ai-x-brief">
                <div className="ai-x-brief-body">
                  {aiLoading && !aiReport
                    ? 'Synthesizing live order-flow, derivatives and liquidation telemetry…'
                    : aiReport?.summary ?? 'No Gemini synthesis is available yet. Refresh AI to request a market interpretation from the connected intelligence service.'}
                </div>
                <div className="ai-x-brief-foot">
                  <span>Telemetry captured: {snap?.captured_at ? new Date(snap.captured_at).toLocaleTimeString('en-US', { hour12: false }) : 'Live dashboard snapshot'}</span>
                  <span>{aiReport?.instrument ?? instrument}</span>
                </div>
              </div>
            </section>

            <section className="ai-x-card ai-x-coverage">
              <div className="ai-x-card-head"><span>LIVE DATA COVERAGE</span><span className="ai-x-mono">CONNECTED INPUTS</span></div>
              <div className="ai-x-coverage-top">
                <span className="ai-x-muted" style={{ fontSize:'.68rem' }}>Available telemetry fields</span>
                <strong>{telemetryCoverage}%</strong>
              </div>
              <div className="ai-x-coverage-track"><span style={{ width:`${telemetryCoverage}%` }} /></div>
              <div className="ai-x-coverage-grid">
                {[
                  [`${instrumentBase} price`, telemetryValues[0]],
                  ['Open interest', telemetryValues[1]],
                  ['Funding rate', telemetryValues[2]],
                  ['CVD', telemetryValues[3]],
                  ['1m delta', telemetryValues[4]],
                  ['Long liquidation pressure', telemetryValues[5]],
                  ['Short liquidation pressure', telemetryValues[6]],
                  ['Order-book bias', telemetryValues[7]],
                ].map(([label, value]) => (
                  <div className="ai-x-coverage-item" key={String(label)}>
                    <i className={typeof value === 'number' && Number.isFinite(value) ? '' : 'off'} />
                    <span>{String(label)}</span>
                  </div>
                ))}
              </div>
            </section>
          </div>

          <ErrorBoundary fallbackTitle="Signal & Evidence Error">
            <div className="ai-x-signal-panel">
              <MemoSignalPanel signal={signalData} history={signalHistory} />
            </div>
          </ErrorBoundary>
        </div>
      );
    }

    if (activeSection === 'alerts-events') {
      const filters: AlertFilterCategory[] = ['ALL', 'SQUEEZE', 'LIQUIDATION', 'SIGNAL'];
      return (
        <div className="section-view">
          <div className="panel" style={{ margin: 0, padding: '14px', gap: '10px', overflowY: 'auto' }}>
            <div className="panel-header" style={{ padding: '0 0 8px', flexWrap: 'wrap', gap: '8px' }}>
              <span>Persistent Alerts &amp; Squeeze Log ({displayedAlerts.length})</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                {filters.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setAlertFilter(cat)}
                    style={{
                      padding: '2px 8px',
                      fontSize: '0.7rem',
                      fontFamily: 'var(--font-mono)',
                      fontWeight: 600,
                      borderRadius: '3px',
                      cursor: 'pointer',
                      border: '1px solid var(--border-color)',
                      backgroundColor: alertFilter === cat ? 'var(--bg-elevated)' : 'var(--bg-main)',
                      color: alertFilter === cat ? 'var(--color-highlight)' : 'var(--text-muted)',
                    }}
                  >
                    {cat}
                  </button>
                ))}
                {persistentAlerts.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setPersistentAlerts([])}
                    style={{
                      padding: '2px 8px',
                      fontSize: '0.7rem',
                      fontWeight: 600,
                      borderRadius: '3px',
                      cursor: 'pointer',
                      border: '1px solid var(--border-color)',
                      backgroundColor: 'var(--bg-main)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            {displayedAlerts.length === 0 ? (
              <div className="empty-state">
                No alerts recorded in this filter yet. Triggered squeeze and liquidation events remain pinned here.
              </div>
            ) : (
              displayedAlerts.map((ev) => {
                const isShortAlert = ev.title.includes('SHORT SQUEEZE');
                const badgeColor =
                  ev.category === 'SQUEEZE'
                    ? isShortAlert
                      ? 'var(--color-buy)'
                      : 'var(--color-sell)'
                    : ev.category === 'LIQUIDATION'
                    ? 'var(--color-highlight)'
                    : 'var(--text-muted)';

                return (
                  <div
                    key={ev.id}
                    className="stat-box"
                    style={{
                      borderLeft: `3px solid ${badgeColor}`,
                      padding: '10px 12px',
                      alignItems: 'center',
                    }}
                  >
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span
                          style={{
                            fontSize: '0.66rem',
                            fontFamily: 'var(--font-mono)',
                            fontWeight: 700,
                            padding: '1px 6px',
                            borderRadius: '3px',
                            border: `1px solid ${badgeColor}`,
                            color: badgeColor,
                          }}
                        >
                          {ev.category}
                        </span>
                        <span style={{ fontSize: '0.84rem', fontWeight: 700, color: 'var(--text-main)' }}>
                          {ev.title}
                        </span>
                      </div>
                      <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>{ev.detail}</div>
                    </div>
                    <span className="ticker-meta" style={{ fontFamily: 'var(--font-mono)' }}>
                      {new Date(ev.timestamp).toLocaleTimeString('en-US', { hour12: false })}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      );
    }

    if (activeSection === 'historical-analytics') {
      const levels = historyProfile?.levels ?? [];
      const topLevels = levels.slice(0, 3);
      const maxLevelVol = topLevels.reduce((max, level) => Math.max(max, level.volume), 0);
      const totalScannedVol =
        typeof historyProfile?.total_volume === 'number'
          ? historyProfile.total_volume
          : levels.reduce((sum, level) => sum + level.volume, 0);

      const closedTrades = signalHistory
        .filter((trade) => trade.status === 'WIN' || trade.status === 'LOSS')
        .map((trade) => {
          const timestamp = trade.closed_at ?? trade.generated_at ?? null;
          const date = timestamp === null ? null : new Date(timestamp);
          const pnl = Number(trade.pnl_points);
          return {
            status: trade.status,
            direction: String(trade.direction ?? '').toUpperCase(),
            pnl: Number.isFinite(pnl) ? pnl : 0,
            date: date && Number.isFinite(date.getTime()) ? date : null,
          };
        })
        .filter((trade) => trade.date !== null)
        .sort((a, b) => a.date!.getTime() - b.date!.getTime());

      const backendValidation = historyProfile?.validation;
      const recordedWins = closedTrades.filter((trade) => trade.status === 'WIN').length;
      const recordedLosses = closedTrades.filter((trade) => trade.status === 'LOSS').length;
      const recordedTrades = closedTrades.length;
      const wins = backendValidation && backendValidation.total_signals > 0
        ? backendValidation.wins
        : recordedWins;
      const losses = backendValidation && backendValidation.total_signals > 0
        ? backendValidation.losses
        : recordedLosses;
      const totalTrades = backendValidation && backendValidation.total_signals > 0
        ? backendValidation.total_signals
        : recordedTrades;
      const winRate = backendValidation && backendValidation.total_signals > 0 &&
        typeof backendValidation.win_rate === 'number'
          ? backendValidation.win_rate
          : recordedTrades > 0 ? (recordedWins / recordedTrades) * 100 : null;
      const netPnl = closedTrades.reduce((sum, trade) => sum + trade.pnl, 0);
      const winningPnl = closedTrades.filter((trade) => trade.pnl > 0).reduce((sum, trade) => sum + trade.pnl, 0);
      const losingPnl = Math.abs(closedTrades.filter((trade) => trade.pnl < 0).reduce((sum, trade) => sum + trade.pnl, 0));
      const averageWin = wins > 0
        ? closedTrades.filter((trade) => trade.status === 'WIN').reduce((sum, trade) => sum + trade.pnl, 0) / wins
        : null;
      const averageLoss = losses > 0
        ? closedTrades.filter((trade) => trade.status === 'LOSS').reduce((sum, trade) => sum + trade.pnl, 0) / losses
        : null;
      const profitFactor = losingPnl > 0 ? winningPnl / losingPnl : null;
      const longTrades = closedTrades.filter((trade) => trade.direction.includes('LONG')).length;
      const shortTrades = closedTrades.filter((trade) => trade.direction.includes('SHORT')).length;

      const monthlyStats = new Map<string, { pnl: number; trades: number; wins: number; losses: number }>();
      const dailyStats = new Map<string, number>();
      closedTrades.forEach((trade) => {
        const date = trade.date!;
        const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
        const dayKey = date.toISOString().slice(0, 10);
        const month = monthlyStats.get(monthKey) ?? { pnl: 0, trades: 0, wins: 0, losses: 0 };
        month.pnl += trade.pnl;
        month.trades += 1;
        if (trade.status === 'WIN') month.wins += 1;
        if (trade.status === 'LOSS') month.losses += 1;
        monthlyStats.set(monthKey, month);
        dailyStats.set(dayKey, (dailyStats.get(dayKey) ?? 0) + trade.pnl);
      });

      const years = Array.from(new Set(
        closedTrades.map((trade) => trade.date!.getFullYear())
      )).sort((a, b) => b - a).slice(0, 5);
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const tradingDays = Array.from(dailyStats.values());
      const winningDays = tradingDays.filter((pnl) => pnl > 0).length;
      const dayWinRate = tradingDays.length > 0 ? (winningDays / tradingDays.length) * 100 : null;
      let currentWinStreak = 0;
      let currentLossStreak = 0;
      let maxWinStreak = 0;
      let maxLossStreak = 0;
      [...dailyStats.entries()].sort(([a], [b]) => a.localeCompare(b)).forEach(([, pnl]) => {
        if (pnl > 0) {
          currentWinStreak += 1;
          currentLossStreak = 0;
        } else if (pnl < 0) {
          currentLossStreak += 1;
          currentWinStreak = 0;
        } else {
          currentWinStreak = 0;
          currentLossStreak = 0;
        }
        maxWinStreak = Math.max(maxWinStreak, currentWinStreak);
        maxLossStreak = Math.max(maxLossStreak, currentLossStreak);
      });

      const cumulative = closedTrades.reduce<number[]>((values, trade) => {
        values.push((values[values.length - 1] ?? 0) + trade.pnl);
        return values;
      }, []);
      const chartValues = cumulative.length > 0 ? cumulative : [0];
      const chartMin = Math.min(0, ...chartValues);
      const chartMax = Math.max(0, ...chartValues);
      const chartRange = chartMax - chartMin || 1;
      const chartPoints = chartValues.map((value, index) => {
        const x = chartValues.length === 1 ? 0 : (index / (chartValues.length - 1)) * 720;
        const y = 150 - ((value - chartMin) / chartRange) * 130;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      }).join(' ');
      const chartAreaPoints = `0,150 ${chartPoints} 720,150`;
      const formatPoints = (value: number | null, digits = 2) =>
        value === null ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(digits)} pts`;
      const formatMetric = (value: number | null, digits = 1) =>
        value === null ? '—' : `${value.toFixed(digits)}%`;

      const historyStats = [
        { label: 'Net P&L', value: totalTrades ? formatPoints(netPnl) : '—', tone: netPnl >= 0 ? 'positive' : 'negative', detail: `${totalTrades} closed trades` },
        { label: 'Trade win %', value: formatMetric(winRate), tone: 'neutral', detail: `${wins} wins · ${losses} losses` },
        { label: 'Day win %', value: formatMetric(dayWinRate), tone: 'neutral', detail: `${winningDays} winning days · ${tradingDays.length} active days` },
        { label: 'Avg win / loss', value: averageWin === null || averageLoss === null ? '—' : `${averageWin.toFixed(2)} / ${averageLoss.toFixed(2)}`, tone: 'neutral', detail: 'Points per closed trade' },
        { label: 'Profit factor', value: profitFactor === null ? '—' : profitFactor.toFixed(2), tone: 'neutral', detail: 'Gross wins ÷ gross losses' },
      ];

      return (
        <div className="section-view historical-research-view">
          <div className="hr-toolbar">
            <div>
              <h2>Historical Research</h2>
              <span>{instrument} · Backtest &amp; Parquet analytics</span>
            </div>
            <div className="hr-toolbar-actions">
              {HISTORY_LOOKBACK_DAYS.map((days) => (
                <button
                  key={days}
                  type="button"
                  className={historyDays === days ? 'active' : ''}
                  onClick={() => setHistoryDays(days)}
                >
                  {days}D
                </button>
              ))}
              <button type="button" className="hr-refresh" onClick={() => void fetchHistoricalProfile(historyDays)} disabled={historyLoading}>
                {historyLoading ? 'Scanning…' : 'Refresh'}
              </button>
            </div>
          </div>

          <div className="hr-kpi-grid">
            {historyStats.map((stat) => (
              <div className="hr-kpi-card" key={stat.label}>
                <span>{stat.label}</span>
                <strong className={stat.tone}>{stat.value}</strong>
                <small>{stat.detail}</small>
              </div>
            ))}
          </div>

          <section className="hr-panel hr-calendar-panel">
            <div className="hr-panel-header">
              <div>
                <h3>Yearly performance</h3>
                <span>Monthly results from recorded closed setups</span>
              </div>
              <div className="hr-view-tabs">
                <button type="button" className={historyCalendarMode === 'WIN_RATE' ? 'active' : ''} onClick={() => setHistoryCalendarMode('WIN_RATE')}>Win rate</button>
                <button type="button" className={historyCalendarMode === 'PNL' ? 'active' : ''} onClick={() => setHistoryCalendarMode('PNL')}>P&amp;L</button>
                <button type="button" className={historyCalendarMode === 'TRADES' ? 'active' : ''} onClick={() => setHistoryCalendarMode('TRADES')}>Trades</button>
              </div>
            </div>
            <div className="hr-calendar-scroll">
              <div className="hr-calendar">
                <div className="hr-calendar-row hr-calendar-head">
                  <span>Year</span>
                  {months.map((month) => <span key={month}>{month}</span>)}
                  <span>Total</span>
                </div>
                {years.length === 0 ? (
                  <div className="hr-calendar-empty">No dated closed setups are available yet. Monthly performance will appear here when trades are closed.</div>
                ) : years.map((year) => {
                  const yearStats = months.map((_, index) => monthlyStats.get(`${year}-${String(index + 1).padStart(2, '0')}`));
                  const yearPnl = yearStats.reduce((sum, stat) => sum + (stat?.pnl ?? 0), 0);
                  const yearTrades = yearStats.reduce((sum, stat) => sum + (stat?.trades ?? 0), 0);
                  const yearWins = yearStats.reduce((sum, stat) => sum + (stat?.wins ?? 0), 0);
                  const yearValue = historyCalendarMode === 'TRADES'
                    ? String(yearTrades)
                    : historyCalendarMode === 'WIN_RATE'
                      ? (yearTrades ? `${((yearWins / yearTrades) * 100).toFixed(1)}%` : '—')
                      : formatPoints(yearPnl);
                  return (
                    <div className="hr-calendar-row" key={year}>
                      <span className="hr-year">{year}</span>
                      {yearStats.map((stat, index) => {
                        const value = historyCalendarMode === 'TRADES'
                          ? (stat?.trades ?? 0)
                          : historyCalendarMode === 'WIN_RATE'
                            ? (stat?.trades ? (stat.wins / stat.trades) * 100 : null)
                            : (stat?.pnl ?? null);
                        const populated = Boolean(stat?.trades);
                        const tone = historyCalendarMode === 'WIN_RATE'
                          ? (value !== null && value >= 50 ? 'positive' : 'negative')
                          : (value !== null && value > 0 ? 'positive' : value !== null && value < 0 ? 'negative' : 'neutral');
                        return (
                          <span className={`hr-calendar-cell ${populated ? tone : 'empty'}`} key={`${year}-${index}`}>
                            {populated
                              ? historyCalendarMode === 'TRADES'
                                ? `${stat!.trades}`
                                : historyCalendarMode === 'WIN_RATE'
                                  ? `${value!.toFixed(0)}%`
                                  : `${stat!.pnl > 0 ? '+' : ''}${stat!.pnl.toFixed(0)}`
                              : '—'}
                            {populated && <small>{stat!.trades} {stat!.trades === 1 ? 'trade' : 'trades'}</small>}
                          </span>
                        );
                      })}
                      <span className="hr-calendar-total">{yearValue}<small>{yearTrades} trades</small></span>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>

          <div className="hr-lower-grid">
            <section className="hr-panel hr-statistics-panel">
              <div className="hr-panel-header">
                <h3>Statistics</h3>
                <span className="hr-panel-kicker">CLOSED SETUPS</span>
              </div>
              <div className="hr-direction-bar">
                <span style={{ width: `${totalTrades ? (longTrades / totalTrades) * 100 : 50}%` }} />
                <i style={{ width: `${totalTrades ? (shortTrades / totalTrades) * 100 : 50}%` }} />
              </div>
              <div className="hr-direction-labels">
                <span>Long <b>{longTrades}</b></span>
                <span>Short <b>{shortTrades}</b></span>
              </div>
              <div className="hr-stat-list">
                <div><span>Total closed trades</span><b>{totalTrades}</b></div>
                <div><span>Average winning trade</span><b className="positive">{formatPoints(averageWin)}</b></div>
                <div><span>Average losing trade</span><b className="negative">{formatPoints(averageLoss)}</b></div>
                <div><span>Maximum consecutive winning days</span><b>{maxWinStreak}</b></div>
                <div><span>Maximum consecutive losing days</span><b>{maxLossStreak}</b></div>
                <div><span>Historical profile window</span><b>{historyProfile?.days_scanned ?? historyDays} days</b></div>
              </div>
            </section>

            <section className="hr-panel hr-performance-panel">
              <div className="hr-panel-header">
                <div>
                  <h3>Performance</h3>
                  <span>Cumulative realized P&amp;L · points</span>
                </div>
                <strong className={netPnl >= 0 ? 'positive' : 'negative'}>{totalTrades ? formatPoints(netPnl) : '—'}</strong>
              </div>
              {totalTrades > 0 ? (
                <div className="hr-performance-content">
                  <svg className="hr-performance-chart" viewBox="0 0 720 170" preserveAspectRatio="none" role="img" aria-label="Cumulative realized profit and loss chart">
                    <defs>
                      <linearGradient id="hrPerformanceFill" x1="0" x2="0" y1="0" y2="1">
                        <stop offset="0%" stopColor="#45b98a" stopOpacity=".42" />
                        <stop offset="100%" stopColor="#45b98a" stopOpacity=".02" />
                      </linearGradient>
                    </defs>
                    {[20, 63, 106, 149].map((y) => <line key={y} x1="0" x2="720" y1={y} y2={y} className="hr-chart-gridline" />)}
                    <polygon points={chartAreaPoints} fill="url(#hrPerformanceFill)" />
                    <polyline points={chartPoints} className="hr-performance-line" />
                  </svg>
                  <div className="hr-performance-footer">
                    <span>{closedTrades[0]?.date?.toLocaleDateString() ?? 'Start'}</span>
                    <span>{closedTrades[closedTrades.length - 1]?.date?.toLocaleDateString() ?? 'Latest'}</span>
                  </div>
                </div>
              ) : (
                <div className="hr-chart-empty">Cumulative performance will appear after the first closed setup with a recorded result.</div>
              )}
            </section>
          </div>

          <section className="hr-panel hr-volume-panel">
            <div className="hr-panel-header">
              <div>
                <h3>Historical volume at price</h3>
                <span>Top recorded price levels · {historyProfile?.days_scanned ?? historyDays}D profile</span>
              </div>
              <div className="hr-profile-meta">
                <span>POC <b>{typeof historyProfile?.poc === 'number' ? historyProfile.poc.toFixed(1) : '—'}</b></span>
                <span>Scanned volume <b>{totalScannedVol.toFixed(1)}</b></span>
              </div>
            </div>
            {historyProfile?.status === 'ok' ? (
              topLevels.length > 0 ? (
                <div className="hr-level-list">
                  {topLevels.map((level) => {
                    const widthPct = maxLevelVol > 0 ? Math.max(2, (level.volume / maxLevelVol) * 100) : 0;
                    return (
                      <div className="hr-level-row" key={level.price}>
                        <div><span>Price {level.price.toFixed(1)}</span><b>{level.volume.toFixed(2)}</b></div>
                        <div className="hr-level-track"><span style={{ width: `${widthPct}%` }} /></div>
                      </div>
                    );
                  })}
                </div>
              ) : <div className="hr-chart-empty">No historical price levels are available for this window.</div>
            ) : (
              <div className="hr-chart-empty">
                {historyLoading ? 'Scanning recorded Parquet trade archive…' : historyProfile?.message ?? 'No historical Parquet trade data available yet.'}
              </div>
            )}
          </section>
        </div>
      );
    }

    return (
      <div className="section-view">
        <div className="panel" style={{ margin: 0, padding: '14px', gap: '8px', overflowY: 'auto' }}>
          <div className="panel-header" style={{ padding: '0 0 8px' }}>
            <span>{currentNav?.label ?? 'Workspace View'}</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '0.72rem' }}>
                Live System Diagnostics
              </span>
              <button
                type="button"
                onClick={() => {
                  void fetchIntelligence();
                  void fetchHistoricalProfile(historyDays);
                }}
                style={{
                  padding: '2px 8px',
                  fontSize: '0.7rem',
                  fontWeight: 600,
                  borderRadius: '3px',
                  cursor: 'pointer',
                  border: '1px solid var(--border-color)',
                  backgroundColor: 'var(--bg-elevated)',
                  color: 'var(--text-main)',
                }}
              >
                Refresh Diagnostics
              </button>
            </div>
          </div>
          <div className="visual-metric-grid">
            <div className="visual-tile">
              <span className="kpi-label">Active Instrument</span>
              <span className="kpi-value">{instrument}</span>
            </div>
            <div className="visual-tile">
              <span className="kpi-label">WebSocket State</span>
              <span className="kpi-value">{connectionState.toUpperCase()}</span>
            </div>
            <div className="visual-tile">
              <span className="kpi-label">Feed Health</span>
              <span className="kpi-value">{feedHealth.toUpperCase()}</span>
            </div>
            <div className="visual-tile">
              <span className="kpi-label">Last Tick</span>
              <span className="kpi-value">
                {lastMessageAt
                  ? new Date(lastMessageAt).toLocaleTimeString('en-US', { hour12: false })
                  : '—'}
              </span>
            </div>
            <div className="visual-tile">
              <span className="kpi-label">Binance Derivatives Feed</span>
              <span className="kpi-value">{derivativesMetrics.sourceLabel}</span>
            </div>
            <div className="visual-tile">
              <span className="kpi-label">Liquidation Engine</span>
              <span className="kpi-value">
                {liquidationData?.status === 'ok'
                  ? `LIVE (${liquidationData.zones.length} zones)`
                  : 'STANDBY'}
              </span>
            </div>
            <div className="visual-tile">
              <span className="kpi-label">Parquet Recorder</span>
              <span className="kpi-value">{isConnected ? 'ACTIVE (trades / depth)' : 'STANDBY'}</span>
            </div>
            <div className="visual-tile">
              <span className="kpi-label">AI Intelligence Mode</span>
              <span className="kpi-value">{aiReport?.source ?? 'Ready'}</span>
            </div>
            <div className="visual-tile">
              <span className="kpi-label">Candles / Heatmap Buckets</span>
              <span className="kpi-value">
                {candles.length} / {heatmapBuckets.length}
              </span>
            </div>
            <div className="visual-tile">
              <span className="kpi-label">Parquet Archive (POC / Days)</span>
              <span className="kpi-value">
                {typeof historyProfile?.poc === 'number' ? historyProfile.poc.toFixed(1) : '—'} /{' '}
                {historyProfile?.days_scanned ?? historyDays}d
              </span>
            </div>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="dashboard-container">
      <header className="top-bar">
        <div className="top-bar-left">
          <div className="logo">
            AI LIQUIDATION &amp; SHORT-SQUEEZE DETECTOR <span className="accent">{instrumentBase}</span>
          </div>
          <div className="instrument-selector">
            <select
              value={instrument}
              onChange={(event) => setInstrument(event.target.value)}
              aria-label="Select trading instrument"
            >
              {SUPPORTED_INSTRUMENTS.map((item) => (
                <option key={item.symbol} value={item.symbol}>
                  {item.symbol} ({item.name})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="top-bar-center">
          <div className="ticker-readout">
            <span className="ticker-price">
              {typeof currentMidPrice === 'number' ? `$${currentMidPrice.toFixed(1)}` : '—'}
            </span>
            <span className="ticker-meta">
              {lastMessageAt
                ? `Updated ${new Date(lastMessageAt).toLocaleTimeString('en-US', { hour12: false })}`
                : 'Awaiting tick'}
            </span>
          </div>
        </div>

        <div className="top-bar-right">
          <span className={`status-pill ${feedHealth}`}>Feed: {feedHealth.toUpperCase()}</span>
          <span className={`status-pill ${isConnected ? 'connected' : connectionState}`}>
            {isConnected ? '● Live' : `○ ${connectionState.toUpperCase()}`}
          </span>
        </div>
      </header>

      <nav className="nav-bar" aria-label="Dashboard Navigation">
        {NAV_ITEMS.map((item) => {
          const badgeCount = item.id === 'alerts-events' ? persistentAlerts.length : 0;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveSection(item.id)}
              className={`nav-tab ${activeSection === item.id ? 'active' : ''}`}
              title={item.description}
            >
              <span>
                {item.label}
                {badgeCount > 0 ? ` (${badgeCount})` : ''}
              </span>
            </button>
          );
        })}
      </nav>

      <section className="derivatives-strip" aria-label="Derivatives Statistics">
        <div className="kpi-card">
          <div className="kpi-heading"><span className="kpi-label">Open Interest</span><span className="kpi-separator"> — </span><span className="kpi-sub">{derivativesMetrics.available ? derivativesMetrics.sourceLabel : 'Unavailable'}</span></div>
          <span className="kpi-value">{formatNumber(derivativesMetrics.openInterest, 0)}</span>
        </div>
        <div className="kpi-card">
          <div className="kpi-heading"><span className="kpi-label">OI % Change</span><span className="kpi-separator"> — </span><span className="kpi-sub">Derivatives</span></div>
          <span className="kpi-value">{formatSigned(derivativesMetrics.oiChangePct, 2, '%')}</span>
        </div>
        <div className="kpi-card">
          <div className="kpi-heading"><span className="kpi-label">Funding Rate</span><span className="kpi-separator"> — </span><span className="kpi-sub">Perpetual</span></div>
          <span className="kpi-value">{formatSigned(derivativesMetrics.fundingRate, 4, '%')}</span>
        </div>
        <div className="kpi-card">
          <div className="kpi-heading"><span className="kpi-label">Futures Volume</span><span className="kpi-separator"> — </span><span className="kpi-sub">24h / Window</span></div>
          <span className="kpi-value">{formatNumber(derivativesMetrics.futuresVolume24h, 0)}</span>
        </div>
        <div className="kpi-card">
          <div className="kpi-heading"><span className="kpi-label">Long / Short Ratio</span><span className="kpi-separator"> — </span><span className="kpi-sub">{typeof derivativesMetrics.longShortRatio === 'number' ? 'Positioning' : 'Feed N/A'}</span></div>
          <span className="kpi-value">{formatNumber(derivativesMetrics.longShortRatio, 2, 'N/A')}</span>
        </div>
        <div className="kpi-card">
          <div className="kpi-heading"><span className="kpi-label">Liquidations</span><span className="kpi-separator"> — </span><span className="kpi-sub">{liquidationData?.status === 'ok' ? 'Estimated exposure' : 'Unavailable'}</span></div>
          <span className="kpi-value">{formatNumber(derivativesMetrics.liquidation24hUsd, 0)}</span>
        </div>
      </section>

      {(feedHealth === 'stale' || !isConnected) && (
        <div className="stale-banner" role="status">
          <span>
            {!isConnected
              ? `Stream status: ${connectionState}. Retrying connection to backend WebSocket...`
              : 'Feed health is stale: no new market-data frames received recently.'}
          </span>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: '0.75rem' }}>
            {instrument}
          </span>
        </div>
      )}

      <div className="workspace-body">
        <ErrorBoundary fallbackTitle="Active Section Error">
          {activeSection === 'order-flow' ? renderOrderFlowTerminal() : renderSecondarySection()}
        </ErrorBoundary>
      </div>
    </div>
  );
}

export default App;