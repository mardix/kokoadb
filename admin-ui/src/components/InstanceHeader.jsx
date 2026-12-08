import { useAdmin } from '../context/AdminContext.jsx';
import { KokoaIcon } from './KokoaIcon.jsx';

export function InstanceHeader({ title, description, icon, actions, showConnection = true }) {
  const { settings, origin } = useAdmin();
  return (
    <header className="panel instance-page-header">
      <div className="instance-page-identity">
        <span className="instance-page-icon"><KokoaIcon name={icon} className="size-5" /></span>
        <div className="min-w-0">
          <h1>{title}</h1>
          <p>{description}</p>
          {showConnection ? (
            <div className="instance-target">
              <span>{settings.name || 'Connection'}</span>
              <code>{origin}</code>
            </div>
          ) : null}
        </div>
      </div>
      {actions ? <div className="instance-page-actions">{actions}</div> : null}
    </header>
  );
}
