/**
 * The code/markdown file viewer: a CodeMirror 6 editor with line wrapping,
 * syntax highlighting (extension-keyed language), a dirty dot and Ctrl/Cmd+S
 * save, and in-place Markdown rendering. Registered as the
 * `code` (catch-all) and `markdown` built-in viewers; the editor tab host
 * fetches the content through the fsRead strategy and passes it in props,
 * so this component never fetches or dispatches — it only edits.
 *
 * The toolbar (mode toggle / dirty dot / save / status) renders as its own
 * row below the host's title bar, VSCode-style — unless the host passes
 * `toolbar: 'host'` (the merged editor-explorer mode), in which case this
 * component skips the row and reports state + registers commands through
 * the FileViewerProps toolbar callbacks so the host's path-input header
 * renders the controls instead.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { markdown as markdownLanguageSupport, markdownLanguage } from '@codemirror/lang-markdown'
import clsx from 'clsx'
import { Compartment, EditorState } from '@codemirror/state'
import { EditorView as CodeMirrorView, keymap, lineNumbers } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { openSearchPanel } from '@codemirror/search'
import { IconCheckOutlineRegular, IconSearchOutlineRegular, MarkdownDelegateProvider, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { markdownTextProps } from './markdown-labels.tsx'
import {
  applyGitLineKinds,
  CmGitGutterCompartment,
  useEditorGitGutter,
  type GitGutterHost,
} from './editor-git-gutter.ts'
import { api, htmlUrl, SidebarApiError } from './api.ts'
import { hostHttpBase } from './desktop-env.ts'
import { createMarkdownPathImages } from './markdown-images.ts'
import { rewriteLocalMarkdownLinks } from './markdown-navigation.ts'
import { languageForPath } from './lang.ts'
import { cmSurfaceTheme, CmThemeCompartment } from './cm-themes.ts'
import { cmSearchExtensions, CmSearchPhrases } from './cm-search.ts'
import { clearDraftBackup, draftBackupBaseMtime, flushDraftBackups, readDraftBackup, registerDraftSource, sameDocument, scheduleDraftBackup } from './editor-draft-backup.ts'
import { flashQuoteLines, quoteFlashField, quoteFlashHighlight } from './quote-flash.ts'
import { isDarkScheme, subscribeColorScheme } from './theme.ts'
import { SandboxStatusBar } from './SandboxStatusBar.tsx'
import { insertReferenceOrText, type PendingReference } from './conversation-draft.ts'
import { useSelectionPopup } from './selection-popup.ts'
import { buildSelectionInsert, type SelectionLines } from './selection-payload.ts'
import { insertQuoteChip, type QuoteSelection } from './selection-quote.ts'
import { LazyMermaidMarkdown } from './mermaid-lazy.tsx'
import { analyzeMarkdownHtml } from './markdown-html.ts'
import { MarkdownDocument } from './MarkdownHtml.tsx'
import { renderAsEdit } from './markdown-render-as-edit.ts'
import { LargeFileView } from './LargeFileView.tsx'
import { useMarkdownSurface } from './use-markdown-surface.ts'
import { localeSignature, t } from './locales.ts'
import { HtmlPreviewFrame } from './HtmlPreviewFrame.tsx'
import type { EditorToolbarState, FileViewerProps } from './service.ts'
import css from './sidebar.module.css'

/** Previewable files (rendered output vs source editing). */
type ViewMode = 'preview' | 'edit'

/**
 * The popup's payload: the built-in reference chip #1052 already minted PLUS
 * the structured selection the quote chip mints from (the path and the line
 * span are facts only the viewer knows — the pending chip keeps them folded
 * into one label string).
 */
interface SelectionInsert extends PendingReference {
  selection: QuoteSelection
}

/** Build the popup payload for one selection. */
function selectionInsertOf(
  path: string,
  cwd: string | undefined,
  lines: SelectionLines | undefined,
  text: string,
): SelectionInsert {
  return {
    ...buildSelectionInsert(path, cwd, lines, text),
    selection: {
      path,
      ...(cwd === undefined ? {} : { cwd }),
      ...(lines === undefined ? {} : { lines }),
      text,
    },
  }
}

/** Bounded per-session document scroll positions for the CodeMirror surface. */
export const EDITOR_SCROLL_CAP = 64
const editScrollMemory = new Map<string, number>()
const editorScrollKey = (scope: { sessionId: string }, path: string): string => `${scope.sessionId}::${path}`

export function rememberEditScroll(scope: { sessionId: string }, path: string, top: number): void {
  const key = editorScrollKey(scope, path)
  editScrollMemory.delete(key)
  editScrollMemory.set(key, top)
  for (const stale of editScrollMemory.keys()) {
    if (editScrollMemory.size <= EDITOR_SCROLL_CAP) break
    editScrollMemory.delete(stale)
  }
}

/** The remembered edit offset of one document (0 = none: open it at the top). */
export function editScrollOf(scope: { sessionId: string }, path: string): number {
  return editScrollMemory.get(editorScrollKey(scope, path)) ?? 0
}

export function TextEditor(props: FileViewerProps) {
  const { ctx, scope, path, viewerId, content, size, largeFile, line } = props
  const [mode, setMode] = useState<ViewMode>('preview')
  const [dirty, setDirty] = useState(false)
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle')
  /** The save was refused because the file changed on disk (fs-conflict). */
  const [conflict, setConflict] = useState(false)
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<CodeMirrorView | null>(null)
  /** The landing flash's self-clear timer (one per editor; see the landing
   *  effect and the view's unmount cleanup). */
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const savingRef = useRef(false)
  /** The mtime the draft is based on (`null` = the file did not exist yet).
   *  Seeded from the load, re-based whenever a fresh load reports a new mtime
   *  (a reload may return the SAME text — see the effect below), refreshed by
   *  every successful save, reset by the file-switch effect, and moved back to
   *  a restored draft's own base (see restoreDraftBackup). */
  const mtimeRef = useRef<number | null>(props.mtimeMs ?? null)
  /** The bytes the save baseline belongs to: the last loaded document,
   *  advanced by every successful save (an edit-mode save never reloads, so
   *  `props.content` alone can lag behind disk). The conflict banner's reload
   *  compares the disk read against THIS — never the live draft, which is
   *  expected to differ because it holds the unsaved edit. `null` = not known:
   *  a restored draft based on an older revision, whose bytes are not kept. */
  const savedTextRef = useRef<string | null>(content ?? null)
  /** The theme compartment of the current view (reconfigured on scheme flip). */
  const themeCompRef = useRef<CmThemeCompartment | null>(null)
  /** The search-phrases compartment of the current view (reconfigured on a
   *  language switch — the panel copy is baked into the EditorState). */
  const searchPhrasesRef = useRef<CmSearchPhrases | null>(null)
  /** The uncommitted-change gutter compartment (issue #212; reconfigured on a
   *  setting flip instead of rebuilding the view). */
  const gitCompRef = useRef<CmGitGutterCompartment | null>(null)
  /** The effective UI language (DSH locale id + better-locale override id).
   *  Read during render and subscribed below: the tab-cell memo only
   *  compares the DSH locale revision, so a better-locale override switch
   *  would otherwise never reach this component. */
  const [localeSig, setLocaleSig] = useState(() => localeSignature())
  /** The app's resolved color scheme; the editor re-themes in place on flips. */
  const [dark, setDark] = useState(() => isDarkScheme())
  const markdown = viewerId === 'markdown'
  const markdownView = useRef<Compartment | null>(null)
  const { sessionId, cwd } = scope
  const { openFile: openMarkdownFile } = useMarkdownSurface({ ctx, sessionId, cwd, path })
  const markdownViewExtensions = useMemo(() => {
    if (!markdown) return []
    const baseUrl = hostHttpBase()
    const mediaScope = { sessionId, cwd }
    const pathImages = createMarkdownPathImages(mediaScope, path, baseUrl)
    const media = { scope: mediaScope, path, baseUrl, pathImages }
    const codeLabels = {
      copyLabel: t('copy'),
      copiedLabel: t('copied'),
      codeLabel: t('codeBlockTitle'),
      wrapLabel: t('codeBlockWrap'),
      unwrapLabel: t('codeBlockUnwrap'),
    }
    const surface = renderAsEdit((element, kind, text) => {
      const root = createRoot(element)
      const source = rewriteLocalMarkdownLinks(text, path, cwd)
      const block = kind === 'mermaid'
        ? <LazyMermaidMarkdown text={source} codeLabels={codeLabels} pathImages={pathImages} />
        : kind === 'html'
          ? <MarkdownDocument info={analyzeMarkdownHtml(text)} media={media} codeLabels={codeLabels} />
          : <MarkdownText {...markdownTextProps(source, codeLabels, pathImages)} />
      root.render(
        <MarkdownDelegateProvider openFile={openMarkdownFile}>{block}</MarkdownDelegateProvider>,
      )
      return () => queueMicrotask(() => root.unmount())
    }, t('edit'), t('teamTaskCompleted'))
    return [surface]
    // A locale change also refreshes labels inside CodeMirror widgets.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markdown, sessionId, cwd, path, openMarkdownFile, localeSig])
  const html = viewerId === 'html'
  /** Newline-delimited JSON: it has its own preview (one card per record) on
   *  top of the shared editable CodeMirror surface. */
  const jsonl = viewerId === 'jsonl'
  /** The file is above the editable threshold: the viewer renders the
   *  read-only paged preview and no editor at all. */
  const readOnly = largeFile !== undefined
  /** The uncommitted-change gutter (issue #212): the `code` viewer only,
   *  gated by ONE boolean setting (on by default). Nothing else — no
   *  end-of-line author widget, no badges, no animation. Read reactively
   *  (same seam as the host's editorExplorer read) so flipping the switch
   *  reconfigures the live view in place instead of waiting for a reopen. */
  const gitGutterPref = useSyncExternalStore(
    useCallback((callback: () => void) => props.store.subscribe(callback), [props.store]),
    useCallback(() => props.store.getSnapshot().prefs.editorGitGutter !== false, [props.store]),
    // Server snapshot: this component is rendered to a string by the markdown
    // preview specs. The value only feeds effects (the extensions are built
    // client-side), so the store answers on both sides alike.
    useCallback(() => props.store.getSnapshot().prefs.editorGitGutter !== false, [props.store]),
  )
  const gitGutterEnabled = (viewerId === 'code' || viewerId === 'jsonl') && gitGutterPref
  /** Bumped by every save: the uncommitted diff moved while the file's git
   *  status entry (which only tracks its XY code) did not. */
  const [gitRevision, setGitRevision] = useState(0)
  /** The view-side identity of the gutter's git source: rebuilt only when a
   *  field it reads actually moves. */
  const gitHost = useMemo<GitGutterHost>(
    () => ({ scope: { sessionId: scope.sessionId, cwd: scope.cwd, repoRoot: scope.repoRoot }, path }),
    [scope.sessionId, scope.cwd, scope.repoRoot, path],
  )
  const gitKinds = useEditorGitGutter({
    enabled: gitGutterEnabled,
    // A parked native tab stays MOUNTED (`keepMounted`), so the tab's own
    // visibility is what decides whether the gutter does git work at all: a
    // hidden editor holds no status subscription and no timer.
    visible: props.visible !== false,
    scope,
    path,
    content,
    revision: gitRevision,
  })
  const editScrollRef = useRef(editScrollOf(scope, path))
  const restoringEditRef = useRef(false)

  /**
   * The floating "add to conversation" popup (viewport-anchored; null =
   * hidden). The hook owns show/hide/commit plus the global dismissal
   * listeners (outside mousedown, Escape, hidden tab/window, surface
   * leaving the viewport) — see selection-popup.ts.
   */
  const selectionPopup = useSelectionPopup<SelectionInsert>({
    onCommit: (insert) => {
      // The quote chip first (a clickable, source-owned chip), then #1052's
      // plain built-in reference chip, then bare text — every step down is one
      // the host actually supports, never a silent no-op.
      if (insertQuoteChip(ctx, scope.sessionId, insert.selection)) return
      insertReferenceOrText(ctx, scope.sessionId, insert)
    },
    getSurface: () => hostRef.current,
  })

  useEffect(() => subscribeColorScheme(() => { setDark(isDarkScheme()) }), [])

  // Keep `localeSig` fresh from BOTH language sources: the DSH locale service
  // and (when @huanlin/dsh-plugin-better-locale is installed) the override
  // store. The sidebar root re-renders the tree on a DSH locale switch, but
  // an override switch is not part of the tab-cell memo key, so this
  // component subscribes directly instead of relying on a parent render.
  useEffect(() => {
    const sync = (): void => { setLocaleSig(localeSignature()) }
    sync()
    const locale = ctx.locale as { subscribe?: (cb: () => void) => () => void } | undefined
    type BetterLocaleStore = { subscribe?(listener: () => void): () => void }
    const betterLocale = typeof ctx.get === 'function'
      ? (ctx as unknown as { get(name: 'betterLocale'): BetterLocaleStore | undefined }).get('betterLocale')
      : undefined
    const offLocale = locale?.subscribe?.(sync)
    const offOverride = betterLocale?.subscribe?.(sync)
    return () => {
      offLocale?.()
      offOverride?.()
    }
  }, [ctx])

  // A new file (tab switch) starts clean: fresh preview mode, no draft.
  useEffect(() => {
    setMode('preview')
    setDirty(false)
    setSaveState('idle')
    setConflict(false)
    // The freshly loaded bytes are the new save baseline.
    mtimeRef.current = props.mtimeMs ?? null
    savedTextRef.current = content ?? null
    selectionPopup.hide()
    // hide() reads a live ref; the reset must fire only on a content (file)
    // swap, and the hook object's identity churns on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content])

  // The save baseline follows every fresh load, not only a content swap: a
  // reload can return the SAME bytes with a new mtime (`touch`, `git checkout`,
  // a formatter rewriting identical text). `content` then never changes and
  // the file-switch effect above never runs, so the stale baseline would keep
  // being sent and the host would answer `fs-conflict` forever (#1059).
  // Baseline only: the mode/draft/dirty reset above stays tied to a new
  // document, not to a re-read of the same one.
  useEffect(() => {
    mtimeRef.current = props.mtimeMs ?? null
  }, [props.mtimeMs])

  // A different file restores its own editor scroll position.
  useEffect(() => {
    editScrollRef.current = editScrollOf(scope, path)
  }, [scope, path])

  /**
   * Offer this file's durable backup back to the reader (see
   * editor-draft-backup.ts): the native tab strip's × and the Desktop shell's
   * quit can drop the tab without a prompt, so the draft is kept in storage.
   * Declining drops it; accepting makes it the live draft, which the normal
   * dirty path then owns.
   *
   * The draft was typed against the file as it was when the backup was written,
   * not against the bytes just loaded. Accepting therefore also restores that
   * base mtime, so a file that moved while the tab was gone is refused
   * (fs-conflict) instead of overwritten. The baseline text goes with it: the
   * banner's reload would otherwise find the disk equal to this load and resolve
   * the conflict in place, as if only the mtime had moved. An entry without a
   * base keeps the mtime of this load.
   */
  const restoreDraftBackup = (): string | null => {
    if (content === undefined) return null
    const backup = readDraftBackup(scope.sessionId, path, content)
    if (backup === null) return null
    const confirmed = typeof window.confirm === 'function' ? window.confirm(t('draftRestoreConfirm')) : false
    if (!confirmed) {
      clearDraftBackup(scope.sessionId, path)
      return null
    }
    const base = draftBackupBaseMtime(scope.sessionId, path)
    if (base !== undefined && base !== mtimeRef.current) {
      mtimeRef.current = base
      savedTextRef.current = null
    }
    return backup
  }

  // CodeMirror owns the document, selection, and undo history across modes.
  useEffect(() => {
    if (content === undefined) return
    const host = hostRef.current
    if (host === null) return
    const language = markdown ? markdownLanguageSupport({ base: markdownLanguage }) : languageForPath(path)
    const renderMode = new Compartment()
    markdownView.current = markdown ? renderMode : null
    const themeComp = new CmThemeCompartment()
    themeCompRef.current = themeComp
    const searchPhrases = new CmSearchPhrases()
    searchPhrasesRef.current = searchPhrases
    const gitComp = new CmGitGutterCompartment()
    gitCompRef.current = gitComp
    const restored = restoreDraftBackup()
    const state = EditorState.create({
      doc: restored ?? content,
      extensions: [
        CodeMirrorView.lineWrapping,
        // The change bar sits BEFORE the line numbers (VS Code's own order):
        // a thin colored bar at the far left, the number tinted beside it.
        // The compartment carries all of it (hover blame included), so the
        // setting can flip it in place below.
        gitComp.of(gitGutterEnabled ? gitHost : null),
        ...(markdown ? [renderMode.of(markdownViewExtensions)] : [lineNumbers()]),
        history(),
        EditorState.tabSize.of(2),
        CodeMirrorView.contentAttributes.of({ spellcheck: 'false' }),
        cmSurfaceTheme,
        // The landing flash's range field and its per-line decorations
        // (inert until a navigation hands this editor a quoted span).
        quoteFlashField,
        quoteFlashHighlight,
        themeComp.of(dark),
        // Find-in-file (Cmd/Ctrl+F): the top-pinned search panel plus the
        // upstream search keymap, registered BEFORE the editor's own keymap
        // below so the search bindings (Escape in particular — the editor
        // keymap's `simplifySelection` shares that key) win while the panel
        // is open, and the save key stays in the editor keymap unchanged.
        ...cmSearchExtensions(),
        searchPhrases.of(),
        ...(language !== null ? [language] : []),
        CodeMirrorView.updateListener.of((update) => {
          if (update.docChanged) {
            setDirty(true)
            scheduleDraftBackup(scope.sessionId, path)
          }
        }),
        keymap.of([
          {
            key: 'Mod-s',
            preventDefault: true,
            run: () => { save(); return true },
          },
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        // Selection popup (the code and markdown editors): a non-empty
        // selection anchors the floating "add to conversation" button above
        // its head. Scrolling (geometry/viewport change) or losing focus
        // hides it; typing collapses the selection and hides it too.
        ...(viewerId === 'code' || viewerId === 'markdown' || viewerId === 'jsonl' ? [
          CodeMirrorView.updateListener.of((update) => {
            if (update.geometryChanged || update.viewportChanged) {
              selectionPopup.hide()
              return
            }
            if (!update.view.hasFocus) {
              selectionPopup.hide()
              return
            }
            if (!(update.selectionSet || update.docChanged || update.focusChanged)) return
            const sel = update.state.selection.main
            if (sel.empty) {
              selectionPopup.hide()
              return
            }
            const text = update.state.sliceDoc(sel.from, sel.to)
            if (text.trim() === '') {
              selectionPopup.hide()
              return
            }
            // Page coordinates (the document root may scroll); the popup is
            // position:fixed, so convert to viewport coordinates.
            const rect = update.view.coordsAtPos(sel.head)
            if (rect === null) {
              selectionPopup.hide()
              return
            }
            const doc = update.state.doc
            const lines = {
              start: doc.lineAt(sel.from).number,
              end: doc.lineAt(sel.to).number,
            }
            selectionPopup.show(
              selectionInsertOf(path, scope.cwd, lines, text),
              rect.left - window.scrollX + (rect.right - rect.left) / 2,
              rect.top - window.scrollY,
            )
          }),
        ] : []),
      ],
    })
    const view = new CodeMirrorView({ state, parent: host })
    viewRef.current = view
    const releaseDraft = registerDraftSource(
      scope.sessionId,
      path,
      () => viewRef.current?.state.doc.toString() ?? null,
      () => mtimeRef.current,
    )
    if (restored !== null) {
      setDirty(true)
      // Re-persist the adopted draft from the live document: the entry must
      // not disappear just because the app quits before the next edit.
      scheduleDraftBackup(scope.sessionId, path)
    }
    // Edit-mode scroll memory. The native sidebar re-seats a tab while it is
    // being saved (the chip's dirty mark, the change gutter), and a scroller
    // that is detached from the document comes back with `scrollTop` 0 — the
    // one piece of view state the DOM does not carry across a move. Record the
    // user's own position here; the restore paths below put it back.
    const scroller = view.scrollDOM
    const onScroll = (): void => {
      if (restoringEditRef.current) return
      editScrollRef.current = scroller.scrollTop
      rememberEditScroll(scope, path, scroller.scrollTop)
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      scroller.removeEventListener('scroll', onScroll)
      // The throttled entry may still be pending: write it while this view
      // (the only reader of its text) is still alive.
      flushDraftBackups()
      releaseDraft()
      view.destroy()
      viewRef.current = null
      themeCompRef.current = null
      searchPhrasesRef.current = null
      gitCompRef.current = null
      markdownView.current = null
      // The flash's clear timer must not fire against a destroyed view.
      if (flashTimerRef.current !== undefined) clearTimeout(flashTimerRef.current)
      flashTimerRef.current = undefined
    }
    // The keymap's save() reads live refs; scope/path are stable for a
    // tab's lifetime, and the dark flip is handled by the reconfigure
    // effect below (recreating the view here would drop the draft).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content, path, markdown])

  /**
   * Put the edit-mode scroll position back after the view was disturbed (a
   * moved tab body, a reconfigured gutter, a collapsed container). Mirrors the
   * preview's restore: a programmatic write is guarded so the scroll event it
   * produces is not recorded as the user's own position, and a document that
   * fits is left alone.
   */
  const restoreEditScroll = (): void => {
    const view = viewRef.current
    if (view === null) return
    const want = editScrollRef.current
    if (want <= 0) return
    const scroller = view.scrollDOM
    if (scroller.scrollTop === want) return
    if (scroller.scrollHeight <= scroller.clientHeight) return
    restoringEditRef.current = true
    scroller.scrollTop = want
    const clear = (): void => { restoringEditRef.current = false }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(clear)
    else setTimeout(clear, 0)
  }

  // Save-time restore: `saving → saved` and the change-gutter refresh are the
  // two edges that re-seat the tab body, and the edit surface has no reload to
  // hide behind (unlike the preview, which reloads deliberately).
  useLayoutEffect(() => {
    if (mode === 'edit' || markdown) restoreEditScroll()
  }, [saveState, gitKinds, markdown, mode])

  // Native sidebar tabs stay mounted while another tab is active. If a file
  // is opened while that host is hidden, CodeMirror can measure its viewport at
  // zero and retain an empty virtualized viewport after the tab is revealed —
  // the gutter still draws its line numbers while the document body stays
  // blank. Re-measure on every reveal, not just on a box-size change: the
  // host's `retainTab` parks a body by MOVING it into a hidden seat and back,
  // and moving a node never changes its border box, so a ResizeObserver alone
  // never fires for that path. An IntersectionObserver reports the reveal
  // itself; the rAF follow-up covers a reveal landing in the mount's own frame,
  // where CodeMirror's first measure may still have read a zero box. Each
  // reveal also re-applies the remembered scroll position for the same reason.
  useEffect(() => {
    const host = hostRef.current
    const view = viewRef.current
    if (host === null || view === null) return
    const measure = (): void => {
      if (host.isConnected && host.offsetWidth > 0 && host.offsetHeight > 0) {
        view.requestMeasure()
        restoreEditScroll()
      }
    }
    measure()
    const frame = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => { measure() })
      : undefined
    const disposers: (() => void)[] = []
    if (typeof ResizeObserver !== 'undefined') {
      const resize = new ResizeObserver(measure)
      resize.observe(host)
      disposers.push(() => { resize.disconnect() })
    }
    if (typeof IntersectionObserver !== 'undefined') {
      const intersection = new IntersectionObserver((entries) => {
        if (entries.some(entry => entry.isIntersecting)) measure()
      })
      intersection.observe(host)
      disposers.push(() => { intersection.disconnect() })
    }
    const onVisibility = (): void => {
      if (document.visibilityState !== 'hidden') measure()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('resize', measure)
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      for (const dispose of disposers) dispose()
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('resize', measure)
    }
  }, [content, path])

  /** The landing line already honoured, as `${path}#${line}`. The host keeps a
   *  visited tab body mounted (`keepMounted`) and re-delivers its navigation on
   *  every store notification, so without this a reader would be yanked back to
   *  the same line each time — while a NEW line on the SAME file must land. */
  const landedAtRef = useRef<string | null>(null)

  // Land on the line a file reference named (`a/b.c#L131`, `a/b.c:131` — #826).
  // One-shot per (file, line): an ordinary open carries no line and never
  // fires, and a fresh reference re-fires it.
  useEffect(() => {
    if (line === undefined) {
      landedAtRef.current = null
      return
    }
    if (content === undefined) return
    const view = viewRef.current
    if (view === null) return
    const key = `${path}#${line}`
    if (landedAtRef.current === key) return
    // A markdown/html/jsonl file opens in a preview, which has no source lines
    // to put a cursor on. The reference asked for source, so land in the
    // editor; the key is NOT recorded yet, so the re-run after the flip jumps.
    if ((markdown || html || jsonl) && mode === 'preview') {
      setMode('edit')
      return
    }
    landedAtRef.current = key
    // Out-of-range references clamp to the last line rather than throwing —
    // the file can have changed since the link was written.
    const doc = view.state.doc
    const target = doc.line(Math.min(Math.max(line, 1), doc.lines)).from
    // Position by writing the editor's OWN scroller (after a fresh measure)
    // instead of CodeMirror's scrollIntoView: that path walks every scrollable
    // ancestor — and even the window when the browser is zoomed
    // (visualViewport < innerHeight) — which dragged the whole sidebar up when
    // the reader was at the very end of the document. A plain scrollTop write
    // on the editor scroller can never touch anything outside the editor.
    view.requestMeasure()
    view.dispatch({ selection: { anchor: target } })
    // Show the caret. A selection alone is invisible here: CodeMirror draws the
    // cursor only in a FOCUSED editor, and a zero-length selection paints
    // nothing — so an unfocused landing read as "the file just opened
    // somewhere" (reported from the first manual test of this feature). Only a
    // line reference focuses; an ordinary open leaves the reader's focus where
    // it was (e.g. in the chat composer they clicked the link from).
    view.focus()
    // A quoted span (the quote chip's click-through) flashes its lines so the
    // reader sees WHICH part the chip carries, not just where the caret went.
    // One timer per editor: a second navigation cancels the pending clear, and
    // the unmount effect below does too (the field dies with the view).
    if (props.lineEnd !== undefined && props.lineEnd > line) {
      if (flashTimerRef.current !== undefined) clearTimeout(flashTimerRef.current)
      flashTimerRef.current = flashQuoteLines(view, line, props.lineEnd)
    }
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const block = view.lineBlockAt(target)
        view.scrollDOM.scrollTop = Math.max(0, block.top - 8)
        // CodeMirror's scroll-observer is async and can lag a direct write, so
        // force a re-measure at the NEW scroll position or the virtualized
        // viewport keeps rendering the old one.
        view.requestMeasure()
      })
    })
    // The navigation is SPENT now: tell the host, which owns that memory (a
    // reload remounts this component, and a fresh instance handed the same line
    // again would re-force a markdown/html file into the editor — the reader
    // could never click their way back to preview).
    props.onLineConsumed?.()
    // The reveal reads the live view ref; `markdown`/`html` are derived from
    // `viewerId`, which the view-creation effect already keys on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content, path, line, mode, props.onLineConsumed, props.lineEnd])

  // Scheme flip: re-theme in place (the compartment holds only the
  // scheme-dependent extensions; everything else is untouched).
  useEffect(() => {
    const view = viewRef.current
    const themeComp = themeCompRef.current
    if (view === null || themeComp === null) return
    view.dispatch({ effects: themeComp.reconfigure(dark) })
  }, [dark])

  // Language switch: re-resolve the search panel copy in place. CodeMirror
  // reads the `phrases` facet when it builds the panel, so the compartment
  // must be reconfigured for the new language (the document, history,
  // scroll, and keymaps survive — same in-place pattern as the theme flip).
  useEffect(() => {
    const view = viewRef.current
    const searchPhrases = searchPhrasesRef.current
    if (view === null || searchPhrases === null) return
    view.dispatch({ effects: searchPhrases.reconfigure() })
  }, [localeSig])

  // The uncommitted-change gutter follows the setting in place: the
  // compartment swap installs (or removes) the decoration extensions and the
  // hover blame without rebuilding the view — the document, history and
  // scroll survive, exactly like the theme and search flips above.
  useEffect(() => {
    const view = viewRef.current
    const gitComp = gitCompRef.current
    if (view === null || gitComp === null) return
    view.dispatch({ effects: gitComp.reconfigure(gitGutterEnabled ? gitHost : null) })
  }, [gitGutterEnabled, gitHost])

  // Push the line map into the live view. `content` re-runs this after the
  // view was rebuilt for a new file, and `gitGutterEnabled` after a re-install
  // (a reconfigured state field starts empty).
  useEffect(() => {
    const view = viewRef.current
    if (view === null) return
    applyGitLineKinds(view, gitKinds)
  }, [gitKinds, gitGutterEnabled, content, path])

  useEffect(() => {
    selectionPopup.hide()
    const view = viewRef.current
    const compartment = markdownView.current
    if (view && compartment) {
      const extensions = mode === 'preview' ? markdownViewExtensions : [lineNumbers()]
      view.dispatch({ effects: compartment.reconfigure(extensions) })
    }
    // The popup reads a live ref and does not need to resubscribe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, markdownViewExtensions])

  const save = (): void => {
    const view = viewRef.current
    if (view === null || savingRef.current) return
    // The bytes this request writes: the same string becomes the baseline text
    // once the host accepts it (the draft may keep changing while in flight).
    const sentDoc = view.state.doc
    const text = sentDoc.toString()
    savingRef.current = true
    setSaveState('saving')
    // Optimistic concurrency: the draft was based on the bytes read at
    // `mtimeMs`; a file that changed on disk since is REFUSED (fs-conflict)
    // instead of clobbering whatever wrote it (the model, another tab, an
    // external editor). `null` = the file did not exist when loaded.
    api.fsWrite(scope, path, text, mtimeRef.current ?? null).then((result) => {
      savingRef.current = false
      // A file switch during the write destroys `view` and re-seats viewRef on
      // the NEW document. This result then belongs to the OLD file: write
      // nothing else, or A's text / save state / mtime leak into B. The save
      // lock is already released above so B can still save.
      if (viewRef.current !== view) return
      // Adopt the fresh baseline the host reports (absent on a stat failure —
      // keep the old one, the next save just re-checks).
      if (typeof result.mtimeMs === 'number') mtimeRef.current = result.mtimeMs
      savedTextRef.current = text
      setConflict(false)
      // Keystrokes during the write are NOT the bytes on disk: keep the tab
      // dirty and its durable backup, or the next close/quit drops them.
      // CM's `Text` is immutable: an unchanged doc is the same object, so
      // `text` can be reused instead of stringifying the document again.
      const liveDoc = view.state.doc
      const live = liveDoc === sentDoc ? text : liveDoc.toString()
      if (live !== text) {
        setSaveState('idle')
      } else {
        setDirty(false)
        setSaveState('saved')
        // Saved: nothing is unsaved any more, so the durable backup must not
        // offer itself back on the next open.
        clearDraftBackup(scope.sessionId, path)
      }
      // The saved bytes are a new revision of the uncommitted diff: re-read
      // the change set (the file's XY status code usually stays the same, so
      // the status store alone would never wake the gutter up again).
      setGitRevision(value => value + 1)
    }).catch((error: unknown) => {
      savingRef.current = false
      // Same expiry guard as the success path: an error from the OLD file must
      // not raise B's conflict banner or mark B's save failed.
      if (viewRef.current !== view) return
      if (error instanceof SidebarApiError && error.code === 'fs-conflict') {
        setConflict(true)
        setSaveState('idle')
        return
      }
      setSaveState('failed')
    })
  }

  /**
   * Reveal the find panel. Shared by the viewer's own toolbar button and the
   * `search` command the host header calls (issue #1214): the panel lives in
   * the CodeMirror surface, so a preview flips to edit first — the editor
   * instance is already mounted (hidden) there, which is what makes the panel
   * reachable in the same click. A later click in edit re-issues the same
   * `setMode`, which React bails out of.
   */
  const search = (): void => {
    if (mode === 'preview' && (html || jsonl)) setMode('edit')
    const view = viewRef.current
    if (view === null) return
    view.focus()
    openSearchPanel(view)
  }

  /**
   * The conflict banner's "Reload from disk". A reload whose bytes equal the
   * ones the save baseline was taken from carries no content change — only a
   * new mtime — so it is resolved IN PLACE: adopt the fresh baseline and keep
   * the draft (see {@link savedTextRef}: the live draft legitimately differs,
   * it holds the unsaved edit).
   * No dirty-confirm is involved: it would ask to discard edits that are not
   * discarded (and a shell that cannot surface that dialog treats it as a
   * decline), which used to turn a touch-only change into an endless
   * fs-conflict loop (#1059). A genuinely different document still defers to
   * the host's explicit reload, its unsaved-edits guard included.
   */
  const reloadAfterConflict = (): void => {
    const baseline = savedTextRef.current
    api.fsRead(scope, path).then((result) => {
      if (result.kind !== 'text' || baseline === null || !sameDocument(result.content, baseline)) {
        props.onReload?.()
        return
      }
      // Same bytes on disk as the last load/save: only the baseline moved.
      mtimeRef.current = result.mtimeMs ?? null
      setConflict(false)
    }).catch(() => {
      // A failed probe must not swallow the user's explicit reload: the host
      // owns the error surface (unreadable file, dead session).
      props.onReload?.()
    })
  }

  const editable = content !== undefined
  /**
   * Whether the preview/edit toggle applies. It needs BOTH surfaces to exist:
   * a read-only paged preview has no editor to switch to, and the `code`
   * catch-all has no preview to switch to.
   */
  const toggleable = !readOnly && (markdown || html || jsonl)
  /** A non-CodeMirror surface currently owns the pane (HTML render or
   *  the JSONL record list): the CodeMirror host stays mounted but hidden, so
   *  unsaved edits survive the round trip. */
  const showingPreview = !readOnly && mode === 'preview' && (html || jsonl)
  const saveLabel = saveState === 'saving' ? t('loading') : saveState === 'saved' ? t('saved') : saveState === 'failed' ? t('saveFailed') : ''
  // Per-feature sandbox escape hatch: the global side card setting (warned)
  // plus a per-surface temporary unlock. The unlock state starts at the
  // "default unsafe" pref so a preview can open straight into the red
  // unsandboxed state (still restorable from the status row). With the
  // sandbox OFF the preview iframe drops its sandbox attribute entirely —
  // the previewed page then runs on the GUI's own origin with full session
  // access.
  const [localUnlock, setLocalUnlock] = useState(() => props.store?.getPrefs().htmlViewerDefaultUnsafe === true)
  const htmlNoSandbox = props.store?.getPrefs().htmlViewerNoSandbox === true || localUnlock

  // Host-toolbar mode (the merged editor header renders the controls): skip
  // the own toolbar row, report the state after every relevant render (the
  // JSON key guards redundant calls), and register the commands on mount.
  const hostToolbar = props.toolbar === 'host'
  const lastToolbarRef = useRef('')
  useEffect(() => {
    if (!hostToolbar) return
    const state: EditorToolbarState = {
      modes: toggleable,
      mode,
      dirty,
      editable,
      ...(markdown ? { liveMarkdown: true } : {}),
      ...(readOnly ? { largeFile: true } : {}),
      saveState,
    }
    const key = JSON.stringify(state)
    if (lastToolbarRef.current === key) return
    lastToolbarRef.current = key
    props.onToolbarState?.(state)
  })
  useEffect(() => {
    if (!hostToolbar) return
    // `save` reads live refs only, `setMode` is the stable state setter, and
    // `search` re-issuing its preview→edit hop is a no-op once in edit —
    // registering this render's closures is safe for the mount's lifetime.
    props.onToolbarControls?.({ setMode, save, search })
    return () => { props.onToolbarControls?.(null) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostToolbar])

  // Above the editable threshold there is no document to edit: the viewer is
  // the read-only paged preview and nothing else. Returning before the editor
  // subtree exists is deliberate — it is what guarantees no CodeMirror state
  // can be built for a file we never loaded.
  if (readOnly && largeFile !== undefined) {
    return (
      <LargeFileView
        scope={scope}
        path={path}
        size={largeFile.size}
        reason={largeFile.reason}
        visible={props.visible !== false}
        revision={props.mtimeMs ?? 0}
      />
    )
  }

  return (
    <>
      {!hostToolbar && (
      <div className={css.editorHeader}>
        {toggleable && (
          <div className={css.editorModeToggle}>
            <button
              type="button"
              className={clsx(css.editorModeButton, mode === 'preview' && css.editorModeActive)}
              onClick={() => { setMode('preview') }}
            >
              {t(markdown ? 'changesHtmlRender' : 'preview')}
            </button>
            <button
              type="button"
              className={clsx(css.editorModeButton, mode === 'edit' && css.editorModeActive)}
              onClick={() => { setMode('edit') }}
            >
              {t(markdown ? 'changesMdRaw' : 'edit')}
            </button>
          </div>
        )}
        {dirty && <span className={css.dirtyDot} title={t('unsaved')} />}
        {editable && (
          <button
            type="button"
            className={css.iconButton}
            aria-label={t('searchFind')}
            title={`${t('searchFind')} (Ctrl/Cmd+F)`}
            onClick={search}
          >
            <IconSearchOutlineRegular size={16} />
          </button>
        )}
        {editable && (
          <button
            type="button"
            className={css.iconButton}
            aria-label={t('save')}
            title={`${t('save')} (Ctrl/Cmd+S)`}
            onClick={save}
          >
            <IconCheckOutlineRegular />
          </button>
        )}
        {saveLabel !== '' && <span className={clsx(css.editorStatus, saveState === 'failed' && css.editorStatusError)}>{saveLabel}</span>}
      </div>
      )}
      {editable && (
        <>
          {conflict && (
            <div className={css.editorBanner}>
              {t('saveConflict')}
              <button
                type="button"
                className={css.editorBannerAction}
                onClick={reloadAfterConflict}
              >
                {t('saveConflictReload')}
              </button>
            </div>
          )}
          <div
            className={clsx(css.editorCm, showingPreview && css.editorCmHidden)}
            ref={hostRef}
          />
        </>
      )}
      {jsonl && mode === 'preview' && (
        <LargeFileView
          scope={scope}
          path={path}
          size={size ?? content?.length ?? 0}
          visible={props.visible !== false}
          revision={props.mtimeMs ?? 0}
        />
      )}
      {html && mode === 'preview' && (
        <>
          <SandboxStatusBar
            sandboxed={!htmlNoSandbox}
            local={localUnlock}
            dangerCopy={t('htmlNoSandboxWarning')}
            onUnlock={() => { setLocalUnlock(true) }}
            onRestore={() => { setLocalUnlock(false) }}
          />
          {/* Route-src on a normal web page; in the desktop shell with the
              sandbox ON the frame is a self-contained sandboxed blob (the
              shell rejects an opaque subframe's dsh-app requests — see
              HtmlPreviewFrame / html-preview-inline.ts). Never srcdoc: an
              unsandboxed srcdoc frame inherits the parent origin. The preview
              shows the SAVED file; the draft is only visible in edit mode. */}
          <HtmlPreviewFrame
            className={css.editorHtml}
            src={htmlUrl(scope, path)}
            title={path}
            sandboxed={!htmlNoSandbox}
          />
        </>
      )}
      {selectionPopup.popup !== null && createPortal(
        <button
          type="button"
          ref={selectionPopup.buttonRef}
          className={css.selectionPopup}
          style={{ left: selectionPopup.popup.left, top: selectionPopup.popup.top }}
          // Keep the selection (and CodeMirror focus) alive until the click
          // commits — without this the popup unmounts before click lands.
          onMouseDown={(event) => { event.preventDefault() }}
          onClick={selectionPopup.commit}
        >
          {t('addToConversation')}
        </button>,
        document.body,
      )}
    </>
  )
}
