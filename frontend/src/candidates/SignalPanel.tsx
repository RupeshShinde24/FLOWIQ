
import { useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import type { SignalHistoryItem, SignalPayload } from '../types/terminal';

interface SignalPanelProps {
  signal: SignalPayload | null;
  history: SignalHistoryItem[];
}

const COLORS = {
  buy: '#089981',
  sell: '#f23645',
  neutral: '#f59e0b',
  muted: 'var(--text-muted)',
};

function isValidNumber(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);

  if (typeof value === 'string' && value.trim() !== '') {
    return Number.isFinite(Number(value));
  }

  return false;
}

function formatPrice(value: unknown): string {
  if (!isValidNumber(value)) return '—';

  return Number(value).toLocaleString('en-US', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 2,
  });
}

function formatPnl(value: unknown): string {
  if (!isValidNumber(value)) return '—';

  const number = Number(value);

  return `${number > 0 ? '+' : ''}${number.toFixed(2)}`;
}

function getDirection(direction?: string | null): 'BUY' | 'SELL' | 'UNKNOWN' {
  const normalized = direction?.toUpperCase();

  if (normalized === 'BUY') return 'BUY';
  if (normalized === 'SELL') return 'SELL';

  return 'UNKNOWN';
}

function getHistoryKey(trade: SignalHistoryItem, index: number): string {
  return `${trade.generated_at ?? 'history'}-${trade.entry}-${trade.exit_price}-${index}`;
}

export function SignalPanel({ signal, history }: SignalPanelProps) {
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);

  const direction = getDirection(signal?.direction);
  const isBuy = direction === 'BUY';
  const isSell = direction === 'SELL';

  const directionColor = isBuy
    ? COLORS.buy
    : isSell
      ? COLORS.sell
      : COLORS.neutral;

  const signalQuality = useMemo(() => {
    if (!signal) {
      return {
        complete: false,
        missing: [],
      };
    }

    const missing: string[] = [];

    if (!isValidNumber(signal.entry)) missing.push('Entry');
    if (!isValidNumber(signal.sl)) missing.push('Stop Loss');
    if (!isValidNumber(signal.tp)) missing.push('Take Profit');

    if (direction === 'UNKNOWN') missing.push('Direction');

    return {
      complete: missing.length === 0,
      missing,
    };
  }, [signal, direction]);

  const invalidationHint = !signal
    ? 'Awaiting directional structure break, delta confirmation, and risk-reward confluence.'
    : isBuy
      ? `The planned BUY setup is invalidated at its stop-loss level of ${formatPrice(signal.sl)}. Monitor for a decisive negative order-flow delta shift as additional confirmation.`
      : isSell
        ? `The planned SELL setup is invalidated at its stop-loss level of ${formatPrice(signal.sl)}. Monitor for a decisive positive order-flow delta shift as additional confirmation.`
        : 'Directional classification is unavailable. Do not interpret this as an actionable BUY or SELL setup.';

  const riskReward = signal?.risk_reward;
  const riskRewardLabel =
    riskReward !== null && riskReward !== undefined && String(riskReward).trim() !== ''
      ? String(riskReward)
      : '—';

  const cardStyle: CSSProperties = {
    backgroundColor: 'var(--bg-elevated)',
    padding: '12px',
  };

  const metricStyle: CSSProperties = {
    minWidth: 0,
    padding: '8px',
    border: '1px solid var(--border-subtle)',
    borderRadius: '5px',
    backgroundColor: 'var(--bg-main)',
  };

  const metricLabelStyle: CSSProperties = {
    color: 'var(--text-muted)',
    fontSize: '0.68rem',
    marginBottom: '5px',
  };

  const metricValueStyle: CSSProperties = {
    fontFamily: 'var(--font-mono)',
    fontWeight: 700,
    fontSize: '0.86rem',
    overflowWrap: 'anywhere',
  };

  return (
    <div
      style={{
        borderTop: '1px solid var(--border-color)',
        display: 'flex',
        flexDirection: 'column',
        minWidth: 0,
      }}
    >
      {/* Active signal */}
      <div style={{ backgroundColor: 'var(--bg-panel)' }}>
        {!signal ? (
          <div
            style={{
              padding: '16px 12px',
              color: 'var(--text-muted)',
              fontSize: '0.82rem',
              textAlign: 'center',
            }}
          >
            <div>Scanning for high-probability 15m macro setups...</div>
            <div
              style={{
                fontSize: '0.72rem',
                opacity: 0.75,
                marginTop: '5px',
              }}
            >
              Waiting for directional confluence
            </div>
          </div>
        ) : (
          <div style={cardStyle}>
            {/* Signal heading */}
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '8px',
                marginBottom: '10px',
                flexWrap: 'wrap',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '7px',
                }}
              >
                <span
                  style={{
                    width: '8px',
                    height: '8px',
                    borderRadius: '50%',
                    backgroundColor: directionColor,
                    boxShadow: `0 0 8px ${directionColor}`,
                  }}
                />

                <span
                  style={{
                    fontWeight: 800,
                    color: directionColor,
                    fontSize: '0.95rem',
                    fontFamily: 'var(--font-mono)',
                  }}
                >
                  {direction} SIGNAL
                </span>
              </div>

              <span
                style={{
                  fontSize: '0.72rem',
                  fontFamily: 'var(--font-mono)',
                  color: 'var(--text-main)',
                  backgroundColor: 'var(--bg-main)',
                  border: '1px solid var(--border-color)',
                  padding: '4px 8px',
                  borderRadius: '4px',
                }}
              >
                R:R {riskRewardLabel}
              </span>
            </div>

            {/* Signal data quality */}
            <div
              style={{
                padding: '6px 8px',
                marginBottom: '10px',
                borderRadius: '4px',
                fontSize: '0.68rem',
                fontWeight: 600,
                color: signalQuality.complete ? COLORS.buy : COLORS.neutral,
                backgroundColor: signalQuality.complete
                  ? 'rgba(8, 153, 129, 0.08)'
                  : 'rgba(245, 158, 11, 0.09)',
                border: `1px solid ${
                  signalQuality.complete
                    ? 'rgba(8, 153, 129, 0.25)'
                    : 'rgba(245, 158, 11, 0.25)'
                }`,
              }}
            >
              {signalQuality.complete
                ? 'Signal fields validated'
                : `Incomplete signal data: ${signalQuality.missing.join(', ')}`}
            </div>

            {/* Entry, stop and target */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                gap: '7px',
                marginBottom: '10px',
              }}
            >
              <div style={metricStyle}>
                <div style={metricLabelStyle}>ENTRY</div>
                <div style={metricValueStyle}>
                  {formatPrice(signal.entry)}
                </div>
              </div>

              <div style={metricStyle}>
                <div style={metricLabelStyle}>STOP LOSS</div>
                <div
                  style={{
                    ...metricValueStyle,
                    color: COLORS.sell,
                  }}
                >
                  {formatPrice(signal.sl)}
                </div>
              </div>

              <div style={metricStyle}>
                <div style={metricLabelStyle}>TAKE PROFIT</div>
                <div
                  style={{
                    ...metricValueStyle,
                    color: COLORS.buy,
                  }}
                >
                  {formatPrice(signal.tp)}
                </div>
              </div>
            </div>

            {/* Evidence */}
            <div
              style={{
                fontSize: '0.74rem',
                color: 'var(--text-main)',
                backgroundColor: 'var(--bg-main)',
                padding: '9px',
                borderRadius: '4px',
                borderLeft: `3px solid ${directionColor}`,
                marginBottom: '8px',
              }}
            >
              <strong>Signal Evidence</strong>

              <div
                style={{
                  marginTop: '5px',
                  lineHeight: 1.5,
                  color: 'var(--text-muted)',
                  overflowWrap: 'anywhere',
                }}
              >
                {signal.evidence || 'No supporting evidence supplied.'}
              </div>
            </div>

            {/* Invalidation */}
            <div
              style={{
                fontSize: '0.7rem',
                color: 'var(--text-muted)',
                backgroundColor: 'var(--bg-main)',
                border: '1px solid var(--border-subtle)',
                padding: '8px',
                borderRadius: '4px',
                lineHeight: 1.45,
              }}
            >
              <strong style={{ color: 'var(--text-main)' }}>
                Invalidation & Monitoring
              </strong>

              <div style={{ marginTop: '4px' }}>
                {invalidationHint}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Daily signal history */}
      {history.length > 0 && (
        <div
          style={{
            borderTop: '1px solid var(--border-color)',
            backgroundColor: 'var(--bg-main)',
          }}
        >
          <button
            type="button"
            onClick={() => setIsHistoryOpen((previous) => !previous)}
            aria-expanded={isHistoryOpen}
            style={{
              width: '100%',
              padding: '9px 12px',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              backgroundColor: 'transparent',
              border: 'none',
              color: 'var(--text-main)',
              cursor: 'pointer',
              fontSize: '0.76rem',
              fontWeight: 700,
            }}
          >
            <span>Today's Signal History ({history.length})</span>
            <span>{isHistoryOpen ? '▲' : '▼'}</span>
          </button>

          {isHistoryOpen && (
            <div
              style={{
                maxHeight: '180px',
                overflowY: 'auto',
                overflowX: 'auto',
                borderTop: '1px solid var(--border-color)',
              }}
            >
              <table
                className="dom-table"
                style={{
                  width: '100%',
                  fontSize: '0.7rem',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                <thead
                  style={{
                    position: 'sticky',
                    top: 0,
                    zIndex: 1,
                    backgroundColor: 'var(--bg-panel)',
                  }}
                >
                  <tr>
                    <th>Dir</th>
                    <th>Entry</th>
                    <th>Exit</th>
                    <th>P&amp;L</th>
                    <th>Result</th>
                  </tr>
                </thead>

                <tbody>
                  {history.map((trade, index) => {
                    const rowKey = getHistoryKey(trade, index);
                    const tradeDirection = getDirection(trade.direction);
                    const isWin = trade.status === 'WIN';
                    const pnl = isValidNumber(trade.pnl_points)
                      ? Number(trade.pnl_points)
                      : null;

                    const tradeColor =
                      tradeDirection === 'BUY'
                        ? COLORS.buy
                        : tradeDirection === 'SELL'
                          ? COLORS.sell
                          : COLORS.neutral;

                    return (
                      <tr
                        key={rowKey}
                        style={{
                          borderBottom: '1px solid var(--border-subtle)',
                        }}
                      >
                        <td
                          style={{
                            color: tradeColor,
                            fontWeight: 700,
                          }}
                        >
                          {tradeDirection}
                        </td>

                        <td>{formatPrice(trade.entry)}</td>

                        <td>{formatPrice(trade.exit_price)}</td>

                        <td
                          style={{
                            color:
                              pnl === null
                                ? COLORS.muted
                                : pnl >= 0
                                  ? COLORS.buy
                                  : COLORS.sell,
                            fontWeight: 700,
                          }}
                        >
                          {pnl === null ? '—' : formatPnl(pnl)}
                        </td>

                        <td
                          style={{
                            color: isWin
                              ? COLORS.buy
                              : trade.status === 'LOSS'
                                ? COLORS.sell
                                : COLORS.muted,
                            fontWeight: 700,
                          }}
                        >
                          {trade.status}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
