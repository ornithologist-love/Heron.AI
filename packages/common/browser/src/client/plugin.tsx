import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import { IconGlobeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SidebarTab, TabComponentProps } from 'dsh-better-sidebar/client/service'
import { BrowserTab } from './BrowserTab.tsx'
import { BrowserPage } from './browser-page.ts'
import { nativeBrowserBridge } from './bridge.ts'
import { de, en, es, fr, ja, pt, ru, zh } from './locales.ts'

const kind = 'browser'
const namespace = 'commonBrowser'

export const inject = ['betterSidebar', 'locale']

function newBrowserId(): string {
  const unique = crypto.randomUUID?.()
    ?? Array.from(crypto.getRandomValues(new Uint32Array(4)), part => part.toString(36)).join('-')
  return `browser:${unique}`
}

function pageKey(sessionId: string, tabId: string): string {
  return JSON.stringify([sessionId, tabId])
}

function seedUrl(tab: SidebarTab): string | undefined {
  const params = tab.meta
  return tab.path ?? (params && typeof params === 'object' && 'url' in params && typeof params.url === 'string' ? params.url : undefined)
}

export function apply(ctx: Context): void {
  const bridge = nativeBrowserBridge()
  if (bridge === undefined) return
  const sidebar = ctx.betterSidebar
  const pages = new Map<string, { page: BrowserPage; tabId: string; sessionId: string }>()
  const t = ctx.locale.bind(namespace)
  let unobserveStore: (() => void) | undefined
  const disposePage = (key: string): void => {
    const entry = pages.get(key)
    pages.delete(key)
    entry?.page.dispose()
  }
  const getPage = ({ tab, scope: { sessionId }, store }: TabComponentProps): BrowserPage => {
    const key = pageKey(sessionId, tab.id)
    const existing = pages.get(key)
    if (existing !== undefined) return existing.page
    const page = new BrowserPage(bridge, newBrowserId(), seedUrl(tab), title => sidebar.updateTab(tab.id, { title }, sessionId))
    pages.set(key, { page, tabId: tab.id, sessionId })
    unobserveStore ??= store.subscribe(() => {
      // Layout eviction can remove a tab without invoking the explicit close callback.
      for (const [id, entry] of pages) {
        if (!store.tabOpen(entry.sessionId, entry.tabId)) disposePage(id)
      }
    })
    return page
  }

  ctx.effect(() => ctx.locale.register(namespace, { zh, en, ja, es, fr, de, ru, pt }), 'common-browser: locale')
  ctx.effect(() => {
    const unregister = sidebar.registerTab({
      id: kind,
      title: () => t('guide.title'),
      description: () => t('guide.description'),
      icon: size => <IconGlobeOutlineRegular size={size} />,
      multiple: true,
      explicitUrl: true,
      createTab: (_state, seed) => ({
        tab: {
          id: seed?.id ?? newBrowserId(),
          type: kind,
          title: seed?.title ?? t('guide.title'),
          path: seed?.path,
          sessionOnly: true,
        },
      }),
      onClose: (tab, scope) => disposePage(pageKey(scope.sessionId, tab.id)),
      component: props => <BrowserTab page={getPage(props)} visible={props.visible} t={t} />,
    })
    return () => {
      unregister()
      unobserveStore?.()
      for (const key of pages.keys()) disposePage(key)
    }
  }, 'common-browser: tab')

  ctx.inject(['shortcuts'], scope => {
    scope.effect(() => scope.shortcuts.register({
      id: 'browser.new' as ShortcutCommandId,
      label: () => t('guide.title'),
      aliases: ['browser', 'new browser tab'],
      defaults: {
        'desktop:macos': { code: 'KeyT', modifiers: ['primary'] },
        'desktop:windows': { code: 'KeyT', modifiers: ['primary'] },
        'desktop:linux': { code: 'KeyT', modifiers: ['primary'] },
        'web:macos': { code: 'KeyT', modifiers: ['primary', 'alt'] },
        'web:windows': { code: 'KeyT', modifiers: ['primary', 'alt'] },
      },
      regions: ['page', 'editable', 'terminal'], modals: [],
      resolve: () => {
        if (sidebar.getSnapshot().sessionId === undefined) return { status: 'blocked', reason: t('shortcut.noSession') }
        if (!sidebar.isTabEnabled(kind)) return { status: 'pass' }
        return { status: 'handled', run: () => sidebar.openTab({ type: kind, target: 'right' }) }
      },
    }), 'common-browser: shortcut')
  })
}
