
export type NavSectionId =
  | 'market-overview'
  | 'order-flow'
  | 'liquidation-intel'
  | 'squeeze-detection'
  | 'ai-intelligence'
  | 'alerts-events'
  | 'historical-analytics'
  | 'system-monitoring';

export interface NavItem {
  id: NavSectionId;
  label: string;
  shortLabel: string;
  description: string;
  badge?: string;
}

export type ConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected';

export type FeedHealthStatus =
  | 'healthy'
  | 'stale'
  | 'degraded'
  | 'offline';

export type ChartTimeframe = '15s' | '1m' | '5m' | '15m';

export type OrderBookQuality =
  | 'Valid'
  | 'Synchronising'
  | 'Stale'
  | 'Invalid'
  | 'Disconnected'
  | string;

export type OrderBookLevel = [price: number, quantity: number];

export interface DomPayload {
  instrument: string;
  status: 'ok' | 'invalid' | string;
  quality: OrderBookQuality;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  best_bid?: OrderBookLevel | null;
  best_ask?: OrderBookLevel | null;
  spread?: number | null;
  mid_price?: number | null;
  top_bid_volume?: number;
  top_ask_volume?: number;
  imbalance: number;
  timestamp?: number;
}

export type TradeSide = 'buy' | 'sell' | 'unknown';

export type AggressorSource =
  | 'exchange_confirmed'
  | 'provider_supplied'
  | 'estimated'
  | 'unknown'
  | string;

export interface CvdPayload {
  instrument: string;

  /** Cumulative executed buy volume minus executed sell volume. */
  cvd: number;

  /** Current one-minute delta, retained for existing UI consumers. */
  delta: number;

  /** Explicit one-minute delta field when supplied by the backend. */
  delta_1m?: number;

  /** Total classified executed buy volume. */
  buy_volume: number;

  /** Total classified executed sell volume. */
  sell_volume: number;

  /** Backend OrderFlowEngine field aliases. */
  total_buy_volume?: number;
  total_sell_volume?: number;

  /** Unclassified executed volume, if provided by the backend. */
  unknown_volume?: number;

  unknown_trade_count?: number;
  buy_trade_count?: number;
  sell_trade_count?: number;

  current_minute_start?: number;
  timestamp: number;
}

export interface CandlePayload {
  instrument?: string;
  timestamp: number;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume?: number;
}

export interface FootprintLevel {
  price: number;
  bid_vol: number;
  ask_vol: number;
  delta: number;
  buy_imbalance: boolean;
  sell_imbalance: boolean;
}

export interface FootprintPayload {
  instrument: string;
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  total_volume: number;
  buy_volume?: number;
  sell_volume?: number;

  /** Volume whose aggressor side could not be classified. */
  unknown_volume?: number;

  delta: number;
  levels: FootprintLevel[];
}

export interface HeatmapTradePrint {
  id?: string | number;
  timestamp: number;
  bucket_timestamp?: number;
  price: number;
  quantity: number;
  side: TradeSide;
  aggressor_source?: AggressorSource;
}

export interface HeatmapBucket {
  instrument?: string;
  timestamp: number;
  mid_price: number;
  bids: Record<string, number>;
  asks: Record<string, number>;

  /** Actual executed trade prints attached to this time bucket. */
  trades?: HeatmapTradePrint[];
}

export interface SignalPayload {
  id?: string;
  instrument: string;
  direction: 'BUY' | 'SELL' | string;
  entry: number;
  sl: number;
  tp: number;
  risk_reward: string;
  evidence: string;
  generated_at?: number;
  status?: 'ACTIVE' | 'WIN' | 'LOSS' | 'INVALIDATED' | string;
}

export interface SignalHistoryItem extends SignalPayload {
  exit_price: number;
  status: 'WIN' | 'LOSS';
  pnl_points: number;
  closed_at?: number;
}

export type VolumeProfileLevel = [price: number, volume: number];

export interface VolumeProfilePayload {
  instrument: string;
  status: 'ok' | 'empty' | string;
  total_volume?: number;
  poc?: number;
  vah?: number;
  val?: number;
  levels?: VolumeProfileLevel[];
}

export interface RawTradePayload {
  id?: string | number;
  instrument?: string;
  price: number;
  quantity: number;
  side: TradeSide;
  timestamp: number;
  aggressor_source?: AggressorSource;
}

/**
 * Open-interest denomination must be supplied by the backend.
 * Do not assume that contracts and USD values are interchangeable.
 */
export type OpenInterestUnit =
  | 'USD'
  | 'contracts'
  | 'base_asset'
  | 'unknown';

export type VolumeUnit =
  | 'USD'
  | 'quote_asset'
  | 'base_asset'
  | 'contracts'
  | 'unknown';

export interface DerivativesPayload {
  available: boolean;
  symbol?: string;
  source?: string;

  open_interest: number | null;
  open_interest_unit?: OpenInterestUnit;

  oi_change_pct?: number | null;

  funding_rate: number | null;
  funding_rate_unit?: 'percent' | 'decimal' | 'unknown';

  futures_volume_24h: number | null;
  futures_volume_unit?: VolumeUnit;

  long_short_ratio: number | null;

  liquidation_24h_usd?: number | null;

  mark_price?: number | null;
  index_price?: number | null;

  /** Optional metric-level provenance and freshness metadata. */
  metric_sources?: Record<string, string>;
  metric_timestamps?: Record<string, number>;
  fetched_at?: number;
  errors?: Record<string, string>;
}

export interface DerivativesMetrics {
  available: boolean;
  openInterest: number | null;
  openInterestUnit?: OpenInterestUnit;
  oiChangePct: number | null;
  fundingRate: number | null;
  fundingRateUnit?: 'percent' | 'decimal' | 'unknown';
  futuresVolume24h: number | null;
  futuresVolumeUnit?: VolumeUnit;
  longShortRatio: number | null;
  liquidation24hUsd: number | null;
  markPrice: number | null;
  indexPrice: number | null;
  sourceLabel: string;
}

export interface LiquidationZone {
  price: number;
  side: 'LONG' | 'SHORT';
  leverage: number | null;
  distance_pct: number;
  intensity: number;
  label: string;
}

export interface LiquidationMarkerPoint {
  timestamp: number;
  price: number;
  side: 'LONG' | 'SHORT';
  sizeUsd?: number;
  id?: string | number;
  source?: string;
}

/**
 * Current backend liquidation engine output.
 * Its zones and pressure values represent estimates, not confirmed
 * exchange liquidation executions.
 */
export interface LiquidationPayload {
  instrument: string;
  status: string;
  timestamp: number | null;
  mid_price: number | null;
  zones: LiquidationZone[];
  estimated_liquidation_24h_usd: number | null;
  long_liq_pressure: number;
  short_liq_pressure: number;

  /** Reserved for a future actual liquidation event feed. */
  actual_events?: LiquidationMarkerPoint[];

  /** Provenance of the estimated exposure model. */
  estimation_source?: string;
  confidence?: number | null;
}

export interface SqueezeStatusSummary {
  side: 'LONG_SQUEEZE' | 'SHORT_SQUEEZE';
  classification:
    | 'Neutral'
    | 'Watch'
    | 'Potential setup'
    | 'Confirmed activity'
    | 'Invalidated';
  score: number;
  positioning: string;
  invalidationCondition: string;
  evidence: string[];
}

export interface AlertEventItem {
  id: string;
  timestamp: number;
  category: 'SIGNAL' | 'LIQUIDATION' | 'SQUEEZE' | 'SYSTEM';
  severity: 'info' | 'warning' | 'critical';
  title: string;
  detail: string;
}

export type ServerWsMessage =
  | { type: 'dom'; data: DomPayload }
  | { type: 'cvd'; data: CvdPayload }
  | { type: 'candle'; data: CandlePayload }
  | { type: 'footprint'; data: FootprintPayload }
  | { type: 'heatmap'; data: HeatmapBucket }
  | { type: 'signal'; data: SignalPayload | null }
  | { type: 'volume_profile'; data: VolumeProfilePayload }
  | { type: 'raw_trade'; data: RawTradePayload }
  | { type: 'signal_history'; data: SignalHistoryItem[] }
  | { type: 'derivatives'; data: DerivativesPayload }
  | { type: 'liquidation'; data: LiquidationPayload };
