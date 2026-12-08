import { useStore } from '../../store';
import { useT } from '../../i18n';
import { BROWSER_HIBERNATE_MAX_MINUTES, clampHibernateMinutes } from '../../utils/browser-hibernation';

export default function BrowserSettings() {
  const t = useT();
  const { browserPrefs, setBrowserPrefs } = useStore();

  return (
    <div className="settings-section">
      <h3 className="settings-section-title">{t('settings.browser.searchSection', 'Search')}</h3>

      <div className="settings-row">
        <label className="settings-label">{t('settings.browser.defaultSearchEngine', 'Default search engine')}</label>
        <select
          className="settings-select"
          value={browserPrefs.searchEngine}
          onChange={(e) =>
            setBrowserPrefs({
              searchEngine: e.target.value as 'google' | 'duckduckgo' | 'bing' | 'brave',
            })
          }
        >
          <option value="google">Google</option>
          <option value="duckduckgo">DuckDuckGo</option>
          <option value="bing">Bing</option>
          <option value="brave">Brave Search</option>
        </select>
      </div>

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.browser.startupSection', 'Startup')}</h3>

      <div className="settings-row">
        <label className="settings-label">{t('settings.browser.openOnStartup', 'Open browser panel in new workspaces')}</label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={browserPrefs.openOnStartup}
          onChange={(e) => setBrowserPrefs({ openOnStartup: e.target.checked })}
        />
      </div>

      <div className="settings-row">
        <label className="settings-label" htmlFor="browser-default-url">
          {t('settings.browser.defaultUrl', 'Start page')}
        </label>
        <input
          id="browser-default-url"
          type="text"
          className="settings-input"
          value={browserPrefs.defaultUrl}
          onChange={(e) => setBrowserPrefs({ defaultUrl: e.target.value })}
          placeholder="http://localhost:3000"
          spellCheck={false}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.browser.defaultUrlHint',
          'Where a workspace\'s browser panel opens before it has been anywhere. Needs a scheme (http:// or https://). Leave empty for wmux\'s own page. Also settable in ~/.wmux/config.toml as [browser] default-url.',
        )}
      </p>

      <div className="settings-row">
        <label className="settings-label">
          {t('settings.browser.autoOpenDevServer', 'Auto-open dev servers in the browser panel')}
        </label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={browserPrefs.autoOpenDevServer}
          onChange={(e) => setBrowserPrefs({ autoOpenDevServer: e.target.checked })}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.browser.autoOpenDevServerHint',
          'When on, the browser panel navigates to a dev server (Vite, Next, …) on its own the moment one starts. On by default — turn it off and detected ports are still shown on the workspace row, but nothing opens without you. Also settable in ~/.wmux/config.toml as [browser] auto-open.',
        )}
      </p>

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.browser.linksSection', 'Links')}</h3>

      <div className="settings-row">
        <label className="settings-label">
          {t('settings.browser.openLinksExternally', 'Open links in the system browser')}
        </label>
        <input
          type="checkbox"
          className="settings-toggle"
          checked={browserPrefs.openLinksExternally}
          onChange={(e) => setBrowserPrefs({ openLinksExternally: e.target.checked })}
        />
      </div>

      <p className="settings-hint">
        {t(
          'settings.browser.openLinksExternallyHint',
          'Clicked links in terminals and markdown go to your default browser instead of the wmux panel. Ctrl+click always does the opposite.',
        )}
      </p>
      <p className="settings-hint">
        {t(
          'settings.browser.mouseAppLinksHint',
          'In a pane whose program uses the mouse (OpenCode, vim with mouse on), a plain click belongs to that program. Ctrl+click opens the link with the setting above.',
        )}
      </p>

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.browser.memorySection', 'Memory')}</h3>

      <div className="settings-row">
        <label className="settings-label" htmlFor="browser-hibernate-after">
          {t('settings.browser.hibernateAfter', 'Hibernate hidden browsers after (minutes)')}
        </label>
        <input
          id="browser-hibernate-after"
          type="number"
          className="settings-input settings-input--narrow"
          value={browserPrefs.hibernateHiddenAfterMinutes}
          min={0}
          max={BROWSER_HIBERNATE_MAX_MINUTES}
          step={1}
          onChange={(e) => setBrowserPrefs({ hibernateHiddenAfterMinutes: clampHibernateMinutes(e.target.value) })}
        />
      </div>
      <p className="settings-hint">
        {t(
          'settings.browser.hibernateAfterHint',
          'A browser tab or panel you have not looked at for this long closes its page process, and reloads its page when you show it again. Back/Forward survive; scroll position and unsaved form input do not. While hibernated, `wmux browser` commands cannot reach it. 0 keeps every browser loaded.',
        )}
      </p>

      <div className="settings-divider" />
      <h3 className="settings-section-title">{t('settings.browser.devToolsSection', 'Developer Tools')}</h3>

      <div className="settings-row">
        <label className="settings-label">{t('settings.browser.devToolsIcon', 'DevTools icon')}</label>
        <select
          className="settings-select"
          value={browserPrefs.devToolsIcon}
          onChange={(e) =>
            setBrowserPrefs({
              devToolsIcon: e.target.value as 'default' | 'compact' | 'hidden',
            })
          }
        >
          <option value="default">{t('settings.browser.devToolsIcon.default', 'Default')}</option>
          <option value="compact">{t('settings.browser.devToolsIcon.compact', 'Compact')}</option>
          <option value="hidden">{t('settings.browser.devToolsIcon.hidden', 'Hidden')}</option>
        </select>
      </div>
    </div>
  );
}
