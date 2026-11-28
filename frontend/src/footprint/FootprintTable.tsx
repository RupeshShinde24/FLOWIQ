import { memo, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import type { FootprintPayload } from '../types/terminal';

type ViewMode = 'bid_ask' | 'total' | 'delta';

interface FootprintTableProps {
  data: FootprintPayload | null;
}

interface NormalizedLevel {
  price: number;
  bid_vol: number;
  ask_vol: number;
  delta: number;
  total_volume: number;
  buy_imbalance: boolean;
  sell_imbalance: boolean;
}

interface LevelStats {
  maxBid: number;
  maxAsk: number;
  maxTotal: number;
  maxAbsDelta: number;
}

const COLORS = {
  buy: '#089981',
  sell: '#f23645',
  neutral: '#64748b',
  buyBackground: 'rgba(8, 153, 129, 0.20)',
  sellBackground: 'rgba(242, 54, 69, 0.20)',
  unknown: '#f59e0b',
} as const;

const VOLUME_FORMATTER = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const ROOT_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  height: '100%',
  minHeight: 0,
  overflow: 'hidden',
};

const HEADER_STYLE: CSSProperties = {
  position: 'sticky',
  top: 0,
  zIndex: 2,
  backgroundColor: 'var(--bg-panel)',
};

const CELL_STYLE: CSSProperties = {
  position: 'relative',
  overflow: 'hidden',
  whiteSpace: 'nowrap',
  fontFamily: 'var(--font-mono)',
  fontVariantNumeric: 'tabular-nums',
  padding: '3px 6px',
};

const PRICE_STYLE: CSSProperties = {
  ...CELL_STYLE,
  color: 'var(--text-main)',
  fontWeight: 700,
  textAlign: 'center',
};

const TABLE_STYLE: CSSProperties = {
  width: '100%',
  borderCollapse: 'collapse',
  fontSize: '0.68rem',
  fontVariantNumeric: 'tabular-nums',
};

const SUMMARY_STYLE: CSSProperties = {
  padding: '8px 10px',
  borderBottom: '1px solid var(--border-color)',
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  gap: '8px',
  flexWrap: 'wrap',
  backgroundColor: 'rgba(15, 23, 42, 0.25)',
};

const SUMMARY_ITEMS_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '12px',
  flexWrap: 'wrap',
  fontFamily: 'var(--font-mono)',
  fontSize: '0.75rem',
};

const VIEW_SELECT_STYLE: CSSProperties = {
  backgroundColor: 'var(--bg-main)',
  color: 'var(--text-main)',
  border: '1px solid var(--border-color)',
  padding: '4px 7px',
  borderRadius: '4px',
  fontSize: '0.72rem',
  cursor: 'pointer',
};

const TABLE_CONTAINER_STYLE: CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowY: 'auto',
  overflowX: 'auto',
};

const ROW_STYLE: CSSProperties = {
  borderBottom: '1px solid var(--border-subtle)',
  height: '23px',
};

const LEGEND_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexWrap: 'wrap',
  gap: '12px',
  padding: '6px 8px',
  borderTop: '1px solid var(--border-color)',
  color: 'var(--text-muted)',
  fontSize: '0.64rem',
  fontFamily: 'var(--font-mono)',
};

const DELTA_BAR_TRACK_STYLE: CSSProperties = {
  width: '45px',
  height: '5px',
  borderRadius: '3px',
  backgroundColor: 'rgba(100, 116, 139, 0.18)',
  overflow: 'hidden',
  display: 'flex',
};

const DELTA_CONTENT_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: '6px',
};

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, value)
    : 0;
}

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : 0;
}

function formatVolume(value: number): string {
  return VOLUME_FORMATTER.format(value);
}

function formatDelta(value: number): string {
  return `${value > 0 ? '+' : ''}${formatVolume(value)}`;
}

function deltaColor(value: number): string {
  if (value > 0) return COLORS.buy;
  if (value < 0) return COLORS.sell;
  return COLORS.neutral;
}

function intensityBackground(
  color: string,
  percentage: number,
  direction: 'left' | 'right' = 'left',
): string {
  const width = Math.max(0, Math.min(100, percentage));
  if (width <= 0) return 'transparent';

  const start = direction === 'left' ? 'left' : 'right';
  return `linear-gradient(to ${start}, ${color} ${width}%, transparent ${width}%)`;
}

function normalizeLevels(data: FootprintPayload | null): NormalizedLevel[] {
  if (!data || !Array.isArray(data.levels)) return [];

  const result: NormalizedLevel[] = [];

  for (const level of data.levels) {
    if (!Number.isFinite(level.price) || level.price <= 0) continue;

    const bidVolume = finiteNonNegative(level.bid_vol);
    const askVolume = finiteNonNegative(level.ask_vol);

    // Preserve the backend convention:
    // ask volume = aggressive buying; bid volume = aggressive selling.
    const calculatedDelta = askVolume - bidVolume;

    result.push({
      price: level.price,
      bid_vol: bidVolume,
      ask_vol: askVolume,
      delta: Number.isFinite(level.delta) ? level.delta : calculatedDelta,
      total_volume: bidVolume + askVolume,
      buy_imbalance: Boolean(level.buy_imbalance),
      sell_imbalance: Boolean(level.sell_imbalance),
    });
  }

  return result;
}

function calculateLevelStats(levels: NormalizedLevel[]): LevelStats {
  let maxBid = 0;
  let maxAsk = 0;
  let maxTotal = 0;
  let maxAbsDelta = 0;

  // One pass avoids four temporary arrays and spread-argument expansion.
  for (const level of levels) {
    if (level.bid_vol > maxBid) maxBid = level.bid_vol;
    if (level.ask_vol > maxAsk) maxAsk = level.ask_vol;
    if (level.total_volume > maxTotal) maxTotal = level.total_volume;

    const absDelta = Math.abs(level.delta);
    if (absDelta > maxAbsDelta) maxAbsDelta = absDelta;
  }

  return { maxBid, maxAsk, maxTotal, maxAbsDelta };
}

function FootprintTableComponent({ data }: FootprintTableProps) {
  const [viewMode, setViewMode] = useState<ViewMode>('bid_ask');

  const levels = useMemo(() => normalizeLevels(data), [data]);
  const stats = useMemo(() => calculateLevelStats(levels), [levels]);

  if (!data) {
    return <div className="loading">Waiting for footprint stream...</div>;
  }

  const totalVolume = finiteNonNegative(data.total_volume);
  const totalDelta = finiteNumber(data.delta);
  const unknownVolume = finiteNonNegative(
    'unknown_volume' in data ? data.unknown_volume : 0,
  );

  if (levels.length === 0) {
    return (
      <div className="empty-state" style={{ padding: '14px' }}>
        <div>No classified footprint price levels.</div>
        {unknownVolume > 0 && (
          <div
            style={{
              marginTop: '8px',
              color: COLORS.unknown,
              fontFamily: 'var(--font-mono)',
              fontSize: '0.75rem',
            }}
          >
            Unclassified aggressor volume: {formatVolume(unknownVolume)}
          </div>
        )}
      </div>
    );
  }

  return (
    <div style={ROOT_STYLE}>
      <div style={SUMMARY_STYLE}>
        <div style={SUMMARY_ITEMS_STYLE}>
          <span>
            <span style={{ color: 'var(--text-muted)' }}>Vol: </span>
            <strong>{formatVolume(totalVolume)}</strong>
          </span>

          <span style={{ color: deltaColor(totalDelta), fontWeight: 700 }}>
            Δ {formatDelta(totalDelta)}
          </span>

          {unknownVolume > 0 && (
            <span
              title="Volume whose aggressor side could not be established"
              style={{ color: COLORS.unknown, fontSize: '0.68rem' }}
            >
              Unknown: {formatVolume(unknownVolume)}
            </span>
          )}
        </div>

        <select
          value={viewMode}
          onChange={(event) => setViewMode(event.target.value as ViewMode)}
          aria-label="Footprint view mode"
          style={VIEW_SELECT_STYLE}
        >
          <option value="bid_ask">Bid x Ask</option>
          <option value="total">Total Vol</option>
          <option value="delta">Delta</option>
        </select>
      </div>

      <div style={TABLE_CONTAINER_STYLE}>
        <table className="dom-table" style={TABLE_STYLE}>
          <thead style={HEADER_STYLE}>
            {viewMode === 'bid_ask' && (
              <tr>
                <th style={{ textAlign: 'right' }}>Bid / Sell</th>
                <th style={{ textAlign: 'center' }}>Price</th>
                <th style={{ textAlign: 'left' }}>Ask / Buy</th>
                <th style={{ textAlign: 'right' }}>Delta</th>
              </tr>
            )}

            {viewMode === 'total' && (
              <tr>
                <th style={{ textAlign: 'right' }}>Total Vol</th>
                <th style={{ textAlign: 'center' }}>Price</th>
                <th style={{ textAlign: 'right' }}>Delta</th>
              </tr>
            )}

            {viewMode === 'delta' && (
              <tr>
                <th style={{ textAlign: 'center' }}>Price</th>
                <th style={{ textAlign: 'right' }}>Delta</th>
              </tr>
            )}
          </thead>

          <tbody>
            {levels.map((level) => {
              const bidIntensity = stats.maxBid > 0
                ? (level.bid_vol / stats.maxBid) * 100
                : 0;
              const askIntensity = stats.maxAsk > 0
                ? (level.ask_vol / stats.maxAsk) * 100
                : 0;
              const totalIntensity = stats.maxTotal > 0
                ? (level.total_volume / stats.maxTotal) * 100
                : 0;
              const deltaIntensity = stats.maxAbsDelta > 0
                ? (Math.abs(level.delta) / stats.maxAbsDelta) * 100
                : 0;

              const bidStyle: CSSProperties = {
                ...CELL_STYLE,
                textAlign: 'right',
                color: level.sell_imbalance ? '#ffffff' : COLORS.sell,
                fontWeight: level.sell_imbalance ? 700 : 500,
                background: intensityBackground(
                  level.sell_imbalance
                    ? 'rgba(242, 54, 69, 0.42)'
                    : COLORS.sellBackground,
                  bidIntensity,
                  'right',
                ),
              };

              const askStyle: CSSProperties = {
                ...CELL_STYLE,
                textAlign: 'left',
                color: level.buy_imbalance ? '#ffffff' : COLORS.buy,
                fontWeight: level.buy_imbalance ? 700 : 500,
                background: intensityBackground(
                  level.buy_imbalance
                    ? 'rgba(8, 153, 129, 0.42)'
                    : COLORS.buyBackground,
                  askIntensity,
                  'left',
                ),
              };

              const deltaStyle: CSSProperties = {
                ...CELL_STYLE,
                textAlign: 'right',
                color: deltaColor(level.delta),
                fontWeight: 700,
                background: intensityBackground(
                  level.delta >= 0
                    ? 'rgba(8, 153, 129, 0.20)'
                    : 'rgba(242, 54, 69, 0.20)',
                  deltaIntensity,
                  'right',
                ),
              };

              return (
                <tr key={level.price} style={ROW_STYLE}>
                  {viewMode === 'bid_ask' && (
                    <>
                      <td style={bidStyle}>
                        {level.bid_vol > 0 ? formatVolume(level.bid_vol) : '—'}
                      </td>
                      <td style={PRICE_STYLE}>{level.price.toFixed(1)}</td>
                      <td style={askStyle}>
                        {level.ask_vol > 0 ? formatVolume(level.ask_vol) : '—'}
                      </td>
                      <td style={deltaStyle}>{formatDelta(level.delta)}</td>
                    </>
                  )}

                  {viewMode === 'total' && (
                    <>
                      <td
                        style={{
                          ...CELL_STYLE,
                          textAlign: 'right',
                          color: 'var(--text-main)',
                          background: intensityBackground(
                            'rgba(56, 189, 248, 0.22)',
                            totalIntensity,
                            'right',
                          ),
                        }}
                      >
                        {formatVolume(level.total_volume)}
                      </td>
                      <td style={PRICE_STYLE}>{level.price.toFixed(1)}</td>
                      <td style={deltaStyle}>{formatDelta(level.delta)}</td>
                    </>
                  )}

                  {viewMode === 'delta' && (
                    <>
                      <td style={PRICE_STYLE}>{level.price.toFixed(1)}</td>
                      <td style={{ ...deltaStyle, minWidth: '110px' }}>
                        <div style={DELTA_CONTENT_STYLE}>
                          <div
                            style={{
                              ...DELTA_BAR_TRACK_STYLE,
                              justifyContent: level.delta >= 0
                                ? 'flex-end'
                                : 'flex-start',
                            }}
                          >
                            <div
                              style={{
                                width: `${deltaIntensity}%`,
                                height: '100%',
                                backgroundColor: deltaColor(level.delta),
                                borderRadius: '3px',
                              }}
                            />
                          </div>
                          <span>{formatDelta(level.delta)}</span>
                        </div>
                      </td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div style={LEGEND_STYLE}>
        <span style={{ color: COLORS.sell }}>■ Bid / Sell</span>
        <span style={{ color: COLORS.buy }}>■ Ask / Buy</span>
        <span style={{ color: COLORS.unknown }}>■ Unknown</span>
        <span>Intensity = relative volume</span>
      </div>
    </div>
  );
}

export const FootprintTable = memo(FootprintTableComponent);
