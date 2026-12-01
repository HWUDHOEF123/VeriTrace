import { CaseDialog } from '../cases/CaseDialog';
import { Kbd } from '../components/ui';
import { workspace } from '../i18n/zh-CN/workspace';
import { selectWorkspaceMode } from '../store/selectors/workspaceMode';
import { useWorkbenchStore } from '../store/workbenchStore';
import { shortcuts } from './shortcuts';

export function ShortcutHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { kind } = useWorkbenchStore(selectWorkspaceMode);
  if (!open) return null;
  return <CaseDialog title={workspace.shortcuts.title} onClose={onClose}>
    <div className="vt-dialog-body vt-shortcut-help">
      {Object.entries(workspace.shortcuts.scopes).map(([scope, title]) => {
        const available = shortcuts.filter(item => item.scope === scope && item.modes.includes(kind));
        return available.length > 0 && <section key={scope}>
          <h3>{title}</h3>
          <dl>
            {available.map(item => <div key={item.key}>
              <dt>{item.label}</dt>
              <dd>{item.keys.map(key => <Kbd key={key}>{key}</Kbd>)}</dd>
            </div>)}
          </dl>
        </section>;
      })}
    </div>
  </CaseDialog>;
}
