import { IconCodeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { LazyTextEditor } from '../lazy-text-editor.tsx'
import { t } from '../locales.ts'
import type { FileViewerDescriptor } from '../service.ts'

/** Docking supplies a shared editor for text files. Plugins can register specialized text presentations. */
export function builtinViewers(): readonly FileViewerDescriptor[] {
  return [
    {
      id: 'code',
      title: () => t('viewerCode'),
      icon: (size: number) => <IconCodeOutlineRegular size={size} />,
      exts: [],
      priority: -100,
      fetchStrategy: 'fsRead',
      // Declarative settings: ONE switch for the whole uncommitted-change
      // gutter (line tint + left bar + hover blame). Deliberately no
      // per-part switches.
      settings: {
        toggles: [{
          key: 'editorGitGutter',
          title: () => t('settingsEditorGitGutterTitle'),
          desc: () => t('settingsEditorGitGutterDesc'),
        }],
      },
      component: (props) => <LazyTextEditor {...props} />,
    },
  ]
}
