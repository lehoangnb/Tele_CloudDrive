import { useQuery } from '@tanstack/react-query';
import { Download, History, Info, RotateCcw, Trash2, X } from 'lucide-react';
import { api, refresh, startDownload, type Item, type ItemDetails } from './api';
import { bytes, whenFull } from './format';
import { hasKey, t } from './i18n';
import { StorageMark, Thumb } from './ItemList';
import { kindOf, KindIcon } from './kinds';
import { attempt, confirm, Empty, IconButton } from './ui';

export function DetailsPanel({ item, count, onClose }: { item: Item | null; count: number; onClose: () => void }) {
  const q = useQuery({
    queryKey: ['details', item?.id],
    queryFn: () => api<ItemDetails>('GET', `/api/nodes/${item!.id}`),
    enabled: !!item,
  });
  const d = q.data;
  // Counting a large folder takes a moment.
  const pending = q.isError ? '–' : '…';
  return (
    <aside className="details" aria-label={t('details')}>
      <header>
        {item ? <><KindIcon item={item} size={19} /><strong className="clip" title={item.name}>{item.name}</strong></> : <strong>{t('details')}</strong>}
        <IconButton icon={X} label={t('close')} onClick={onClose} />
      </header>
      {!item ? (
        <Empty icon={Info} title={count ? t('selectedN', { n: count }) : t('details')} text={count ? undefined : t('detailsHint')} />
      ) : (
        <>
          {item.type === 'file' && <div className="shot" data-kind={kindOf(item)}><Thumb key={item.id} item={item} src={`/api/files/${item.id}/thumb`} /></div>}
          <dl>
            {item.type === 'file' ? (
              <>
                <dt>{t('size')}</dt><dd>{bytes(item.size)}</dd>
                <dt>{t('type')}</dt><dd>{item.mime}</dd>
                <dt>{t('storedOn')}</dt>
                <dd>
                  <StorageMark item={item} />{' '}
                  {item.target
                    ? `${t(item.target === 'telegram' ? 'sendingToTelegram' : 'bringingBack')}${item.progress != null ? ` ${Math.round(item.progress * 100)}%` : ''}`
                    : t(item.storage!)}
                  {item.target && item.transferError && <small className="field-error">{t('transferRetrying', { e: item.transferError })}</small>}
                </dd>
                <dt>{t('encryption')}</dt><dd>{t(item.encrypted ? 'encryptedYes' : 'encryptedNo')}</dd>
              </>
            ) : (
              <>
                <dt>{t('contains')}</dt><dd>{d?.stats ? t('containsN', { f: d.stats.files, d: d.stats.folders }) : pending}</dd>
                <dt>{t('size')}</dt><dd>{d?.stats ? bytes(d.stats.bytes) : pending}</dd>
              </>
            )}
            {item.type === 'folder' && item.external && <><dt>{t('storedOn')}</dt><dd>{t('external')}</dd></>}
            <dt>{t('owner')}</dt><dd>{item.ownerName}</dd>
            <dt>{t('modified')}</dt><dd>{whenFull(item.updatedAt)}</dd>
            <dt>{t('created')}</dt><dd>{whenFull(item.createdAt)}</dd>
          </dl>
          {!!d?.versions.length && (
            <section>
              <h3><History size={16} />{t('versions')}</h3>
              <ul className="versions">
                {d.versions.map((v) => (
                  <li key={v.id}>
                    <span>{whenFull(v.createdAt)}<small>{bytes(v.size)}</small></span>
                    <IconButton icon={Download} size={16} label={t('download')} onClick={() => startDownload(`/api/files/${item.id}/versions/${v.id}`)} />
                    {item.role !== 'viewer' && !item.trashedAt && (
                      <>
                        <IconButton icon={RotateCcw} size={16} label={t('restore')} onClick={() => void attempt(async () => (await api('POST', `/api/files/${item.id}/versions/${v.id}/restore`), refresh()))} />
                        <IconButton
                          icon={Trash2}
                          size={16}
                          label={t('delete')}
                          onClick={async () => {
                            if (await confirm(t('confirmDelete', { n: 1 }), t('cannotUndo'), t('delete'))) {
                              await attempt(async () => (await api('DELETE', `/api/files/${item.id}/versions/${v.id}`), refresh()));
                            }
                          }}
                        />
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {!!d?.activity.length && (
            <section>
              <h3>{t('activity')}</h3>
              <ul className="activity">
                {d.activity.map((a, i) => {
                  const key = `act_${a.action}`;
                  return <li key={i}><span><b>{a.userName}</b> {hasKey(key) ? t(key, { x: a.detail }) : a.action}</span><small>{whenFull(a.createdAt)}</small></li>;
                })}
              </ul>
            </section>
          )}
        </>
      )}
    </aside>
  );
}
