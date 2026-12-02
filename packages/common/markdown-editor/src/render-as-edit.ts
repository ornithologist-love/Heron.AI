import type { EditorState, Extension, Range } from '@codemirror/state'
import type { Decoration as CodeMirrorDecoration, EditorView as CodeMirrorView, ViewUpdate } from '@codemirror/view'
import type { FileEditorCodeMirror, MarkdownEditorBlock } from 'dsh-better-sidebar'

const inlineMarkers = new Set(['EmphasisMark', 'StrikethroughMark', 'CodeMark'])

type MarkdownNode = ReturnType<FileEditorCodeMirror['syntaxTree']>['topNode']
type RenderBlock = (container: HTMLElement, kind: MarkdownEditorBlock, text: string) => () => void

function richKind(node: MarkdownNode, state: EditorState): MarkdownEditorBlock | undefined {
  if (node.parent?.name !== 'Document') return undefined
  if (node.name === 'Table') return 'table'
  if (node.name === 'HTMLBlock') return 'html'
  if (node.name === 'FencedCode') {
    const info = node.getChild('CodeInfo')
    if (node.getChildren('CodeMark').length !== 2) return undefined
    const language = info ? state.sliceDoc(info.from, info.to).trim().toLowerCase() : ''
    if (language === 'mermaid' || language === 'math') return language
    return 'code'
  }
  if (node.name !== 'Paragraph') return undefined
  const image = node.firstChild
  if (image?.name === 'Image' && image.from === node.from && image.to === node.to && image.getChild('URL')) return 'image'
  if (node.to - node.from <= 4) return undefined
  const start = state.sliceDoc(node.from, node.from + 2)
  const end = state.sliceDoc(node.to - 2, node.to)
  if ((start === '$$' && end === '$$') || (start === '\\[' && end === '\\]')) return 'math'
}

/** Render blocks over the owning editor's CodeMirror instance. */
export function renderAsEdit(codeMirror: FileEditorCodeMirror, render: RenderBlock, editLabel: string, taskLabel: string): Extension {
  const { StateEffect, StateField, Decoration, EditorView, ViewPlugin, WidgetType, syntaxTree } = codeMirror
  const refresh = StateEffect.define<null>()
  const focus = StateEffect.define<boolean>()
  const focused = StateField.define({
    create: () => false,
    update: (value, transaction) => transaction.effects.find(effect => effect.is(focus))?.value ?? value,
  })
  const hideMarker = Decoration.replace({})
  const styles: Readonly<Partial<Record<string, CodeMirrorDecoration>>> = {
    StrongEmphasis: Decoration.mark({ tagName: 'strong' }),
    Emphasis: Decoration.mark({ tagName: 'em' }),
    Strikethrough: Decoration.mark({ tagName: 's' }),
    InlineCode: Decoration.mark({ class: 'md-inline-code' }),
    Link: Decoration.mark({ class: 'md-link' }),
  }

  class TaskBox extends WidgetType {
    constructor(readonly from: number, readonly checked: boolean, readonly label: string) { super() }

    eq(other: TaskBox): boolean { return other.from === this.from && other.checked === this.checked && other.label === this.label }

    toDOM(view: CodeMirrorView): HTMLElement {
      const box = view.dom.ownerDocument.createElement('input')
      box.type = 'checkbox'
      box.checked = this.checked
      box.setAttribute('aria-label', this.label)
      box.addEventListener('change', () => {
        view.dispatch({ changes: { from: this.from, to: this.from + 3, insert: box.checked ? '[x]' : '[ ]' } })
      })
      return box
    }
  }

  function decorate(view: CodeMirrorView, taskLabel: string) {
    const { state, viewport } = view
    const visibleLines = new Map<number, string[]>()
    const decorations: Range<CodeMirrorDecoration>[] = []
    const selected = (from: number, to: number) => view.hasFocus && state.selection.ranges.some(range => range.from <= to && range.to >= from)
    const hide = (from: number, to: number) => { if (from < to) decorations.push(hideMarker.range(from, to)) }
    const lineStyle = (from: number, style: string) => {
      const start = state.doc.lineAt(from).from
      visibleLines.set(start, [...(visibleLines.get(start) ?? []), style])
    }
    syntaxTree(state).iterate({
      ...viewport,
      enter({ name, from, to, node }) {
        if (name === 'Image' || richKind(node, state)) return false
        const heading = /^(?:ATX|Setext)Heading([1-6])$/.exec(name)
        if (heading) {
          lineStyle(from, `md-h${heading[1]}`)
          if (!selected(from, to)) {
            for (const mark of node.getChildren('HeaderMark')) {
              const gap = mark.from === from ? /^[\t ]*/.exec(state.sliceDoc(mark.to, state.doc.lineAt(mark.to).to))?.[0].length ?? 0 : 0
              hide(mark.from, mark.to + gap)
            }
          }
          return
        }
        if (name === 'FencedCode' || name === 'CodeBlock') {
          const first = state.doc.lineAt(Math.max(from, viewport.from)).number
          const last = state.doc.lineAt(Math.min(to, viewport.to)).number
          for (let line = first; line <= last; line++) lineStyle(state.doc.line(line).from, 'md-code-block')
          return false
        }
        if (name === 'QuoteMark' || name === 'ListMark') {
          const line = state.doc.lineAt(from)
          if (name === 'QuoteMark') {
            lineStyle(from, 'md-quote')
            if (!selected(line.from, line.to)) hide(from, to)
          } else {
            lineStyle(from, 'md-list')
          }
          return
        }
        if (name === 'TaskMarker' && !selected(state.doc.lineAt(from).from, state.doc.lineAt(from).to)) {
          decorations.push(Decoration.replace({ widget: new TaskBox(from, /x/i.test(state.sliceDoc(from, to)), taskLabel) }).range(from, to))
          return
        }
        const style = styles[name]
        if (!style || !Object.hasOwn(styles, name) || from === to || selected(from, to)) return
        if (name === 'Link') {
          const [left, right] = node.getChildren('LinkMark')
          if (!left || !right || left.to >= right.from) return
          decorations.push(style.range(left.to, right.from))
          hide(left.from, left.to)
          hide(right.from, to)
        } else {
          decorations.push(style.range(from, to))
          for (let child = node.firstChild; child; child = child.nextSibling) {
            if (inlineMarkers.has(child.name)) hide(child.from, child.to)
          }
        }
      },
    })
    for (const [start, classes] of visibleLines) {
      decorations.push(Decoration.line({ class: [...new Set(classes)].join(' ') }).range(start))
    }
    return Decoration.set(decorations, true)
  }

  class RichBlock extends WidgetType {
    constructor(readonly kind: MarkdownEditorBlock, readonly text: string, readonly render: RenderBlock, readonly editLabel: string) { super() }

    eq(other: RichBlock): boolean { return this.kind === other.kind && this.text === other.text && this.editLabel === other.editLabel }

    toDOM(view: CodeMirrorView): HTMLElement {
      const document = view.dom.ownerDocument
      const block = document.createElement('div')
      block.className = 'md-rich-block'
      block.dataset.markdownBlock = this.kind
      const content = document.createElement('div')
      content.className = 'md-rich-content'
      const edit = document.createElement('button')
      edit.type = 'button'
      edit.textContent = this.editLabel
      edit.className = 'md-rich-edit'
      const openSource = () => {
        const anchor = view.posAtDOM(block)
        view.focus()
        view.dispatch({ selection: { anchor }, effects: focus.of(true), scrollIntoView: true })
      }
      edit.addEventListener('mousedown', event => event.preventDefault())
      edit.addEventListener('click', openSource)
      content.addEventListener('dblclick', event => {
        if (!(event.target instanceof Element && event.target.closest('a, button, input'))) openSource()
      })
      block.append(content, edit)
      blockDisposers.set(block, this.render(content, this.kind, this.text))
      return block
    }

    destroy(block: HTMLElement): void {
      blockDisposers.get(block)?.()
      blockDisposers.delete(block)
    }
  }

  // CodeMirror can keep a widget's DOM when an equal widget replaces it.
  // The DOM owns its cleanup across that handoff.
  const blockDisposers = new WeakMap<HTMLElement, () => void>()

  const theme = EditorView.theme({
    '.cm-scroller': { fontFamily: 'var(--dsw-font-family, sans-serif)' },
    '.cm-content > .cm-line': { paddingInline: '0' },
    '.cm-line.md-h1': { fontSize: '1.75em', fontWeight: '700', paddingTop: '0.5em' },
    '.cm-line.md-h2': { fontSize: '1.45em', fontWeight: '700', paddingTop: '0.45em' },
    '.cm-line.md-h3': { fontSize: '1.2em', fontWeight: '700', paddingTop: '0.35em' },
    '.cm-line.md-h4, .cm-line.md-h5, .cm-line.md-h6': { fontWeight: '700' },
    '.md-quote': { borderLeft: '3px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-secondary)' },
    '.cm-content > .cm-line.md-list': { paddingInlineStart: '8px' },
    '.md-inline-code, .md-code-block': { fontFamily: 'var(--ds-font-family-code, monospace)', background: 'var(--dsw-alias-bg-layer-1)' },
    '.md-inline-code': { borderRadius: '4px', padding: '0 3px' },
    '.md-link': { textDecoration: 'underline', textUnderlineOffset: '0.15em' },
    '.md-rich-block': { position: 'relative', marginBlock: '8px', minWidth: '0', whiteSpace: 'normal' },
    '.md-rich-content': { overflowX: 'auto' },
    '.md-rich-content img': { maxWidth: '100%', height: 'auto' },
    '.md-rich-content .md-code-block:not([data-mermaid-processed]) > div:first-child': { position: 'static' },
    '.md-rich-edit': {
      position: 'absolute', top: '4px', right: '4px', opacity: '0', cursor: 'pointer',
      font: 'inherit', padding: '2px 6px', borderRadius: '4px',
      color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-1)',
      border: '1px solid var(--dsw-alias-border-l2)',
    },
    '.md-rich-block:hover .md-rich-edit, .md-rich-edit:focus-visible': { opacity: '1' },
    '[data-dsh-html-segment]': { margin: '8px 0' },
    '[data-dsh-html-segment] img, [data-dsh-html-segment] video': { maxWidth: '100%' },
    '[data-dsh-html-segment] details': { margin: '4px 0', padding: '4px 0' },
    '[data-dsh-html-segment] summary': { cursor: 'pointer' },
    'input[type=checkbox]': { verticalAlign: 'middle', margin: '0 0.2em' },
  })

  const inline = ViewPlugin.fromClass(class {
    decorations: ReturnType<typeof decorate>

    constructor(view: CodeMirrorView) { this.decorations = decorate(view, taskLabel) }

    update(update: ViewUpdate) {
      const { view, startState, state } = update
      if (view.compositionStarted) {
        if (update.docChanged) this.decorations = this.decorations.map(update.changes)
        return
      }
      if (update.docChanged || update.selectionSet || update.viewportChanged || update.focusChanged ||
          syntaxTree(startState) !== syntaxTree(state) || update.transactions.some(tr => tr.effects.some(effect => effect.is(refresh)))) {
        this.decorations = decorate(view, taskLabel)
      }
    }
  }, {
    decorations: plugin => plugin.decorations,
    eventObservers: {
      compositionend(_event, view) {
        requestAnimationFrame(() => {
          if (view.dom.isConnected) view.dispatch({ effects: refresh.of(null) })
        })
      },
    },
  })
  const collect = (state: EditorState) => {
    const decorations: Range<CodeMirrorDecoration>[] = []
    const selection = state.field(focused) ? state.selection.ranges : []
    for (let node = syntaxTree(state).topNode.firstChild; node; node = node.nextSibling) {
      const kind = richKind(node, state)
      const { from, to } = node
      if (!kind || selection.some(range => range.from <= to && range.to >= from)) continue
      const widget = new RichBlock(kind, state.sliceDoc(from, to), render, editLabel)
      decorations.push(Decoration.replace({ block: true, widget }).range(from, to))
    }
    return Decoration.set(decorations, true)
  }
  const blocks = StateField.define({
    create: collect,
    update(value, transaction) {
      if (transaction.isUserEvent('input.type.compose')) return value.map(transaction.changes)
      if (transaction.docChanged || transaction.selection || syntaxTree(transaction.startState) !== syntaxTree(transaction.state) ||
          transaction.effects.some(effect => effect.is(focus) || effect.is(refresh))) return collect(transaction.state)
      return value
    },
    provide: field => EditorView.decorations.from(field),
  })
  return [theme, inline, focused, EditorView.focusChangeEffect.of((_state, focusing) => focus.of(focusing)), blocks]
}
