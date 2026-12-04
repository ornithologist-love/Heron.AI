/**
 * The unified sidebar shell: hosts one `Panel` per {@link PANEL_SIDES} entry
 * inside `[data-dsh-panel-host]` and renders all open tabs through
 * `<TabLifecycleHost>`, so splitting or moving tabs across panes and across
 * panels never unmounts tab components (CodeMirror, xterm, etc.).
 *
 * Nothing here branches on a particular side: geometry comes from
 * {@link PANEL_SIDE_META} through layout-push.ts, and a tab drag shows an
 * edge drop bar for every collapsed or empty panel, landing through the same
 * `moveTabToEdge` reducer the panes use.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type ReactNode } from 'react'
import { useSyncExternalStore } from 'react'
import clsx from 'clsx'
import { IconPanelLeftOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Context } from '../context-types.ts'
import { referenceInChat as referenceInChatShared } from './reference-in-chat.ts'
import {
  DEFAULT_WORKSPACE_KEY, PANEL_SIDES, PANEL_SIDE_META,
  allLeaves, closeFloat, dockFloat, floatTab, focusFloat, isUnread,
  moveTab, moveTabToEdge, openDiffTab, resizeSplitIn,
  setFloatBounds, setPanelSize, stateLeafWithTab, toggleExpanded, togglePanel,
  type DropZone, type PanelSide, type SidebarState, type SidebarStore, type SidebarTab,
} from './state.ts'
import { bySide, fitPanelSizes, panelIsEmpty, panelSizeLimit } from './dock/panel-state.ts'
import type { WorkbenchActions } from './split-pane.tsx'
import { FloatingDockWindow } from './dock/FloatingDockWindow.tsx'
import { Panel } from './dock/Panel.tsx'
import { NativeTabSession, NativeTabSlotHost, type NativeTabServices } from './compat/NativeTabSlotHost.tsx'
import { NATIVE_TAB_TYPE } from './dock/layout-persistence.ts'
import { TabLifecycleHost } from './dock/TabLifecycleHost.tsx'
import { isNarrowWidth, useViewportSize } from './breakpoints.ts'
import { COLUMN_EDGES, CORNER_AXIS, UNMEASURED_COLUMN, narrowPanelPlacement, panelPlacement, panelPushSize, panelPushSizes, type ColumnGeometry } from './layout-push.ts'
import { TabContent, buildNewTabOptions } from './sidebar/TabContent.tsx'
import { flushDraftBackups } from './editor-draft-backup.ts'
import { confirmDiscardDraft, dirtyCount, editorDirtyRevision, subscribeEditorDirty } from './editor-dirty.ts'
import { createOpenInApp } from './open-in-app.ts'
import { useCenterColumn } from './sidebar/use-center-column.ts'
import { useHostFeeds } from './sidebar/use-host-feeds.ts'
import { mountedSessions } from './mounted-session.ts'
import { TAB_DRAG_TYPE, clearActiveTabDrag, getActiveTabDrag, parseDrag, type TabDragPayload } from './TabBar.tsx'
import { t } from './locales.ts'
import { useSessionRoot } from './use-session-root.ts'
import { useSessionScope } from './session-scope.ts'
import css from './sidebar.module.css'

const swallowOsFileDrag = (event: ReactDragEvent): void => {
  if (!(event.dataTransfer?.types.includes('Files') ?? false)) return
  event.preventDefault()
  event.stopPropagation()
}

// Edges the shell may write, derived from the shared placement module so no
// side name is hardcoded here (see tests/sidebar-layout-push.spec.ts).
const PANEL_PLACEMENT_EDGES: string[] = Object.keys(
  Object.assign({}, ...PANEL_SIDES.map(side => panelPlacement(side, UNMEASURED_COLUMN, 0))),
)
// The one edge that rides the software keyboard, from META rather than a literal.
const KEYBOARD_EDGE: string | undefined = PANEL_SIDES.find(side => PANEL_SIDE_META[side].followsKeyboard)

const osFileDragShield = {
  onDragEnter: swallowOsFileDrag,
  onDragOver: swallowOsFileDrag,
  onDragLeave: swallowOsFileDrag,
  onDrop: swallowOsFileDrag,
}

function injectUserCss(attr: string, id: string, cssText: string): HTMLStyleElement {
  const tag = document.createElement('style')
  tag.setAttribute(attr, id)
  tag.textContent = cssText
  document.head.appendChild(tag)
  return tag
}

export function Sidebar(props: { ctx: Context; store: SidebarStore; nativeTabs?: NativeTabServices }) {
  const { ctx, store, nativeTabs } = props

  const localeRevision = useSyncExternalStore(
    useMemo(() => (callback: () => void) => ctx.locale.subscribe(callback), [ctx]),
    useCallback(() => ctx.locale.getSnapshot().active, [ctx]),
  )
  void localeRevision

  type BetterLocaleStore = {
    readonly active: string | undefined
    subscribe(listener: () => void): () => void
  }
  const betterLocaleStore = typeof ctx.get === 'function'
    ? (ctx as unknown as {
        get(name: 'betterLocale'): BetterLocaleStore | undefined
      }).get('betterLocale')
    : undefined
  const betterLocaleActive = useSyncExternalStore(
    useMemo(() => {
      const store = betterLocaleStore
      if (store === undefined) return (_cb: () => void) => () => {}
      return (callback: () => void) => store.subscribe(callback)
    }, [betterLocaleStore]),
    useMemo(() => {
      const store = betterLocaleStore
      if (store === undefined) return () => undefined
      return () => store.active
    }, [betterLocaleStore]),
  )
  void betterLocaleActive

  const [tabsVersion, setTabsVersion] = useState(0)
  useEffect(() => {
    const service = ctx.get('betterSidebar')
    if (service === undefined) return
    return service.subscribe(() => setTabsVersion(version => version + 1))
  }, [ctx])

  const viewport = useViewportSize()
  const narrow = isNarrowWidth(viewport.width)
  const narrowRef = useRef(narrow)
  narrowRef.current = narrow

  const [keyboardInset, setKeyboardInset] = useState(0)
  const [visualViewportHeight, setVisualViewportHeight] = useState<number | null>(null)
  useEffect(() => {
    const vv = window.visualViewport
    if (vv === null || vv === undefined) return
    let frame: number | null = null
    const measure = (): void => {
      frame = null
      const inset = Math.max(0, window.innerHeight - (vv.height + vv.offsetTop))
      setKeyboardInset(inset > 1 ? Math.round(inset) : 0)
      setVisualViewportHeight(Math.max(0, Math.round(vv.height)))
    }
    const onResize = (): void => { if (frame === null) frame = requestAnimationFrame(measure) }
    vv.addEventListener('resize', onResize)
    vv.addEventListener('scroll', onResize)
    measure()
    return () => {
      vv.removeEventListener('resize', onResize)
      vv.removeEventListener('scroll', onResize)
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [])
  const layoutViewportHeight = visualViewportHeight ?? viewport.height

  const sessionList = useSyncExternalStore(
    useMemo(() => (callback: () => void) => ctx.sessions.list.subscribe(callback), [ctx]),
    useCallback(() => ctx.sessions.list.getSnapshot(), [ctx]),
  )

  const mounted = useMemo(() => mountedSessions(ctx), [ctx])
  const current = useSyncExternalStore(
    useCallback((callback: () => void) => mounted.subscribe(callback), [mounted]),
    useCallback(() => mounted.getSnapshot(), [mounted]),
  )

  const snapshot = useSyncExternalStore(
    useCallback((callback: () => void) => store.subscribe(callback), [store]),
    useCallback(() => store.getSnapshot(), [store]),
  )
  const sessionWorkspacePath = useMemo(() => {
    if (current === undefined) return undefined
    try {
      const wsSnapshot = ctx.get('workspaces')?.list.getSnapshot()
      if (wsSnapshot !== undefined) {
        const owner = wsSnapshot.items.find(ws => ws.sessionIds.some(id => id === current))
        if (owner?.path !== undefined && owner.path !== '') return owner.path
      }
    } catch {
      // Optional workspaces service
    }
    const listedCwd = sessionList.byId?.[current]?.cwd
    return typeof listedCwd === 'string' && listedCwd !== '' ? listedCwd : undefined
  }, [ctx, current, sessionList])

  useEffect(() => {
    store.setSession(current, sessionWorkspacePath ?? DEFAULT_WORKSPACE_KEY, sessionWorkspacePath)
  }, [current, sessionWorkspacePath, store])

  const state = snapshot.state
  const sessionId = snapshot.sessionId

  const dirtyRevision = useSyncExternalStore(subscribeEditorDirty, () => editorDirtyRevision())
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (dirtyCount() === 0) return
      flushDraftBackups()
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => { window.removeEventListener('beforeunload', onBeforeUnload) }
  }, [dirtyRevision])

  const customCss = snapshot.prefs.customCss
  useEffect(() => {
    const tags: HTMLStyleElement[] = []
    if (customCss !== '') tags.push(injectUserCss('data-dsh-custom-css', 'custom', customCss))
    return () => { for (const tag of tags) tag.remove() }
  }, [customCss])

  const viewportBox = useMemo(
    () => ({ width: viewport.width, height: layoutViewportHeight }),
    [viewport.width, layoutViewportHeight],
  )

  /** Every panel's drawn size under the combined per-axis cap (fitPanelSizes):
   *  the open panels of one axis together leave the column its reserve. */
  const fittedSizes = useMemo(
    () => fitPanelSizes(state?.panels ?? bySide(() => ({ open: false, size: 0 })), viewportBox),
    [state?.panels, viewportBox],
  )
  /** Every side's live layout push (a closed panel pushes 0; narrow/mobile
   *  viewports render panels as full-screen overlay drawers and never push
   *  the conversation column). */
  const pushes = useMemo(() => {
    if (narrow) return bySide(() => 0)
    const base = panelPushSizes(state?.panels ?? bySide(() => ({ open: false, size: 0 })), viewportBox)
    return bySide((side) => {
      const push = base[side]
      return push > 0 && PANEL_SIDE_META[side].followsKeyboard ? push + keyboardInset : push
    })
  }, [narrow, state?.panels, viewportBox, keyboardInset])
  const anyPanelOpen = PANEL_SIDES.some(side => state?.panels[side].open === true)
  const anySurfaceOpen = anyPanelOpen || (state?.floats.length ?? 0) > 0

  const cwd = useSessionRoot(ctx, sessionId, { visible: anySurfaceOpen })
  const workspacePath = sessionWorkspacePath ?? cwd
  useEffect(() => {
    if (sessionId !== undefined && sessionId === current) store.setWorkspace(workspacePath, workspacePath)
  }, [current, sessionId, workspacePath, store])
  const shellScope = useSessionScope(sessionId, cwd)

  const newTabOptions = useMemo(
    () => (state === undefined || shellScope === undefined ? [] : buildNewTabOptions(state, ctx, shellScope)),
    [state, ctx, shellScope, tabsVersion, localeRevision, betterLocaleActive],
  )

  const { subagentJumpRef } = useHostFeeds({ ctx, store, sessionList, sessionId })

  // ── Placement: every panel is positioned from the center column's live
  // geometry (layout-push.ts panelPlacement), written straight to the DOM so
  // the column's per-frame transition never re-renders the shell (#315).
  const panelEls = useRef<Record<PanelSide, HTMLDivElement | null>>(bySide(() => null))
  const edgeEls = useRef<Record<PanelSide, HTMLDivElement | null>>(bySide(() => null))
  const keyboardInsetRef = useRef(keyboardInset)
  keyboardInsetRef.current = keyboardInset
  const placePanels = useCallback((geometry: ColumnGeometry): void => {
    for (const side of PANEL_SIDES) {
      if (narrowRef.current) {
        const narrowOffsets = narrowPanelPlacement(keyboardInsetRef.current)
        for (const element of [panelEls.current[side], edgeEls.current[side]]) {
          if (element === null) continue
          for (const edge of COLUMN_EDGES) {
            const value = narrowOffsets[edge]
            if (value !== undefined) element.style.setProperty(edge, `${value}px`)
            else element.style.removeProperty(edge)
          }
        }
        continue
      }
      const placement = panelPlacement(side, geometry, keyboardInsetRef.current)
      for (const element of [panelEls.current[side], edgeEls.current[side]]) {
        if (element === null) continue
        for (const [edge, value] of Object.entries(placement)) {
          element.style.setProperty(edge, `${value}px`)
        }
      }
    }
  }, [])
  const { columnRef, centerMeasured, measureCenter, draggingRef } = useCenterColumn(placePanels, anyPanelOpen)

  useEffect(() => {
    placePanels(columnRef.current)
  }, [narrow, keyboardInset, placePanels, columnRef])

  const writePush = (side: PanelSide, push: number): void => {
    document.documentElement.style.setProperty(PANEL_SIDE_META[side].cssVar, `${push}px`)
  }

  // Release commits re-apply the variables; only unmounting removes them
  // (a removal mid-commit would let measureCenter cache a 0px margin as the
  // transition start — the "expand to the full page then bounce back" flash).
  const pushKey = PANEL_SIDES.map(side => pushes[side]).join(',')
  useEffect(() => {
    for (const side of PANEL_SIDES) writePush(side, pushes[side])
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pushKey is the value identity of `pushes`
  }, [pushKey])
  useEffect(() => () => {
    for (const side of PANEL_SIDES) document.documentElement.style.removeProperty(PANEL_SIDE_META[side].cssVar)
  }, [])

  // ── Resize: Panel owns the pointer gesture; the shell keeps the push and
  // the other panels' placement in step frame by frame, then commits once.
  const [resizing, setResizing] = useState<PanelSide | null>(null)
  useEffect(() => {
    draggingRef.current = resizing !== null
    if (resizing === null) measureCenter()
    if (resizing !== null) document.body.setAttribute('data-dsh-sidebar-dragging', '')
    else document.body.removeAttribute('data-dsh-sidebar-dragging')
  }, [resizing, measureCenter, draggingRef])

  /** How far `side` may be dragged while the axis's other open panels hold
   *  their drawn size (the dragged panel yields — see panelSizeLimit). */
  const sizeLimitOf = (side: PanelSide): number => (state === undefined
    ? Number.POSITIVE_INFINITY
    : panelSizeLimit(side, state.panels, fittedSizes, viewportBox))

  const resizeHooks = (side: PanelSide) => ({
    onResizeStart: () => {
      draggingRef.current = true
      setResizing(side)
    },
    onResizeFrame: (size: number) => {
      // The drag frame is already clamped under the combined limit (Panel's
      // `sizeLimit`); the min() covers a limit below the side's minSize.
      const push = Math.min(panelPushSize({ side, open: true, size, viewport: viewportBox }), sizeLimitOf(side))
        + (PANEL_SIDE_META[side].followsKeyboard ? keyboardInsetRef.current : 0)
      writePush(side, push)
      // The column grows/shrinks on this side by exactly the push delta:
      // re-place the cross-axis panels against the predicted geometry.
      const measured = columnRef.current
      const outer = measured.box[side] - measured.margin[side]
      placePanels({
        box: { ...measured.box, [side]: outer + push },
        margin: { ...measured.margin, [side]: push },
      })
    },
    onResizeEnd: (size: number) => {
      draggingRef.current = false
      setResizing(null)
      store.reduce(s => setPanelSize(s, side, size))
    },
  })

  // ── Edge drop bars & tear-off to float: while a tab is dragged, every
  // collapsed or empty panel offers a bar on its screen edge; dropping on
  // empty non-dock space (`dropEffect === 'none'` outside any dock container)
  // detaches the tab into a free-floating workbench window.
  const [tabDragging, setTabDragging] = useState(false)
  const [edgeHover, setEdgeHover] = useState<PanelSide | null>(null)
  const droppedInTargetRef = useRef(false)
  useEffect(() => {
    // Bubble phase: the TabBar's own dragstart (React root) has set the payload by now.
    const onStart = (event: DragEvent): void => {
      if (event.dataTransfer?.types.includes(TAB_DRAG_TYPE) === true || getActiveTabDrag() !== null) {
        droppedInTargetRef.current = false
        setTabDragging(true)
      }
    }
    const onDropCapture = (event: DragEvent): void => {
      if (event.dataTransfer?.types.includes(TAB_DRAG_TYPE) === true || getActiveTabDrag() !== null) {
        // Any dock drop handler (Pane / TabBar / edgeDrop) will handle it.
        const target = event.target instanceof Element ? event.target : null
        if (target?.closest('[data-dsh-pane], [data-dsh-tabbar], [data-dsh-edge-drop]') !== null) {
          droppedInTargetRef.current = true
        }
      }
      setTabDragging(false)
      setEdgeHover(null)
    }
    const onDragEnd = (event: DragEvent): void => {
      const payload = getActiveTabDrag()
      const landed = droppedInTargetRef.current || (event.dataTransfer?.dropEffect !== undefined && event.dataTransfer.dropEffect !== 'none')
      clearActiveTabDrag()
      droppedInTargetRef.current = false
      setTabDragging(false)
      setEdgeHover(null)
      if (payload === null || landed) return
      // Ignore canceled drags with synthetic (0, 0) coordinates (e.g. Escape key).
      if (event.clientX === 0 && event.clientY === 0) return
      // Only tear off when released outside every docked pane / floating window / edge bar.
      const hit = typeof document.elementFromPoint === 'function'
        ? document.elementFromPoint(event.clientX, event.clientY)
        : null
      if (hit?.closest('[data-dsh-panel], [data-dsh-float-window], [data-dsh-edge-drop]') !== null) return
      store.reduce(s => floatTab(s, payload.tabId, {
        x: Math.max(8, event.clientX - 180),
        y: Math.max(8, event.clientY - 16),
      }))
    }
    const onBlur = (): void => {
      clearActiveTabDrag()
      droppedInTargetRef.current = false
      setTabDragging(false)
      setEdgeHover(null)
    }
    window.addEventListener('dragstart', onStart)
    window.addEventListener('drop', onDropCapture, true)
    window.addEventListener('dragend', onDragEnd)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('dragstart', onStart)
      window.removeEventListener('drop', onDropCapture, true)
      window.removeEventListener('dragend', onDragEnd)
      window.removeEventListener('blur', onBlur)
    }
  }, [store])

  const actions: WorkbenchActions = useMemo(() => ({
    closeTab: (_paneId, tabId) => {
      if (!confirmDiscardDraft(tabId, t('closeUnsavedConfirm'), sessionId)) return
      ctx.get('betterSidebar')?.closeTab(tabId, shellScope)
    },
    activateTab: (_paneId, tabId) => {
      ctx.get('betterSidebar')?.activateTab(tabId, shellScope)
    },
    focusPane: (paneId) => { store.reduce(s => ({ ...s, activePane: paneId })) },
    moveTabToEdge: (payload: TabDragPayload, toPane: string, zone: DropZone) => {
      droppedInTargetRef.current = true
      store.reduce(s => moveTabToEdge(s, payload.paneId, payload.tabId, toPane, zone))
    },
    moveTabBefore: (payload: TabDragPayload, toPane: string, beforeTabId: string) => {
      droppedInTargetRef.current = true
      store.reduce((s) => {
        let index = -1
        const source = stateLeafWithTab(s, beforeTabId)?.leaf
        if (source !== undefined && source.id === toPane) {
          index = source.tabs.findIndex(tab => tab.id === beforeTabId)
        }
        return moveTab(s, payload.paneId, payload.tabId, toPane, index)
      })
    },
    floatTab: (tabId: string, point?: { x: number; y: number }) => {
      store.reduce(s => floatTab(s, tabId, point === undefined ? undefined : {
        x: Math.max(8, point.x - 120),
        y: Math.max(8, point.y - 16),
      }))
    },
    resizeSplit: (splitId, index, deltaFrac) => {
      store.reduce(s => resizeSplitIn(s, splitId, index, deltaFrac))
    },
  }), [store, sessionId, ctx, shellScope])

  const referenceInChat = useCallback((path: string, isDir: boolean): void => {
    if (sessionId === undefined) return
    referenceInChatShared(ctx, sessionId, path, isDir)
  }, [ctx, sessionId])

  const openInApp = useMemo(() => createOpenInApp(ctx), [ctx])
  const revealTabFile = useCallback((path: string): void => {
    void openInApp.reveal(path).then((ok) => {
      if (!ok) console.error(`[dsh-better-sidebar] reveal in file manager failed: ${path}`)
    }).catch((error: unknown) => {
      console.error('[dsh-better-sidebar] reveal in file manager error:', error)
    })
  }, [openInApp])

  if (state === undefined || sessionId === undefined) {
    return <div data-dsh-panel-host {...osFileDragShield} />
  }

  const onNewTabForSide = (side: PanelSide) => (optionId: string, paneId?: string): void => {
    const service = ctx.get('betterSidebar')
    const descriptor = service?.getTab(optionId)
    if (service === undefined || descriptor === undefined) return
    if (paneId !== undefined) {
      store.reduce(s => ({ ...s, activePane: paneId }))
    }
    const title = typeof descriptor.title === 'function' ? descriptor.title() : descriptor.title
    service.openTab({ type: optionId, title, target: side }, shellScope)
  }

  const onNewTabForFloat = (optionId: string, paneId?: string): void => {
    const service = ctx.get('betterSidebar')
    const descriptor = service?.getTab(optionId)
    if (service === undefined || descriptor === undefined) return
    if (paneId !== undefined) {
      store.reduce(s => ({ ...s, activePane: paneId }))
    }
    const title = typeof descriptor.title === 'function' ? descriptor.title() : descriptor.title
    service.openTab({ type: optionId, title }, shellScope)
  }

  const closeFloatingWindow = (floatId: string): void => {
    const win = state.floats.find(w => w.id === floatId)
    if (win === undefined) return
    const tabs = allLeaves(win.tree).flatMap(leaf => leaf.tabs)
    for (const tab of tabs) {
      if (!confirmDiscardDraft(tab.id, t('closeUnsavedConfirm'), sessionId)) return
    }
    const service = ctx.get('betterSidebar')
    if (service === undefined || tabs.length === 0) {
      store.reduce(s => closeFloat(s, floatId))
      return
    }
    for (const tab of tabs) service.closeTab(tab.id, shellScope)
  }

  const tabIconOf = (tab: SidebarTab): ReactNode => {
    if (tab.type === 'editor' && tab.path !== undefined && (tab.meta as { dir?: boolean } | undefined)?.dir !== true) {
      return ctx.get('betterSidebar')?.fileIcon(tab.path, 14) ?? null
    }
    const descriptor = ctx.get('betterSidebar')?.getTab(tab.type)
    if (descriptor === undefined) return null
    return typeof descriptor.icon === 'function' ? descriptor.icon(14) : descriptor.icon
  }

  const tabBadgeOf = (tab: SidebarTab): ReactNode => {
    const descriptor = ctx.get('betterSidebar')?.getTab(tab.type)
    if (descriptor?.badge === undefined || shellScope === undefined) return null
    let value: string | number | null | undefined
    try {
      value = descriptor.badge(ctx, shellScope, state)
    } catch (error) {
      console.error('[dsh-better-sidebar] tab badge error:', error)
      return null
    }
    if (value === null || value === undefined || value === '') return null
    const text = typeof value === 'number' ? (value > 99 ? '99+' : String(value)) : String(value)
    return <span className={css.tabBadge}>{text}</span>
  }

  const isTabUnread = (tab: SidebarTab): boolean => isUnread(state, tab.type)

  const tabRightActionsOf = (tab: SidebarTab, paneId: string): ReactNode => {
    const descriptor = ctx.get('betterSidebar')?.getTab(tab.type)
    if (descriptor?.rightActions === undefined || shellScope === undefined) return null
    try {
      return descriptor.rightActions(ctx, shellScope, state, tab, paneId)
    } catch (error) {
      console.error('[dsh-better-sidebar] tab rightActions error:', error)
      return null
    }
  }

  const renderTabWithVisibility = (tab: SidebarTab, _active: boolean, paneId: string, visible: boolean) => tab.type === NATIVE_TAB_TYPE ? (
    <NativeTabSlotHost tab={tab} />
  ) : (
    <TabContent
      tab={tab}
      paneId={paneId}
      sessionId={sessionId}
      cwd={cwd}
      expanded={state.expanded}
      revealed={state.revealed ?? []}
      onToggleDir={(path) => { store.reduce(s => toggleExpanded(s, path)) }}
      onReferenceFile={referenceInChat}
      ctx={ctx}
      store={store}
      visible={visible}
      onSubagentJump={(childSessionId) => { subagentJumpRef.current = childSessionId }}
      onOpenDiff={(diffTab) => { store.reduce(s => openDiffTab(s, paneId, diffTab)) }}
      localeRevision={localeRevision}
      tabsVersion={tabsVersion}
    />
  )

  const renderTabFallback = (tab: SidebarTab, active: boolean, paneId: string) =>
    renderTabWithVisibility(tab, active, paneId, anyPanelOpen && active)

  const initial = columnRef.current
  const edgeSides = tabDragging
    ? PANEL_SIDES.filter(side => !state.panels[side].open || panelIsEmpty(state.panels[side]))
    : []

  const workbench = (
    <div data-dsh-panel-host data-dsh-narrow={narrow ? 'true' : undefined} {...osFileDragShield}>
      <TabLifecycleHost
        sessionId={sessionId}
        state={state}
        renderTab={renderTabWithVisibility}
      >
        {PANEL_SIDES.map((side) => {
          const panel = state.panels[side]
          const meta = PANEL_SIDE_META[side]
          const size = narrow ? (meta.axis === 'x' ? viewport.width : layoutViewportHeight) : fittedSizes[side]
          return (
            <Panel
              key={side}
              side={side}
              open={panel.open}
              size={size}
              sizeLimit={sizeLimitOf(side)}
              panelRef={(element) => { panelEls.current[side] = element }}
              style={narrow ? narrowPanelPlacement(keyboardInset) : {
                [meta.axis === 'x' ? 'width' : 'height']: size,
                ...panelPlacement(side, initial, keyboardInset),
                visibility: meta.axis !== CORNER_AXIS && !centerMeasured ? 'hidden' : undefined,
              }}
              onCollapse={() => { store.reduce(s => togglePanel(s, side)) }}
              {...resizeHooks(side)}
              state={state}
              tree={panel.tree}
              newTabOptions={newTabOptions}
              actions={actions}
              onNewTab={onNewTabForSide(side)}
              renderTab={renderTabFallback}
              getTabIcon={tabIconOf}
              getTabBadge={tabBadgeOf}
              isTabUnread={isTabUnread}
              getTabRightActions={tabRightActionsOf}
              onRevealInFileManager={revealTabFile}
            />
          )
        })}
        {state.floats.map(win => (
          <FloatingDockWindow
            key={win.id}
            win={win}
            state={state}
            newTabOptions={newTabOptions}
            actions={actions}
            onNewTab={onNewTabForFloat}
            onFocus={() => { store.reduce(s => focusFloat(s, win.id)) }}
            onCommitBounds={(bounds) => { store.reduce(s => setFloatBounds(s, win.id, bounds)) }}
            onDockBack={(side) => { store.reduce(s => dockFloat(s, win.id, side)) }}
            onCloseWindow={() => { closeFloatingWindow(win.id) }}
            renderTab={renderTabFallback}
            getTabIcon={tabIconOf}
            getTabBadge={tabBadgeOf}
            isTabUnread={isTabUnread}
            getTabRightActions={tabRightActionsOf}
            onRevealInFileManager={revealTabFile}
          />
        ))}
        {edgeSides.map(side => (
          <div
            key={side}
            ref={(element) => { edgeEls.current[side] = element }}
            className={clsx(css.edgeDrop, edgeHover === side && css.edgeDropActive)}
            data-dsh-edge-drop={side}
            style={panelPlacement(side, initial, keyboardInset)}
            onDragEnter={(event) => {
              event.preventDefault()
              setEdgeHover(side)
            }}
            onDragOver={(event) => {
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
            }}
            onDragLeave={() => { setEdgeHover(current => (current === side ? null : current)) }}
            onDrop={(event) => {
              event.preventDefault()
              droppedInTargetRef.current = true
              const payload = parseDrag(event.dataTransfer.getData(TAB_DRAG_TYPE))
              setTabDragging(false)
              setEdgeHover(null)
              if (payload !== null) store.reduce(s => moveTabToEdge(s, payload.paneId, payload.tabId, { side }, 'center'))
            }}
          />
        ))}
      </TabLifecycleHost>
    </div>
  )
  return nativeTabs === undefined ? workbench : (
    <NativeTabSession services={nativeTabs} state={state} sessionId={sessionId}>
      {workbench}
    </NativeTabSession>
  )
}

/** One panel's open state off the store (the header toggles' subscription). */
function usePanelOpen(store: SidebarStore, side: PanelSide): boolean {
  const snapshot = useSyncExternalStore(
    useCallback((callback: () => void) => store.subscribe(callback), [store]),
    useCallback(() => store.getSnapshot(), [store]),
  )
  return snapshot.state?.panels[side].open === true
}

/** The header control that expands/collapses one panel (one per side, all from META). */
export function PanelToggle(props: { store: SidebarStore; side: PanelSide }) {
  const { store, side } = props
  const open = usePanelOpen(store, side)
  const meta = PANEL_SIDE_META[side]
  const label = t(open ? meta.collapseLabel : meta.expandLabel)
  return (
    <Tooltip label={label} side="bottom" delayMs={500}>
      <button
        type="button"
        className={css.toggleButton}
        data-dsh-panel-toggle={side}
        {...{ [`data-dsh-${side}-toggle`]: '' }}
        data-active={open ? 'true' : undefined}
        aria-label={label}
        aria-pressed={open}
        onClick={() => {
          store.reduce((s: SidebarState) => {
            const toggled = togglePanel(s, side)
            if (typeof window !== 'undefined' && isNarrowWidth(window.innerWidth) && toggled.panels[side].open) {
              const panels = { ...toggled.panels }
              for (const other of PANEL_SIDES) {
                if (other !== side && panels[other].open) panels[other] = { ...panels[other], open: false }
              }
              return { ...toggled, panels }
            }
            return toggled
          })
        }}
      >
        <span className={css.toggleGlyph} style={{ transform: meta.iconTransform }}>
          <IconPanelLeftOutlineRegular size={15} />
        </span>
      </button>
    </Tooltip>
  )
}
