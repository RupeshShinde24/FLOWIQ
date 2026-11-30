
import { useEffect, useRef, useState } from 'react';
import type {
  CandlePayload,
  ConnectionState,
  CvdPayload,
  DerivativesPayload,
  DomPayload,
  FeedHealthStatus,
  FootprintPayload,
  HeatmapBucket,
  LiquidationPayload as BaseLiquidationPayload,
  RawTradePayload,
  SignalHistoryItem,
  SignalPayload,
  VolumeProfilePayload,
} from '../types/terminal';


interface EstimatedExposureWindow {
  status: string;
  average_estimated_exposure_usd: number | null;
  latest_estimated_exposure_usd: number | null;
  sample_count: number;
  observed_span_seconds: number;
  basis: string;
}

export interface LiquidationPayload extends BaseLiquidationPayload {
  estimated_exposure_windows?: Partial<Record<'1h' | '4h' | '12h' | '24h', EstimatedExposureWindow>>;
  liquidation_event_totals?: {
    status: string;
    message?: string;
  };
}

const MAX_HEATMAP_BUCKETS = 3600;
const MAX_CANDLES = 3600;
const MAX_RAW_TRADES = 50;
const MAX_SEEN_TRADE_IDS = 2000;

const STALE_THRESHOLD_MS = 6000;
const RECONNECT_DELAY_MS = 2500;

const API_BASE_URL = 'http://127.0.0.1:8000';
const WS_BASE_URL = 'ws://127.0.0.1:8000';

interface HeatmapHistoryResponse {
  status: string;
  instrument: string;
  bucket_interval_ms?: number;
  retention_buckets?: number;
  count?: number;
  buckets?: HeatmapBucket[];
  message?: string;
}

interface CandleHistoryResponse {
  status: string;
  instrument: string;
  timeframe: string;
  interval_ms?: number;
  count?: number;
  candles?: CandlePayload[];
  source?: string;
  timestamp_unit?: string;
  message?: string;
}

interface IncomingWsMessage {
  type: string;
  data?: unknown;
}

export interface UseWebSocketResult {
  isConnected: boolean;
  connectionState: ConnectionState;
  feedHealth: FeedHealthStatus;
  lastMessageAt: number | null;
  domData: DomPayload | null;
  cvdData: CvdPayload | null;
  candles: CandlePayload[];
  footprint: FootprintPayload | null;
  heatmapBuckets: HeatmapBucket[];
  currentMidPrice: number | null;
  signalData: SignalPayload | null;
  vpData: VolumeProfilePayload | null;
  rawTrades: RawTradePayload[];
  signalHistory: SignalHistoryItem[];
  derivativesData: DerivativesPayload | null;
  liquidationData: LiquidationPayload | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isHeatmapBucket(value: unknown): value is HeatmapBucket {
  if (!isRecord(value)) return false;

  return (
    isFiniteNumber(value.timestamp) &&
    isFiniteNumber(value.mid_price) &&
    isRecord(value.bids) &&
    isRecord(value.asks)
  );
}

function isCandlePayload(value: unknown): value is CandlePayload {
  if (!isRecord(value)) return false;

  return (
    isFiniteNumber(value.timestamp) &&
    isFiniteNumber(value.open) &&
    isFiniteNumber(value.high) &&
    isFiniteNumber(value.low) &&
    isFiniteNumber(value.close)
  );
}

function mergeCandleHistory(
  existing: CandlePayload[],
  incoming: CandlePayload[],
): CandlePayload[] {
  const byTimestamp = new Map<number, CandlePayload>();

  for (const candle of incoming) {
    if (isCandlePayload(candle)) {
      byTimestamp.set(candle.timestamp, candle);
    }
  }

  // Existing candles are applied last so live WebSocket updates win
  // if they arrived while the historical HTTP request was in flight.
  for (const candle of existing) {
    if (isCandlePayload(candle)) {
      byTimestamp.set(candle.timestamp, candle);
    }
  }

  return Array.from(byTimestamp.values())
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-MAX_CANDLES);
}

function isRawTradePayload(value: unknown): value is RawTradePayload {
  if (!isRecord(value)) return false;

  return (
    isFiniteNumber(value.timestamp) &&
    isFiniteNumber(value.price) &&
    isFiniteNumber(value.quantity) &&
    value.quantity > 0 &&
    typeof value.side === 'string'
  );
}

/**
 * Merge heatmap history and live buckets by exchange-time bucket timestamp.
 * The incoming array wins on duplicate timestamps.
 */
function mergeHeatmapBuckets(
  existing: HeatmapBucket[],
  incoming: HeatmapBucket[],
): HeatmapBucket[] {
  const byTimestamp = new Map<number, HeatmapBucket>();

  for (const bucket of existing) {
    if (
      bucket &&
      isFiniteNumber(bucket.timestamp)
    ) {
      byTimestamp.set(bucket.timestamp, bucket);
    }
  }

  for (const bucket of incoming) {
    if (
      bucket &&
      isFiniteNumber(bucket.timestamp)
    ) {
      byTimestamp.set(bucket.timestamp, bucket);
    }
  }

  return Array.from(byTimestamp.values())
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-MAX_HEATMAP_BUCKETS);
}

/**
 * Merge candles by timestamp, preventing repeated WebSocket messages
 * from creating duplicate candles.
 */
function mergeCandles(
  existing: CandlePayload[],
  incoming: CandlePayload,
): CandlePayload[] {
  const byTimestamp = new Map<number, CandlePayload>();

  for (const candle of existing) {
    if (isFiniteNumber(candle.timestamp)) {
      byTimestamp.set(candle.timestamp, candle);
    }
  }

  byTimestamp.set(incoming.timestamp, incoming);

  return Array.from(byTimestamp.values())
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-MAX_CANDLES);
}

export function useWebSocket(instrument: string): UseWebSocketResult {
  const [connectionState, setConnectionState] =
    useState<ConnectionState>('connecting');

  const [lastMessageAt, setLastMessageAt] =
    useState<number | null>(null);

  const [lastMarketMessageAt, setLastMarketMessageAt] =
    useState<number | null>(null);

  const [nowTick, setNowTick] = useState<number>(() => Date.now());

  const [domData, setDomData] = useState<DomPayload | null>(null);
  const [cvdData, setCvdData] = useState<CvdPayload | null>(null);
  const [candles, setCandles] = useState<CandlePayload[]>([]);
  const [footprint, setFootprint] = useState<FootprintPayload | null>(null);
  const [heatmapBuckets, setHeatmapBuckets] = useState<HeatmapBucket[]>([]);
  const [currentMidPrice, setCurrentMidPrice] = useState<number | null>(null);
  const [signalData, setSignalData] = useState<SignalPayload | null>(null);
  const [vpData, setVpData] = useState<VolumeProfilePayload | null>(null);
  const [rawTrades, setRawTrades] = useState<RawTradePayload[]>([]);
  const [signalHistory, setSignalHistory] = useState<SignalHistoryItem[]>([]);
  const [derivativesData, setDerivativesData] =
    useState<DerivativesPayload | null>(null);
  const [liquidationData, setLiquidationData] =
    useState<LiquidationPayload | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const disposedRef = useRef<boolean>(false);

  const seenTradeIdsRef = useRef<Set<string>>(new Set());
  const seenTradeQueueRef = useRef<string[]>([]);

  useEffect(() => {
    disposedRef.current = false;

    setDomData(null);
    setCvdData(null);
    setCandles([]);
    setFootprint(null);
    setHeatmapBuckets([]);
    setCurrentMidPrice(null);
    setSignalData(null);
    setVpData(null);
    setRawTrades([]);
    setSignalHistory([]);
    setDerivativesData(null);
    setLiquidationData(null);

    setLastMessageAt(null);
    setLastMarketMessageAt(null);
    setConnectionState('connecting');

    seenTradeIdsRef.current.clear();
    seenTradeQueueRef.current = [];

    let heatmapHistoryAbortController: AbortController | null = null;
    let candleHistoryAbortController: AbortController | null = null;

    // Coalesce high-frequency WebSocket frames into one React commit per
    // animation frame. Every frame is parsed and retained; only UI state
    // publication is batched. Snapshot-style message types keep their latest
    // value, while candle/heatmap/trade streams accumulate all valid records.
    const pending = {
      dom: null as DomPayload | null,
      cvd: null as CvdPayload | null,
      candles: [] as CandlePayload[],
      footprint: null as FootprintPayload | null,
      heatmap: [] as HeatmapBucket[],
      midPrice: null as number | null,
      signal: undefined as SignalPayload | null | undefined,
      volumeProfile: null as VolumeProfilePayload | null,
      rawTrades: [] as RawTradePayload[],
      signalHistory: undefined as SignalHistoryItem[] | undefined,
      derivatives: null as DerivativesPayload | null,
      liquidation: null as LiquidationPayload | null,
      lastMessageAt: null as number | null,
      lastMarketMessageAt: null as number | null,
    };
    let publishFrameId: number | null = null;

    const publishPending = () => {
      publishFrameId = null;
      if (disposedRef.current) return;

      if (pending.dom) setDomData(pending.dom);
      if (pending.cvd) setCvdData(pending.cvd);
      if (pending.candles.length > 0) {
        const batch = pending.candles.splice(0);
        setCandles((current) => mergeCandleHistory(current, batch));
      }
      if (pending.footprint) setFootprint(pending.footprint);
      if (pending.heatmap.length > 0) {
        const batch = pending.heatmap.splice(0);
        setHeatmapBuckets((current) => mergeHeatmapBuckets(current, batch));
      }
      if (pending.midPrice !== null) setCurrentMidPrice(pending.midPrice);
      if (pending.signal !== undefined) setSignalData(pending.signal);
      if (pending.volumeProfile) setVpData(pending.volumeProfile);
      if (pending.rawTrades.length > 0) {
        const batch = pending.rawTrades.splice(0);
        setRawTrades((current) => [...batch.reverse(), ...current].slice(0, MAX_RAW_TRADES));
      }
      if (pending.signalHistory !== undefined) setSignalHistory(pending.signalHistory);
      if (pending.derivatives) setDerivativesData(pending.derivatives);
      if (pending.liquidation) setLiquidationData(pending.liquidation);
      if (pending.lastMessageAt !== null) setLastMessageAt(pending.lastMessageAt);
      if (pending.lastMarketMessageAt !== null) setLastMarketMessageAt(pending.lastMarketMessageAt);

      pending.dom = null;
      pending.cvd = null;
      pending.footprint = null;
      pending.midPrice = null;
      pending.signal = undefined;
      pending.volumeProfile = null;
      pending.signalHistory = undefined;
      pending.derivatives = null;
      pending.liquidation = null;
      pending.lastMessageAt = null;
      pending.lastMarketMessageAt = null;
    };

    const schedulePublish = () => {
      if (publishFrameId === null) {
        publishFrameId = window.requestAnimationFrame(publishPending);
      }
    };

    const clearReconnectTimer = () => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };

    const rememberTrade = (trade: RawTradePayload): boolean => {
      const tradeRecord = trade as unknown as Record<string, unknown>;

      const tradeId =
        tradeRecord.id ??
        tradeRecord.trade_id ??
        tradeRecord.sequence_id;

      const key =
        tradeId !== undefined && tradeId !== null
          ? `${instrument}:${String(tradeId)}`
          : [
              instrument,
              trade.timestamp,
              trade.price,
              trade.quantity,
              trade.side,
            ].join(':');

      if (seenTradeIdsRef.current.has(key)) {
        return false;
      }

      seenTradeIdsRef.current.add(key);
      seenTradeQueueRef.current.push(key);

      while (seenTradeQueueRef.current.length > MAX_SEEN_TRADE_IDS) {
        const oldest = seenTradeQueueRef.current.shift();

        if (oldest) {
          seenTradeIdsRef.current.delete(oldest);
        }
      }

      return true;
    };

    const loadHeatmapHistory = async (socket: WebSocket) => {
      heatmapHistoryAbortController?.abort();

      const controller = new AbortController();
      heatmapHistoryAbortController = controller;

      try {
        const url =
          `${API_BASE_URL}/api/history/heatmap/` +
          `${encodeURIComponent(instrument)}?count=${MAX_HEATMAP_BUCKETS}`;

        const response = await fetch(url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });

        if (!response.ok) {
          throw new Error(
            `Heatmap history request failed (${response.status})`,
          );
        }

        const payload =
          (await response.json()) as HeatmapHistoryResponse;

        if (
          disposedRef.current ||
          controller.signal.aborted ||
          wsRef.current !== socket ||
          !Array.isArray(payload.buckets)
        ) {
          return;
        }

        const validBuckets = payload.buckets.filter(isHeatmapBucket);

        if (validBuckets.length === 0) {
          return;
        }

        // Existing live buckets win if history arrives after live messages.
        setHeatmapBuckets((current) =>
          mergeHeatmapBuckets(validBuckets, current),
        );
      } catch (error) {
        if (
          error instanceof DOMException &&
          error.name === 'AbortError'
        ) {
          return;
        }

        if (
          !disposedRef.current &&
          wsRef.current === socket
        ) {
          console.warn(
            'Unable to hydrate heatmap history:',
            error,
          );
        }
      }
    };

    const loadCandleHistory = async (socket: WebSocket) => {
      candleHistoryAbortController?.abort();

      const controller = new AbortController();
      candleHistoryAbortController = controller;

      try {
        const url =
          `${API_BASE_URL}/api/history/candles/` +
          `${encodeURIComponent(instrument)}?timeframe=1m&limit=1000`;

        const response = await fetch(url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });

        if (!response.ok) {
          throw new Error(
            `Candle history request failed (${response.status})`,
          );
        }

        const payload =
          (await response.json()) as CandleHistoryResponse;

        if (
          disposedRef.current ||
          controller.signal.aborted ||
          wsRef.current !== socket ||
          !Array.isArray(payload.candles)
        ) {
          return;
        }

        const validCandles = payload.candles.filter(isCandlePayload);

        if (validCandles.length === 0) {
          console.info(
            `No recorded historical candles are available for ${instrument}.`,
          );
          return;
        }

        setCandles((current) =>
          mergeCandleHistory(current, validCandles),
        );
      } catch (error) {
        if (
          error instanceof DOMException &&
          error.name === 'AbortError'
        ) {
          return;
        }

        if (
          !disposedRef.current &&
          wsRef.current === socket
        ) {
          console.warn(
            'Unable to hydrate historical candles:',
            error,
          );
        }
      }
    };

    const scheduleReconnect = () => {
      if (disposedRef.current) return;

      clearReconnectTimer();

      reconnectTimerRef.current = window.setTimeout(() => {
        connect(true);
      }, RECONNECT_DELAY_MS);
    };

    const connect = (isRetry: boolean) => {
      if (disposedRef.current) return;

      setConnectionState(
        isRetry ? 'reconnecting' : 'connecting',
      );

      let socket: WebSocket;

      try {
        socket = new WebSocket(
          `${WS_BASE_URL}/ws/${encodeURIComponent(instrument)}`,
        );
      } catch (error) {
        console.error('Unable to create WebSocket:', error);
        setConnectionState('disconnected');
        scheduleReconnect();
        return;
      }

      wsRef.current = socket;

      socket.onopen = () => {
        if (
          disposedRef.current ||
          wsRef.current !== socket
        ) {
          return;
        }

        clearReconnectTimer();
        setConnectionState('connected');

        // Hydrate historical heatmap buckets and recorded 1-minute candles
        // after initial connection and every successful reconnect.
        void loadHeatmapHistory(socket);
        void loadCandleHistory(socket);
      };

      socket.onmessage = (event: MessageEvent<string>) => {
        if (
          disposedRef.current ||
          wsRef.current !== socket
        ) {
          return;
        }

        try {
          const parsed: unknown = JSON.parse(event.data);
          if (!isRecord(parsed) || typeof parsed.type !== 'string') return;

          const message: IncomingWsMessage = {
            type: parsed.type,
            data: parsed.data,
          };
          const data = message.data;
          const receivedAt = Date.now();
          pending.lastMessageAt = receivedAt;

          switch (message.type) {
            case 'dom': {
              if (!isRecord(data)) break;
              pending.dom = data as unknown as DomPayload;
              if (isFiniteNumber(data.mid_price) && data.mid_price > 0) {
                pending.midPrice = data.mid_price;
              }
              pending.lastMarketMessageAt = receivedAt;
              break;
            }
            case 'cvd': {
              if (!isRecord(data)) break;
              pending.cvd = data as unknown as CvdPayload;
              pending.lastMarketMessageAt = receivedAt;
              break;
            }
            case 'candle': {
              if (!isCandlePayload(data)) break;
              pending.candles.push(data);
              pending.lastMarketMessageAt = receivedAt;
              break;
            }
            case 'footprint': {
              if (!isRecord(data)) break;
              pending.footprint = data as unknown as FootprintPayload;
              pending.lastMarketMessageAt = receivedAt;
              break;
            }
            case 'heatmap': {
              if (!isHeatmapBucket(data)) break;
              pending.heatmap.push(data);
              pending.lastMarketMessageAt = receivedAt;
              break;
            }
            case 'mid_price': {
              if (!isRecord(data) || !isFiniteNumber(data.price) || data.price <= 0) break;
              pending.midPrice = data.price;
              pending.lastMarketMessageAt = receivedAt;
              break;
            }
            case 'signal': {
              if (data === null) {
                pending.signal = null;
                break;
              }
              if (!isRecord(data)) break;
              pending.signal = data as unknown as SignalPayload;
              pending.lastMarketMessageAt = receivedAt;
              break;
            }
            case 'volume_profile': {
              if (!isRecord(data)) break;
              pending.volumeProfile = data as unknown as VolumeProfilePayload;
              break;
            }
            case 'raw_trade': {
              if (!isRawTradePayload(data) || !rememberTrade(data)) break;
              pending.rawTrades.push(data);
              // Bound the not-yet-published batch as well as the visible tape.
              if (pending.rawTrades.length > MAX_RAW_TRADES) pending.rawTrades.shift();
              pending.lastMarketMessageAt = receivedAt;
              break;
            }
            case 'signal_history': {
              if (!Array.isArray(data)) break;
              pending.signalHistory = data as SignalHistoryItem[];
              break;
            }
            case 'derivatives': {
              if (!isRecord(data)) break;
              pending.derivatives = data as unknown as DerivativesPayload;
              break;
            }
            case 'liquidation': {
              if (!isRecord(data)) break;
              pending.liquidation = data as unknown as LiquidationPayload;
              pending.lastMarketMessageAt = receivedAt;
              break;
            }
            default:
              break;
          }

          schedulePublish();
        } catch (error) {
          console.error('Failed to process WebSocket message:', error);
        }
      };

      socket.onerror = () => {
        if (
          disposedRef.current ||
          wsRef.current !== socket
        ) {
          return;
        }

        setConnectionState('disconnected');
      };

      socket.onclose = () => {
        if (
          disposedRef.current ||
          wsRef.current !== socket
        ) {
          return;
        }

        setConnectionState('reconnecting');

        heatmapHistoryAbortController?.abort();
        candleHistoryAbortController?.abort();
        scheduleReconnect();
      };
    };

    connect(false);

    return () => {
      disposedRef.current = true;

      if (publishFrameId !== null) {
        window.cancelAnimationFrame(publishFrameId);
        publishFrameId = null;
      }
      clearReconnectTimer();
      heatmapHistoryAbortController?.abort();
      candleHistoryAbortController?.abort();

      if (wsRef.current) {
        const activeSocket = wsRef.current;

        // Detach callbacks before closing so cleanup does not
        // schedule an unwanted reconnect.
        activeSocket.onopen = null;
        activeSocket.onmessage = null;
        activeSocket.onerror = null;
        activeSocket.onclose = null;

        wsRef.current = null;
        activeSocket.close();
      }
    };
  }, [instrument]);

  useEffect(() => {
    const intervalId = window.setInterval(() => {
      setNowTick(Date.now());
    }, 2000);

    return () => window.clearInterval(intervalId);
  }, []);

  const isConnected = connectionState === 'connected';

  const feedHealth: FeedHealthStatus = !isConnected
    ? connectionState === 'reconnecting' ||
      connectionState === 'connecting'
      ? 'degraded'
      : 'offline'
    : lastMarketMessageAt === null
      ? 'degraded'
      : nowTick - lastMarketMessageAt > STALE_THRESHOLD_MS
        ? 'stale'
        : 'healthy';

  return {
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
  };
}
