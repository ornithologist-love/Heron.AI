import { createRoot } from 'react-dom/client'
import { MarkdownDelegateProvider, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Context, FileEditorPresentation, FileViewerDescriptor } from 'dsh-better-sidebar'
import { analyzeMarkdownHtml } from '../markdown-html.ts'
import { MarkdownDocument } from '../MarkdownHtml.tsx'
import { renderAsEdit } from '../render-as-edit.ts'

export const markdownEditor: FileEditorPresentation = {
  language: codeMirror => codeMirror.markdownLanguage(),
  labels: t => ({ preview: t('changesHtmlRender'), edit: t('changesMdRaw') }),
  extension(codeMirror, rendering, t) {
    return renderAsEdit(codeMirror, (element, kind, text) => {
      const root = createRoot(element)
      const source = rendering.rewriteLinks(text)
      const block = kind === 'mermaid'
        ? rendering.renderMermaid(source)
        : kind === 'html'
          ? <MarkdownDocument info={analyzeMarkdownHtml(text, rendering.fences)} media={rendering} />
          : <MarkdownText {...rendering.textProps(source)} />
      root.render(<MarkdownDelegateProvider openFile={rendering.openFile}>{block}</MarkdownDelegateProvider>)
      return () => queueMicrotask(() => root.unmount())
    }, t('edit'), t('teamTaskCompleted'))
  },
}

export const markdownViewer: FileViewerDescriptor = {
  id: 'markdown',
  title: 'Markdown',
  icon: size => (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" stroke="currentColor" strokeWidth="1.5" />
      <path d="M4 10.5V5.5l2 2.5 2-2.5v5M9.5 10.5v-5l2 2.5 2-2.5v5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  exts: ['md', 'markdown'],
  fetchStrategy: 'fsRead',
  textEditor: markdownEditor,
}

export const inject = ['betterSidebar']

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.betterSidebar.registerFileViewer(markdownViewer))
}
