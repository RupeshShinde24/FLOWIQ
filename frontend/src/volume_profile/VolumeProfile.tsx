import { memo, useMemo } from 'react';
import type { CSSProperties } from 'react';
import type { VolumeProfilePayload } from '../types/terminal';

interface VolumeProfileProps {
  data: VolumeProfilePayload | null;
}

interface ProfileLevel {
  price: number;
  volume: number;
}

const ROOT_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  height: '100%',
  minHeight: 0,
  overflow: 'hidden',
};

const HEADER_STYLE: CSSProperties = {
  padding: '5px 9px',
  borderBottom: '1px solid var(--border-color)',
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  fontSize: '0.75rem',
  fontFamily: 'var(--font-mono)',
  color: 'var(--text-muted)',
};

const LEVELS_CONTAINER_STYLE: CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowY: 'auto',
  padding: '4px 0',
};

const ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  height: '13px',
  fontSize: '0.66rem',
  fontFamily: 'var(--font-mono)',
};

const BAR_CONTAINER_STYLE: CSSProperties = {
  flex: 1,
  display: 'flex',
  alignItems: 'center',
  paddingRight: '8px',
};

const BAR_STYLE: CSSProperties = {
  backgroundColor: 'var(--text-dim)',
  height: '10px',
  borderRadius: '0 2px 2px 0',
  transition: 'width 0.25s ease',
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function normalizeProfileLevels(
  levels: VolumeProfilePayload['levels'],
): ProfileLevel[] {
  if (!Array.isArray(levels)) return [];

  const normalized: ProfileLevel[] = [];

  for (const level of levels) {
    const price = level?.[0];
    const volume = level?.[1];

    if (!isFiniteNumber(price) || !isFiniteNumber(volume)) continue;

    normalized.push({
      price,
      volume: Math.max(0, volume),
    });
  }

  // The backend supplies ascending price levels. Reverse once so the
  // highest price remains at the top, as in the original component.
  normalized.reverse();
  return normalized;
}

function VolumeProfileComponent({ data }: VolumeProfileProps) {
  const levels = useMemo(
    () => normalizeProfileLevels(data?.levels),
    [data?.levels],
  );

  const maxVolume = useMemo(() => {
    let maximum = 0;

    // A single pass avoids creating a mapped array and spreading every
    // volume into Math.max (which can exceed the argument limit).
    for (const level of levels) {
      if (level.volume > maximum) maximum = level.volume;
    }

    return maximum > 0 ? maximum : 1;
  }, [levels]);

  if (!data) {
    return <div className="loading">Waiting for volume profile data...</div>;
  }

  if (data.status !== 'ok' || levels.length === 0) {
    return (
      <div className="empty-state">
        Volume profile not yet populated for current window.
      </div>
    );
  }

  // Store validated optional values in narrowed locals. TypeScript does not
  // preserve property narrowing through a separate boolean flag in JSX callbacks.
  const poc = isFiniteNumber(data.poc) ? data.poc : null;
  const val = isFiniteNumber(data.val) ? data.val : null;
  const vah = isFiniteNumber(data.vah) ? data.vah : null;
  const hasValueArea = val !== null && vah !== null;

  return (
    <div style={ROOT_STYLE}>
      <div style={HEADER_STYLE}>
        <span>
          POC:{' '}
          <strong style={{ color: 'var(--color-warning)' }}>
            {poc !== null ? poc.toFixed(1) : '-'}
          </strong>
        </span>
        <span>
          VA:{' '}
          {hasValueArea
            ? `${val.toFixed(1)} - ${vah.toFixed(1)}`
            : '-'}
        </span>
      </div>

      <div style={LEVELS_CONTAINER_STYLE}>
        {levels.map((level) => {
          const widthPct = Math.min(
            Math.max((level.volume / maxVolume) * 100, 0),
            100,
          );

          const isPOC = poc !== null && level.price === poc;
          const inVA =
            hasValueArea &&
            val !== null &&
            vah !== null &&
            level.price >= val &&
            level.price <= vah;

          let barColor = 'var(--text-dim)';
          if (isPOC) barColor = 'var(--color-warning)';
          else if (inVA) barColor = 'var(--color-highlight)';

          return (
            <div key={level.price} style={ROW_STYLE}>
              <div
                style={{
                  width: '68px',
                  textAlign: 'right',
                  paddingRight: '8px',
                  color: isPOC ? 'var(--text-main)' : 'var(--text-muted)',
                  fontWeight: isPOC ? 700 : 400,
                }}
              >
                {level.price.toFixed(1)}
              </div>
              <div style={BAR_CONTAINER_STYLE}>
                <div
                  style={{
                    ...BAR_STYLE,
                    width: `${widthPct}%`,
                    backgroundColor: barColor,
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const VolumeProfile = memo(VolumeProfileComponent);
