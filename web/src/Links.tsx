import { useQuery } from '@tanstack/react-query';
import { Copy, Link2, Settings2, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { api, refresh, type Link } from './api';
import { t } from './i18n';
import { KindIcon } from './kinds';
import { LinkFacts, linkUrl, ShareDialog } from './ShareDialog';
import { attempt, Button, confirm, copyText, Empty, IconButton, LoadError } from './ui';

type Mine = Link & { node: { id: string; name: string; type: string; mime: string } };

export function LinksPage() {
  const q = useQuery({ queryKey: ['links'], queryFn: () => api<Mine[]>('GET', '/api/links') });
  const [editing, setEditing] = useState<Mine['node'] | null>(null);
  return (
    <div className="explorer">
      <main className="content">
        <div className="bar"><h1 className="page-title">{t('links')}</h1></div>
        {q.isError && <LoadError error={q.error} retry={() => void q.refetch()} />}
        {q.data && !q.data.length && <Empty icon={Link2} title={t('emptyLinks')} text={t('emptyLinksText')} />}
        <ul className="my-links">
          {q.data?.map((l) => (
            <li key={l.id}>
              <KindIcon item={l.node} />
              <div><span className="clip name">{l.node.name}</span><LinkFacts link={l} /></div>
              <Button icon={Copy} onClick={() => void copyText(linkUrl(l), 'linkCopied')}>{t('copyLink')}</Button>
              <IconButton icon={Settings2} label={t('linkOptions')} onClick={() => setEditing(l.node)} />
              <IconButton icon={Trash2} label={t('deleteLink')} onClick={async () => {
                if (await confirm(t('confirmDeleteLink'), t('confirmDeleteLinkText'), t('deleteLink'))) {
                  await attempt(async () => (await api('DELETE', `/api/links/${l.id}`), refresh()));
                }
              }} />
            </li>
          ))}
        </ul>
      </main>
      {editing && <ShareDialog item={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}
