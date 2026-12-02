import { useEffect, useState } from 'react';
import type { BotDelivery } from '@duya/agent-protocol/bot-delivery-api';
import { useTranslation } from '@/hooks/useTranslation';

const STATUS_STYLE: Record<string, { bg: string; fg: string }> = {
  delivered: { bg: 'var(--accent-soft, var(--surface-hover))', fg: 'var(--success, var(--accent))' },
  sending: { bg: 'var(--accent-soft, var(--surface-hover))', fg: 'var(--accent, var(--text))' },
  pending: { bg: 'var(--surface-hover)', fg: 'var(--muted)' },
  unknown: { bg: 'var(--warning-soft, rgba(245, 158, 11, 0.12))', fg: 'var(--warning, #f59e0b)' },
  blocked: { bg: 'var(--error-soft, rgba(239, 68, 68, 0.12))', fg: 'var(--error, #ef4444)' },
};

/** Read durable receipts; observing this card never starts or retries work. */
export function BotDeliveryReceipts({ botId }: { botId: string | null }) {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<{ botId: string; rows: readonly BotDelivery[]; failed: boolean } | null>(null);
  useEffect(() => {
    const api = window.electronAPI?.botTurn?.listDeliveries;
    if (!botId || !api) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const rows = await api({ botId });
        if (!cancelled) setSnapshot({ botId, rows, failed: false });
      } catch {
        if (!cancelled) setSnapshot({ botId, rows: [], failed: true });
      } finally {
        if (!cancelled) timer = setTimeout(() => { void refresh(); }, 2_000);
      }
    };
    void refresh();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [botId]);
  if (!snapshot || snapshot.botId !== botId) return null;
  if (snapshot.failed) {
    return (
      <p role="status" className="text-xs px-1" style={{ color: 'var(--muted)' }}>
        {t('bot.delivery.loadFailed')}
      </p>
    );
  }
  if (!snapshot.rows.length) return null;
  return (
    <section aria-label={t('bot.delivery.title')} className="my-3 flex flex-col gap-1.5">
      {snapshot.rows.slice(-20).map((row) => {
        const pill = STATUS_STYLE[row.status] ?? STATUS_STYLE.pending;
        return (
          <details
            key={row.id}
            className="rounded-lg px-3 py-2 text-xs"
            style={{
              border: '1px solid var(--border)',
              backgroundColor: 'var(--surface)',
            }}
          >
            <summary className="flex cursor-pointer items-center justify-between gap-2 list-none" style={{ color: 'var(--text)' }}>
              <span className="truncate font-medium">
                {row.target.platform} · {t(`bot.delivery.${row.status}`)}
              </span>
              <span
                className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium"
                style={{ backgroundColor: pill.bg, color: pill.fg }}
              >
                {t(`bot.delivery.${row.status}`)}
              </span>
            </summary>
            <p className="mt-2 whitespace-pre-wrap" style={{ color: 'var(--muted)' }}>
              {row.outbound.content}
            </p>
            {row.status === 'unknown' && (
              <p className="mt-1.5" style={{ color: 'var(--warning, #f59e0b)' }}>
                {t('bot.delivery.unknownHelp')}
              </p>
            )}
            {row.remoteMessageId && (
              <p className="mt-1.5" style={{ color: 'var(--muted)' }}>
                {t('bot.delivery.receipt')}: {row.remoteMessageId}
              </p>
            )}
          </details>
        );
      })}
    </section>
  );
}
