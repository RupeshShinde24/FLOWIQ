import { memo, useEffect, useMemo, useRef } from 'react';
import type { CSSProperties } from 'react';
import type { RawTradePayload } from '../types/terminal';

interface TradeTapeProps {
  trades: RawTradePayload[];
}

type TradeSide = 'buy' | 'sell' | 'unknown';

const COLORS = {
  buy: '#089981',
  sell: '#f23645',
  unknown: '#94a3b8',
  highlight: '#f59e0b',
} as const;

const IST_TIME_FORMATTER = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const QUANTITY_FORMATTER = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const CELL_STYLE: CSSProperties = {
  padding: '3px 6px',
  fontFamily: 'var(--font-mono)',
  fontSize: '0.68rem',
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
};

const TIME_CELL_STYLE: CSSProperties = {
  ...CELL_STYLE,
  textAlign: 'left',
  paddingLeft: '12px',
  color: 'var(--text-muted)',
  fontSize: '0.68rem',
};

const TABLE_STYLE: CSSProperties = {
  width: '100%',
  borderCollapse: 'collapse',
  tableLayout: 'fixed',
};

const HEADER_STYLE: CSSProperties = {
  position: 'sticky',
  top: 0,
  backgroundColor: 'var(--bg-panel)',
  zIndex: 2,
};

function getSide(side: unknown): TradeSide {
  if (typeof side !== 'string') return 'unknown';
  const normalized = side.toLowerCase();
  if (normalized === 'buy') return 'buy';
  if (normalized === 'sell') return 'sell';
  return 'unknown';
}

function formatTradeTime(value: number): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  return `${IST_TIME_FORMATTER.format(date)}.${String(date.getMilliseconds()).padStart(3, '0')}`;
}

function getAggressorSource(trade: RawTradePayload): string {
  if (trade.aggressor_source === 'exchange_confirmed') return 'Exchange confirmed';
  if (trade.aggressor_source === 'provider_supplied') return 'Provider supplied';
  if (trade.aggressor_source === 'estimated') return 'Estimated';
  return 'Unknown source';
}

function getPercentile(values: number[], percentile: number): number {
  if (values.length === 0) return Infinity;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(percentile * sorted.length) - 1)
  );
  return sorted[index];
}

function isValidTrade(trade: RawTradePayload): boolean {
  return (
    typeof trade.timestamp === 'number' &&
    Number.isFinite(trade.timestamp) &&
    trade.timestamp > 0 &&
    typeof trade.price === 'number' &&
    Number.isFinite(trade.price) &&
    trade.price > 0 &&
    typeof trade.quantity === 'number' &&
    Number.isFinite(trade.quantity) &&
    trade.quantity > 0
  );
}

function TradeTapeComponent({ trades }: TradeTapeProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const wasAtTopRef = useRef(true);

  const validTrades = useMemo(
    () => (Array.isArray(trades) ? trades.filter(isValidTrade) : []),
    [trades]
  );

  const largeTradeThreshold = useMemo(
    () => getPercentile(validTrades.map((trade) => trade.quantity), 0.9),
    [validTrades]
  );

  // Keep the live feed pinned only when the user was already at the top.
  useEffect(() => {
    const container = containerRef.current;
    if (container && wasAtTopRef.current) container.scrollTop = 0;
  }, [validTrades]);

  const handleScroll = () => {
    const container = containerRef.current;
    if (container) wasAtTopRef.current = container.scrollTop <= 2;
  };

  if (validTrades.length === 0) {
    return <div className="loading">Waiting for live trades...</div>;
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        overflow: 'hidden',
      }}
    >
      <div
        ref={containerRef}
        onScroll={handleScroll}
        className="of-trade-rows"
      >
        <table className="dom-table" style={TABLE_STYLE}>
        <thead style={HEADER_STYLE}>
          <tr>
            <th style={{ textAlign: 'left', paddingLeft: '12px', width: '34%' }}>Time (IST)</th>
            <th style={{ textAlign: 'right', width: '25%' }}>Price</th>
            <th style={{ textAlign: 'center', width: '16%' }}>Side</th>
            <th style={{ textAlign: 'right', paddingRight: '12px', width: '25%' }}>Size</th>
          </tr>
        </thead>
        <tbody>
          {validTrades.map((trade, idx) => {
            const side = getSide(trade.side);
            const color = COLORS[side];
            const isLargeTrade =
              validTrades.length >= 10 && trade.quantity >= largeTradeThreshold;
            const sideLabel = side === 'buy' ? 'BUY' : side === 'sell' ? 'SELL' : 'UNKNOWN';
            const rowKey = [
              trade.timestamp,
              trade.price,
              trade.quantity,
              side,
              idx,
            ].join('-');

            return (
              <tr
                key={rowKey}
                title={`${sideLabel} | ${getAggressorSource(trade)}${isLargeTrade ? ' | Relative large trade' : ''}`}
                style={{
                  borderBottom: '1px solid var(--border-subtle)',
                  backgroundColor: isLargeTrade ? 'rgba(245, 158, 11, 0.055)' : 'transparent',
                  height: '23px',
                }}
              >
                <td
                  style={{
                    ...TIME_CELL_STYLE,
                  }}
                >
                  {formatTradeTime(trade.timestamp)}
                </td>
                <td
                  style={{
                    ...CELL_STYLE,
                    textAlign: 'right',
                    color,
                    fontWeight: 700,
                  }}
                >
                  {trade.price.toFixed(1)}
                </td>
                <td
                  style={{
                    ...CELL_STYLE,
                    textAlign: 'center',
                    color,
                    fontWeight: 700,
                    fontSize: '0.64rem',
                  }}
                >
                  {sideLabel}
                </td>
                <td
                  style={{
                    ...CELL_STYLE,
                    textAlign: 'right',
                    paddingRight: '12px',
                    color: isLargeTrade ? COLORS.highlight : color,
                    fontWeight: 700,
                  }}
                >
                  {isLargeTrade && (
                    <span aria-label="Relatively large trade" style={{ marginRight: '4px' }}>◆</span>
                  )}
                  {QUANTITY_FORMATTER.format(trade.quantity)}
                </td>
              </tr>
            );
          })}
        </tbody>
        </table>
      </div>

      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '6px',
          flexWrap: 'wrap',
          padding: '5px 10px',
          borderTop: '1px solid var(--border-color)',
          color: 'var(--text-muted)',
          fontSize: '0.62rem',
          fontFamily: 'var(--font-mono)',
        }}
      >
        <span>{validTrades.length} valid trades</span>
        <span style={{ display: 'flex', gap: '9px' }}>
          <span style={{ color: COLORS.buy }}>● Buy</span>
          <span style={{ color: COLORS.sell }}>● Sell</span>
          <span style={{ color: COLORS.unknown }}>● Unknown</span>
        </span>
        <span style={{ color: COLORS.highlight }}>◆ Relative large trade</span>
      </div>
    </div>
  );
}

export const TradeTape = memo(TradeTapeComponent);
