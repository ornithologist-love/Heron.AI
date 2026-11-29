/**
 * Minimal Workspace-Scoped Layout Persistence, Desktop WebView2
 * Host Bridge, and Layout Presets with Lossless Reconcile.
 *
 * Contracts pinned here:
 * - Workspace layout persists across session switches in the SAME workspace
 *   (four panels, sizes, splits, floating windows, and workspace tabs stay
 *   intact), while session-only tabs (`sidechat`, `diff`) never leak to
 *   another session.
 * - Switching to a DIFFERENT workspace swaps to that workspace's persisted
 *   layout (or the configured default preset).
 * - Applying any preset (`coding`, `focus`, custom preset) or resetting a
 *   workspace reconciles live tabs LOSSLESSLY (no live tab is dropped or
 *   unmounted; `TabLifecycleHost` preserves exact DOM/React instances).
 * - `createDefaultLayoutStoragePort()` speaks the WebView2
 *   `heron-ai-workbench-layout-load/save` protocol when `window.chrome.webview`
 *   is present, and falls back to `localStorage` in plain browsers.
 * - `LayoutPresetMenu` renders beside the 4 panel toggles and allows
 *   switching presets, saving a custom preset, setting default, deleting a
 *   custom preset, and resetting the workspace layout.
 */
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { setupReactAct } from './test-utils.ts'
import { Sidebar } from '../src/client/Sidebar.tsx'
import { LayoutPresetMenu } from '../src/client/sidebar/panel-toggles.tsx'
import {
  allLeaves,
  allStateLeaves,
  createSidebarStore,
  floatTab,
  openTabInPanel,
  setPanelSize,
  togglePanel,
  type LayoutStoragePort,
  type SidebarTab,
  type WorkbenchLayoutDoc,
} from '../src/client/state.ts'
import {
  WORKBENCH_LAYOUT_LOCAL_KEY,
  createDefaultLayoutStoragePort,
  makeEmptyLayoutDoc,
} from '../src/client/dock/layout-persistence.ts'
import { createBetterSidebarService } from '../src/client/service.ts'

setupReactAct()

class FakeWebSocket {
  close = (): void => {}
  constructor(_url: string) {}
}

function makeMemoryPort(initial: WorkbenchLayoutDoc | null = null): {
  port: LayoutStoragePort
  saved: WorkbenchLayoutDoc[]
  setRemote: (doc: WorkbenchLayoutDoc | null) => void
} {
  let remote = initial
  const saved: WorkbenchLayoutDoc[] = []
  return {
    saved,
    setRemote: (doc) => { remote = doc },
    port: {
      loadSync: () => null,
      load: async () => remote,
      save: async (doc) => {
        remote = structuredClone(doc)
        saved.push(structuredClone(doc))
      },
    },
  }
}

describe('Workspace-scoped layout persistence & session isolation', () => {
  afterEach(() => {
    localStorage.clear()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('shares panel/float layout across sessions in the same workspace without leaking sidechat/diff tabs', async () => {
    vi.useFakeTimers()
    const mem = makeMemoryPort()
    const store = createSidebarStore(mem.port)

    // Session 1 in Workspace A: open left/bottom panels, resize left, open editor + sidechat + diff, float a tool tab.
    store.setSession('s1')
    store.setWorkspace('E:\\SampleWorkspace')
    await store.hydrateLayout()
    store.reduce(s => {
      let next = togglePanel(s, 'left')
      next = setPanelSize(next, 'left', 340)
      next = openTabInPanel(next, 'left', { id: 'editor:/a.cpp', type: 'editor', title: 'a.cpp', path: '/a.cpp' })
      next = openTabInPanel(next, 'right', { id: 'sidechat:thread-1', type: 'sidechat', title: 'Side Chat', meta: { threadId: 'thread-1' } })
      next = openTabInPanel(next, 'right', { id: 'diff:1', type: 'diff', title: 'Diff' })
      next = openTabInPanel(next, 'bottom', { id: 'ue-stream:1', type: 'ue-pixel-stream', title: 'UE5 Stream' })
      next = floatTab(next, 'ue-stream:1', { x: 100, y: 80, width: 520, height: 360 })
      return next
    })

    // Flush debounced layout save.
    vi.advanceTimersByTime(300)
    expect(mem.saved.length).toBeGreaterThanOrEqual(1)

    // Switch to brand-new Session 2 in the SAME workspace (different casing/slash normalized).
    store.setSession('s2')
    store.setWorkspace('e:/sampleworkspace/')
    const s2 = store.getSnapshot().state!
    expect(s2.panels.left.open).toBe(true)
    expect(s2.panels.left.size).toBe(340)
    expect(allLeaves(s2.panels.left.tree)[0]!.tabs.map(t => t.id)).toEqual(['editor:/a.cpp'])
    expect(s2.floats).toHaveLength(1)
    expect(allLeaves(s2.floats[0]!.tree)[0]!.tabs.map(t => t.id)).toEqual(['ue-stream:1'])
    // Session-only tabs (`sidechat`, `diff`) MUST NOT leak into Session 2.
    const allS2Tabs = allStateLeaves(s2).flatMap(l => l.tabs.map(t => t.id))
    expect(allS2Tabs).not.toContain('sidechat:thread-1')
    expect(allS2Tabs).not.toContain('diff:1')

    // Switch to Session 3 in a DIFFERENT workspace -> clean default layout, does not carry Workspace A's layout.
    store.setSession('s3')
    store.setWorkspace('E:\\OtherRepo')
    const s3 = store.getSnapshot().state!
    expect(s3.panels.left.open).toBe(false)
    expect(s3.floats).toHaveLength(0)

    // Simulate full Desktop restart on a brand-new port (empty localStorage, fresh SidebarStore reading from host port
    // triggered solely by setSession(id, workspace) — matching Sidebar.tsx startup!).
    localStorage.clear()
    const restarted = createSidebarStore(mem.port)
    restarted.setSession('s-fresh', 'E:\\SampleWorkspace')
    await Promise.resolve()
    await Promise.resolve()
    const restored = restarted.getSnapshot().state!
    expect(restored.panels.left.open).toBe(true)
    expect(restored.panels.left.size).toBe(340)
    expect(restored.floats).toHaveLength(1)
    expect(allLeaves(restored.floats[0]!.tree)[0]!.tabs.map(t => t.id)).toEqual(['ue-stream:1'])
  })

  it('saves custom presets, sets default preset for new workspaces, and deletes custom presets', () => {
    const mem = makeMemoryPort()
    const store = createSidebarStore(mem.port)
    store.setSession('s1')
    store.setWorkspace('E:\\WS1')

    // Apply built-in Coding preset.
    store.applyPreset('coding')
    const afterCoding = store.getSnapshot().state!
    expect(afterCoding.panels.left.open).toBe(true)
    expect(afterCoding.panels.right.open).toBe(true)
    expect(afterCoding.panels.bottom.open).toBe(true)

    // Save current layout as a custom preset & make it the default for new workspaces.
    const customId = store.saveCurrentAsPreset('UE5 Dev')
    expect(customId).toBeDefined()
    store.setDefaultPreset(customId!)
    expect(store.getLayoutDoc().defaultPresetId).toBe(customId)

    // New untouched workspace inherits the default custom preset automatically.
    store.setSession('s2')
    store.setWorkspace('E:\\BrandNewWS')
    const s2 = store.getSnapshot().state!
    expect(s2.panels.left.open).toBe(true)
    expect(s2.panels.right.open).toBe(true)
    expect(s2.panels.bottom.open).toBe(true)

    // Deleting the active default custom preset falls defaultPresetId back to 'default'.
    store.deletePreset(customId!)
    expect(store.getLayoutDoc().presets[customId!]).toBeUndefined()
    expect(store.getLayoutDoc().defaultPresetId).toBe('default')
  })

  it('uses the Desktop WebView2 postMessage bridge when window.chrome.webview is available', async () => {
    const hostDoc = makeEmptyLayoutDoc()
    hostDoc.defaultPresetId = 'coding'
    const posted: unknown[] = []

    const fakeBridge = {
      postMessage: (msg: { event: string; id: string; payload?: unknown }) => {
        posted.push(msg)
        if (msg.event === 'heron-ai-workbench-layout-load') {
          window.postMessage({
            event: 'heron-ai-workbench-layout-response',
            id: msg.id,
            ok: true,
            payload: hostDoc,
          }, '*')
        } else if (msg.event === 'heron-ai-workbench-layout-save') {
          window.postMessage({
            event: 'heron-ai-workbench-layout-response',
            id: msg.id,
            ok: true,
          }, '*')
        }
      },
    }
    vi.stubGlobal('chrome', { webview: fakeBridge })

    const port = createDefaultLayoutStoragePort()
    const loaded = await port.load()
    expect(loaded?.defaultPresetId).toBe('coding')
    expect(localStorage.getItem(WORKBENCH_LAYOUT_LOCAL_KEY)).toContain('"coding"')

    const nextDoc = { ...hostDoc, defaultPresetId: 'focus' }
    await port.save(nextDoc)
    expect(posted.some(m => (m as { event: string }).event === 'heron-ai-workbench-layout-save')).toBe(true)
  })
})

describe('Lossless preset reconcile (0 unmounts) & LayoutPresetMenu UI', () => {
  const roots: Array<() => void> = []

  afterEach(() => {
    while (roots.length > 0) roots.pop()!()
    document.body.innerHTML = ''
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('reconciles live tabs across preset switches without unmounting TabLifecycleHost portals', () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    const container = document.createElement('div')
    document.body.append(container)

    const store = createSidebarStore(makeMemoryPort().port)
    const service = createBetterSidebarService(store)
    const sessionId = 'reconcile-s1'
    store.setSession(sessionId)
    store.setWorkspace('/repo/ue5')

    let mounts = 0
    let unmounts = 0
    function LiveStreamProbe(props: { tab: SidebarTab }) {
      const [frames, setFrames] = useState(0)
      useEffect(() => {
        mounts += 1
        return () => { unmounts += 1 }
      }, [])
      return createElement('button', {
        type: 'button',
        'data-testid': `stream-${props.tab.id}`,
        onClick: () => setFrames(f => f + 1),
      }, `frames:${frames}`)
    }

    service.registerTab({ id: 'ue-stream', title: 'UE Stream', component: LiveStreamProbe })

    const localeSnapshot = { active: 'en' }
    const sessionsSnapshot = { byId: { [sessionId]: { id: sessionId, cwd: '/repo/ue5' } } }
    const mounted = { getSnapshot: () => sessionId, subscribe: () => () => {} }
    const ctx = {
      locale: { getSnapshot: () => localeSnapshot, subscribe: () => () => {} },
      sessions: { list: { getSnapshot: () => sessionsSnapshot, subscribe: () => () => {} } },
      betterSidebar: service,
      get: (name: string) => (name === 'betterSidebar' ? service : name === 'sidebarRight' ? { mounted } : undefined),
    } as unknown as Parameters<typeof Sidebar>[0]['ctx']

    const root: Root = createRoot(container)
    roots.push(() => { act(() => { root.unmount() }) })
    act(() => { root.render(createElement(Sidebar, { ctx, store })) })

    act(() => {
      service.openTab({ type: 'ue-stream', id: 'ue-stream:main', title: 'UE5 Pixel Stream', target: 'right' })
    })
    const btn = container.querySelector('[data-testid="stream-ue-stream:main"]') as HTMLButtonElement
    expect(btn).not.toBeNull()
    act(() => { btn.click() })
    expect(btn.textContent).toBe('frames:1')
    expect(mounts).toBe(1)
    expect(unmounts).toBe(0)

    // Switch to 'coding' preset, then 'focus', then reset -> live stream tab must NEVER unmount or lose state!
    act(() => { store.applyPreset('coding') })
    expect(container.querySelector('[data-testid="stream-ue-stream:main"]')).toBe(btn)
    expect(btn.textContent).toBe('frames:1')
    expect(unmounts).toBe(0)

    act(() => { store.applyPreset('focus') })
    expect(container.querySelector('[data-testid="stream-ue-stream:main"]')).toBe(btn)
    expect(unmounts).toBe(0)

    act(() => { store.resetWorkspaceLayout() })
    expect(container.querySelector('[data-testid="stream-ue-stream:main"]')).toBe(btn)
    expect(mounts).toBe(1)
    expect(unmounts).toBe(0)
  })

  it('renders LayoutPresetMenu, switches presets, and saves a named custom preset', () => {
    const container = document.createElement('div')
    document.body.append(container)
    const store = createSidebarStore(makeMemoryPort().port)
    store.setSession('s1')
    store.setWorkspace('/repo/demo')

    const root: Root = createRoot(container)
    roots.push(() => { act(() => { root.unmount() }) })
    act(() => { root.render(createElement(LayoutPresetMenu, { store })) })

    const trigger = container.querySelector('[data-dsh-layout-menu-trigger]') as HTMLButtonElement
    expect(trigger).not.toBeNull()
    act(() => { trigger.click() })

    // Click "Coding workbench" preset from the portaled menu.
    const codingItem = [...document.querySelectorAll('button[role="menuitem"]')].find(el =>
      /coding|编码/i.test(el.textContent ?? ''),
    ) as HTMLButtonElement
    expect(codingItem).toBeDefined()
    act(() => { codingItem.click() })
    expect(store.getSnapshot().state!.panels.left.open).toBe(true)
    expect(store.getSnapshot().state!.panels.bottom.open).toBe(true)

    // Re-open menu -> Save current layout as preset -> enter name -> submit.
    act(() => { trigger.click() })
    const saveAction = [...document.querySelectorAll('button[role="menuitem"]')].find(el =>
      /save current layout|保存当前布局/i.test(el.textContent ?? ''),
    ) as HTMLButtonElement
    expect(saveAction).toBeDefined()
    act(() => { saveAction.click() })

    const popover = container.querySelector('[data-dsh-layout-save-popover]')
    expect(popover).not.toBeNull()
    const input = popover!.querySelector('input') as HTMLInputElement
    const saveBtn = popover!.querySelector('button') as HTMLButtonElement
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'My UE Layout')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => { saveBtn.click() })
    expect(Object.values(store.getLayoutDoc().presets).some(p => p.name === 'My UE Layout')).toBe(true)
  })
})
