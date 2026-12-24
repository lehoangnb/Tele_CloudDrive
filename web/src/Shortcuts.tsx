import { t, type Key } from './i18n';
import { createStore, Dialog, Keys } from './ui';

const GROUPS: { title: Key; rows: [Key, ...string[]][] }[] = [
  {
    title: 'keysItems',
    rows: [
      ['open', 'Enter'], ['download', 'D'], ['share', 'L'], ['rename', 'F2'], ['star', 'S'],
      ['keysCopy', 'Ctrl+C'], ['keysCut', 'Ctrl+X'], ['keysPaste', 'Ctrl+V'], ['copyTo', 'C'], ['moveTo', 'M'],
      ['toTrash', 'Delete'], ['keysForever', 'Shift+Delete'], ['keysRestore', 'R'],
    ],
  },
  {
    title: 'keysSelect',
    rows: [['keysArrows', '↑', '↓', '←', '→'], ['keysToggle', 'Space'], ['selectAll', 'Ctrl+A'], ['clearSelection', 'Esc']],
  },
  {
    title: 'newItem',
    rows: [['uploadFiles', 'U'], ['uploadFolder', 'Shift+U'], ['newFolder', 'N'], ['newTextFile', 'T']],
  },
  {
    title: 'keysView',
    rows: [['keysUp', 'Alt+↑'], ['keysMode', 'V'], ['keysHidden', 'H'], ['details', 'I'], ['search', '/'], ['shortcuts', '?']],
  },
];

const shown = createStore(false);
export const showShortcuts = () => shown.set(true);

export function ShortcutsLayer() {
  if (!shown.use()) return null;
  return (
    <Dialog title={t('shortcuts')} wide onClose={() => shown.set(false)}>
      <div className="shortcuts">
        {GROUPS.map((g) => (
          <section key={g.title}>
            <h3>{t(g.title)}</h3>
            <dl>
              {g.rows.map(([label, ...keys]) => (
                <div key={label}>
                  <dt>{t(label)}</dt>
                  <dd>{keys.map((k) => <Keys key={k} of={k} />)}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
      <p className="muted">{t('keysNote')}</p>
    </Dialog>
  );
}
