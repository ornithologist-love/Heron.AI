function installWorkspaceProjects(ctx, React) {
  const h = React.createElement
    async function api(path, body) {
      const response = await fetch(new URL(path.replace(/^\/+/, ''), document.baseURI), { credentials: 'same-origin', ...(body ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      } : {}) })
      const text = await response.text()
      let value
      try { value = text ? JSON.parse(text) : {} }
      catch { throw new Error('工作区服务暂时不可用，请刷新页面后重试') }
      if (!response.ok) throw new Error(value.error ?? 'Workspace request failed')
      return value
    }
  let state = { items: [], error: '' }, editor = null, loading, disposed = false, hostPresentation
  const navigation = window.__HERON_AI_DSH_NAVIGATION__ ?? {}
  let localMachineExpanded = navigation.localMachineExpanded !== false
  let expandedMachines = navigation.expandedMachines ?? {}, savingExpansion = Promise.resolve()
  const setMachineExpanded = (hostId, expanded) => {
    if (hostId === undefined) localMachineExpanded = expanded
    else expandedMachines = { ...expandedMachines, [hostId]: expanded }
    presentation = { ...presentation, machineExpansion: {
      ...presentation.machineExpansion, local: localMachineExpanded, hosts: expandedMachines,
    } }
    notify()
    const path = hostId === undefined ? ['localMachineExpanded'] : ['expandedMachines', hostId]
    savingExpansion = savingExpansion
      .then(() => ctx.remote.settings.mutate('heron-ai-navigation', [{ op: 'set', path, value: expanded }], undefined))
      .catch(error => publish({ ...state, error: `折叠状态保存失败：${error.message}` }))
  }
  const sessionSections = new Set()
  const listeners = new Set()
  const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener) }
  const snapshot = () => state
  const editorSnapshot = () => editor
  const notify = () => { for (const listener of listeners) listener() }
  const closeEditor = () => { editor = null; notify() }
  async function openEditor(workspaceId) {
    try {
      const value = await api('/heron-ai-workspaces')
      if (disposed) return
      const row = value.items.find(item => item.workspaceId === workspaceId)
      if (!row) throw Error('项目不存在，请刷新后重试')
      editor = row
      publish({ items: value.items, error: (value.errors ?? []).join('；') })
    } catch (error) { publish({ ...state, error: error.message }) }
  }
  // presetIcon is one icon for every preset, or a function choosing per preset row (undefined: default icon).
  const presetIcon = row => typeof hostPresentation?.presetIcon === 'function' ? hostPresentation.presetIcon(row) : hostPresentation?.presetIcon
  // User decorations (pins and custom icons, keyed by local Workspace id or external row key) live on the
  // host: the loopback page origin changes with its port, and browser storage is per origin.
  const LEGACY_DECORATION_KEY = 'heron-ai.workspace-decorations.v1'
  let decorations = {}, decorationWrites = Promise.resolve()
  const decorationKey = target => target.kind === 'local' ? 'local:' + target.workspaceId : 'external:' + target.key
  const loadDecorations = async () => {
    try {
      // Move a copy left in this origin's storage by earlier versions; host entries win on conflict.
      let legacy
      try { legacy = JSON.parse(localStorage.getItem(LEGACY_DECORATION_KEY) ?? 'null') } catch { legacy = null }
      const value = legacy && typeof legacy === 'object' && Object.keys(legacy).length
        ? await api('/heron-ai-workspace-decorations', { import: legacy })
        : await api('/heron-ai-workspace-decorations')
      if (legacy) try { localStorage.removeItem(LEGACY_DECORATION_KEY) } catch { /* Storage blocked: the import already reached the host. */ }
      if (disposed) return
      decorations = value.decorations ?? {}
      publish(state)
    } catch (error) { publish({ ...state, error: `工作区图标读取失败：${error.message}` }) }
  }
  const saveDecoration = (target, change) => {
    const key = decorationKey(target)
    const next = { ...decorations[key], ...change }
    for (const field of Object.keys(next)) if (next[field] === undefined) delete next[field]
    const previous = decorations
    decorations = { ...decorations, [key]: next }
    if (!Object.keys(next).length) delete decorations[key]
    publish(state)
    decorationWrites = decorationWrites.catch(() => {}).then(() => api('/heron-ai-workspace-decorations', { key, value: decorations[key] ?? null }))
      .then(value => { if (!disposed) { decorations = value.decorations ?? decorations; publish(state) } })
      .catch(error => { decorations = previous; publish({ ...state, error: `工作区图标保存失败：${error.message}` }) })
  }
  let iconEditor = null
  const iconEditorSnapshot = () => iconEditor
  const openIconEditor = (target, title) => { iconEditor = { target, title, icon: decorations[decorationKey(target)]?.icon }; notify() }
  const userIcon = (key, title) => {
    const icon = decorations[key]?.icon
    return icon ? { src: icon.src, alt: title || '工作区', title: title || undefined } : undefined
  }
  const externalItems = () => Object.entries(decorations).filter(([key]) => key.startsWith('external:')).map(([key, value]) => ({
    key: key.slice('external:'.length), ...(value.pinned ? { pinned: true } : {}),
    ...(value.icon ? { icon: { src: value.icon.src, alt: '工作区' } } : {}),
  }))
  const displaySnapshot = value => {
    const classified = [...sessionSections].map(source => source.getSnapshot().classifiedSessionIds).filter(Array.isArray)
    return ({ ungrouped: hostPresentation?.ungrouped ?? 'group', newSession: hostPresentation?.newSession ?? 'inherit', editWorkspace: openEditor,
    machineExpansion: { local: localMachineExpanded, hosts: expandedMachines, setExpanded: setMachineExpanded },
    excludedSessionIds: [...new Set([...sessionSections].flatMap(source => source.getSnapshot().excludedSessionIds))],
    ...(classified.length ? { classifiedSessionIds: classified.reduce((left, right) => left.filter(id => right.includes(id))) } : {}),
    items: value.items.map(row => {
      // Preset (team) Workspaces keep the deployment pin and icon; a user icon still overrides the image.
      const preset = Boolean(row.sourceId)
      const own = decorations['local:' + row.workspaceId]
      const custom = userIcon('local:' + row.workspaceId, row.title)
      const icon = custom ?? (preset ? presetIcon(row) : undefined)
      return { workspaceId: row.workspaceId, pinned: preset || own?.pinned === true, ...(preset ? { pinLocked: true } : {}),
        ...(icon ? { icon: custom ? icon : { ...icon,
          title: [row.sourceId, ...row.roots.map(root => `${root.label}: ${root.path}`)].join('\n'),
          ariaLabel: `${icon.alt} 工作区，关联目录：` + row.roots.map(root => root.label).join('、') } } : {}) }
    }),
    externalItems: externalItems(),
    layout: 'cards',
    setWorkspacePinned: (target, pinned) => saveDecoration(target, { pinned: pinned || undefined }),
    editWorkspaceIcon: openIconEditor })
  }
  let presentation = displaySnapshot(state)
  const publish = value => { if (!disposed) { state = value; presentation = displaySnapshot(value); notify() } }
  ctx.provide('projectWorkspaces', {
    registerSessionSection(source) {
      sessionSections.add(source)
      const unsubscribe = source.subscribe(() => publish(state))
      publish(state)
      return () => { unsubscribe(); sessionSections.delete(source); publish(state) }
    },
    registerHostPresentation(value) {
      if (hostPresentation) throw Error('Workspace host presentation already registered')
      hostPresentation = value; publish(state)
      return () => { if (hostPresentation === value) { hostPresentation = undefined; publish(state) } }
    },
  })
  ctx.inject(['workspacePresentation'], scope => {
    scope.effect(() => scope.workspacePresentation.register({ subscribe, getSnapshot: () => presentation }))
  })
  const refresh = () => loading ??= api('/heron-ai-workspaces')
    .then(value => publish({ items: value.items, error: (value.errors ?? []).join('；') }))
    .catch(error => publish({ ...state, error: error.message }))
    .finally(() => { loading = null })
      function Icon({ kind, ...props }) {
        const paths = kind === 'close' ? ['m6 6 12 12', 'M18 6 6 18']
          : kind === 'add' ? ['M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v4', 'M3 7h13', 'M3 7v12a2 2 0 0 0 2 2h7', 'M18 15v8', 'M14 19h8']
          : ['M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z', 'M3 9h18']
        return h('svg', { viewBox: '0 0 24 24', width: 22, height: 22, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6,
          strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, ...props }, paths.map((d, index) => h('path', { d, key: index })))
      }
      const pathKey = value => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      const folderName = value => value.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? value
      function ProjectEditor({ project }) {
        const dialog = React.useRef(null)
        const nameInput = React.useRef(null)
        const [title, setTitle] = React.useState(project.title)
        const [roots, setRoots] = React.useState(() => project.roots.map(root => root.path))
        const [primary, setPrimary] = React.useState(project.primaryPath ?? project.roots[0]?.path)
        const [error, setError] = React.useState('')
        const [saving, setSaving] = React.useState(false)
        const [picking, setPicking] = React.useState(false)
        const busy = saving || picking
        React.useEffect(() => {
          dialog.current.showModal()
          nameInput.current.focus()
          return () => dialog.current?.close()
        }, [])
        const addFolder = async () => {
          setPicking(true); setError('')
          try {
            const picked = await (window.__DSH_DIRECTORY_PICKER__?.pick ? window.__DSH_DIRECTORY_PICKER__.pick() : ctx.uiWorkspace.pickDirectory())
            if (picked && !roots.some(root => pathKey(root) === pathKey(picked))) {
              if (roots.length >= 32) throw Error('源文件夹最多 32 个')
              setRoots(previous => [...previous, picked])
            }
          } catch (failure) { setError(failure.message) }
          finally { setPicking(false) }
        }
        const removeFolder = root => {
          const next = roots.filter(value => value !== root)
          setRoots(next)
          if (root === primary) setPrimary(next[0])
        }
        const save = async action => {
          setSaving(true); setError('')
          try {
            const value = await api('/heron-ai-workspaces', { workspaceId: project.workspaceId, title, roots, primaryPath: primary, action })
            publish({ items: value.items, error: '' })
            closeEditor()
          } catch (failure) { setError(failure.message) }
          finally { setSaving(false) }
        }
        return h('dialog', { ref: dialog, className: 'heron-ai-project-editor', 'aria-labelledby': 'heron-ai-project-editor-title',
          onCancel: event => { event.preventDefault(); if (!busy) closeEditor() } },
          h('form', { onSubmit: event => { event.preventDefault(); if (!busy) void save('save') } },
            h('header', null, h('h2', { id: 'heron-ai-project-editor-title' }, '编辑项目'),
              h('button', { type: 'button', className: 'heron-ai-project-close', 'aria-label': '关闭', disabled: busy, onClick: closeEditor }, h(Icon, { kind: 'close' }))),
            h('label', { className: 'heron-ai-project-name' }, h('span', { className: 'heron-ai-project-name-icon' }, h(Icon, { kind: 'folder' })),
              h('input', { ref: nameInput, value: title, maxLength: 160, disabled: busy, 'aria-label': '项目名称', onChange: event => setTitle(event.target.value), autoComplete: 'off' })),
            h('h3', null, '源文件夹'),
            h('div', { className: 'heron-ai-project-folders' },
              roots.map(root => h('div', { className: 'heron-ai-project-folder', key: root, title: root },
                h(Icon, { kind: 'folder' }), h('span', { className: 'heron-ai-project-folder-name' }, folderName(root)),
                h('button', { type: 'button', className: 'heron-ai-project-primary' + (root === primary ? ' is-primary' : ''), disabled: busy,
                  'aria-label': root === primary ? `${folderName(root)}，主要文件夹` : `将 ${folderName(root)} 设为主要文件夹`,
                  onClick: () => setPrimary(root) }, root === primary ? '主要' : '设为主要'),
                h('button', { type: 'button', className: 'heron-ai-project-remove-folder', disabled: busy || roots.length === 1,
                  'aria-label': `移除 ${folderName(root)}`, onClick: () => removeFolder(root) }, h(Icon, { kind: 'close' })))),
              h('button', { type: 'button', className: 'heron-ai-project-add', disabled: busy, onClick: addFolder }, h(Icon, { kind: 'add' }), picking ? '正在选择…' : '添加文件夹')),
            error ? h('p', { className: 'heron-ai-project-error', role: 'alert' }, error) : null,
            h('footer', null,
              h('button', { type: 'button', className: 'heron-ai-project-remove', disabled: busy, onClick: () => save('remove') }, '移除本地项目'),
              h('span', { className: 'heron-ai-project-footer-spacer' }),
              h('button', { type: 'button', className: 'heron-ai-project-cancel', disabled: busy, onClick: closeEditor }, '取消'),
              h('button', { type: 'submit', className: 'heron-ai-project-save', disabled: busy || !title.trim() || !roots.length }, saving ? '保存中…' : '保存'))))
      }
      function ProjectEditorOverlay() {
        const project = React.useSyncExternalStore(subscribe, editorSnapshot)
        return project ? h(ProjectEditor, { key: project.workspaceId, project }) : null
      }
      const ICON_EMOJIS = ['🍜', '🎮', '🧪', '🛠️', '🚀', '📦', '🧩', '🔥', '🌲', '🏠', '🤖', '📊', '🎨', '⚙️', '🧠', '📝']
      const ICON_COLORS = ['#2f9e64', '#2f6fde', '#8b44ac', '#d9822b', '#d64545', '#3a3a42']
      const ICON_SIZE = 64
      // Every icon source renders into one square PNG data URL, so storage and display share one format.
      const renderIcon = draw => {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = ICON_SIZE
        draw(canvas.getContext('2d'))
        return canvas.toDataURL('image/png')
      }
      const textIcon = (text, color) => renderIcon(g => {
        g.fillStyle = color
        g.beginPath(); g.roundRect(0, 0, ICON_SIZE, ICON_SIZE, 14); g.fill()
        g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle'
        g.font = `700 ${[...text].length > 1 ? 26 : 36}px "Segoe UI","Microsoft YaHei UI",sans-serif`
        g.fillText(text, ICON_SIZE / 2, ICON_SIZE / 2 + 2)
      })
      const emojiIcon = emoji => renderIcon(g => {
        g.textAlign = 'center'; g.textBaseline = 'middle'
        g.font = '50px "Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif'
        g.fillText(emoji, ICON_SIZE / 2, ICON_SIZE / 2 + 3)
      })
      const imageIcon = file => new Promise((resolve, reject) => {
        if (!file || !file.type.startsWith('image/')) return reject(Error('请选择图片文件'))
        if (file.size > 4 * 1024 * 1024) return reject(Error('图片不能超过 4 MB'))
        const url = URL.createObjectURL(file)
        const image = new Image()
        image.onload = () => {
          URL.revokeObjectURL(url)
          const scale = Math.min(ICON_SIZE / image.naturalWidth, ICON_SIZE / image.naturalHeight)
          const width = image.naturalWidth * scale, height = image.naturalHeight * scale
          resolve(renderIcon(g => g.drawImage(image, (ICON_SIZE - width) / 2, (ICON_SIZE - height) / 2, width, height)))
        }
        image.onerror = () => { URL.revokeObjectURL(url); reject(Error('图片无法读取')) }
        image.src = url
      })
      function IconEditor({ editor }) {
        const dialog = React.useRef(null)
        const fileInput = React.useRef(null)
        const [tab, setTab] = React.useState(editor.icon?.kind === 'emoji' ? 'emoji' : editor.icon?.kind === 'text' ? 'text' : 'image')
        const [icon, setIcon] = React.useState(editor.icon)
        const [text, setText] = React.useState(editor.icon?.kind === 'text' ? editor.icon.text : [...(editor.title || '工')][0])
        const [color, setColor] = React.useState(editor.icon?.color ?? ICON_COLORS[0])
        const [error, setError] = React.useState('')
        const [over, setOver] = React.useState(false)
        React.useEffect(() => { dialog.current.showModal(); return () => dialog.current?.close() }, [])
        const close = () => { iconEditor = null; notify() }
        const apply = value => { setIcon(value); setError(''); saveDecoration(editor.target, { icon: value }) }
        const pickFile = file => { imageIcon(file).then(src => apply({ kind: 'image', src })).catch(failure => setError(failure.message)) }
        const applyText = (value, nextColor) => { const trimmed = [...value.trim()].slice(0, 2).join(''); if (trimmed) apply({ kind: 'text', text: trimmed, color: nextColor, src: textIcon(trimmed, nextColor) }) }
        return h('dialog', { ref: dialog, className: 'heron-ai-icon-editor', 'aria-labelledby': 'heron-ai-icon-editor-title',
          onCancel: event => { event.preventDefault(); close() } },
          h('header', null,
            h('span', { className: 'heron-ai-icon-preview' }, icon ? h('img', { src: icon.src, alt: '' }) : h(Icon, { kind: 'folder' })),
            h('div', null, h('h2', { id: 'heron-ai-icon-editor-title' }, '工作区图标'), h('p', null, editor.title)),
            h('button', { type: 'button', className: 'heron-ai-project-close', 'aria-label': '关闭', onClick: close }, h(Icon, { kind: 'close' }))),
          h('div', { className: 'heron-ai-icon-tabs', role: 'tablist' }, [['image', '图片'], ['emoji', 'Emoji'], ['text', '文字']].map(([id, label]) =>
            h('button', { key: id, type: 'button', role: 'tab', 'aria-selected': tab === id, onClick: () => setTab(id) }, label))),
          tab === 'image' ? h('button', { type: 'button', className: 'heron-ai-icon-drop' + (over ? ' is-over' : ''),
            onClick: () => fileInput.current.click(),
            onDragOver: event => { event.preventDefault(); setOver(true) }, onDragLeave: () => setOver(false),
            onDrop: event => { event.preventDefault(); setOver(false); pickFile(event.dataTransfer.files[0]) } },
            h('span', null, '点击上传，或把图片拖到这里'), h('small', null, 'PNG / SVG / ICO / JPG，自动缩放为 64×64'),
            h('input', { ref: fileInput, type: 'file', hidden: true, accept: 'image/*',
              onChange: event => { pickFile(event.target.files[0]); event.target.value = '' } }))
          : tab === 'emoji' ? h('div', { className: 'heron-ai-icon-emojis' }, ICON_EMOJIS.map(emoji =>
            h('button', { key: emoji, type: 'button', 'aria-pressed': icon?.kind === 'emoji' && icon.emoji === emoji,
              onClick: () => apply({ kind: 'emoji', emoji, src: emojiIcon(emoji) }) }, emoji)))
          : h('div', { className: 'heron-ai-icon-text' },
            h('input', { value: text, maxLength: 4, 'aria-label': '图标文字', placeholder: '字',
              onChange: event => { setText(event.target.value); applyText(event.target.value, color) } }),
            h('div', { className: 'heron-ai-icon-colors' }, ICON_COLORS.map(value => h('button', { key: value, type: 'button',
              'aria-label': value, 'aria-pressed': value === color, style: { background: value },
              onClick: () => { setColor(value); applyText(text, value) } }))),
            h('small', null, '最多 2 个字符')),
          error ? h('p', { className: 'heron-ai-project-error', role: 'alert' }, error) : null,
          h('footer', null,
            h('button', { type: 'button', className: 'heron-ai-project-cancel', onClick: () => { setIcon(undefined); saveDecoration(editor.target, { icon: undefined }) } }, '恢复默认'),
            h('span', { className: 'heron-ai-project-footer-spacer' }),
            h('button', { type: 'button', className: 'heron-ai-project-save', onClick: close }, '完成')))
      }
      function IconEditorOverlay() {
        const editor = React.useSyncExternalStore(subscribe, iconEditorSnapshot)
        return editor ? h(IconEditor, { key: decorationKey(editor.target), editor }) : null
      }
  function WorkspaceStatus() {
    const current = React.useSyncExternalStore(subscribe, snapshot)
    return current.error ? h('button', { type: 'button', className: 'heron-ai-workspace-sync-error', title: current.error,
      onClick: () => { void refresh() } }, '工作区同步失败 · 重试') : null
  }
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'heron-ai-project-editor' }, ProjectEditorOverlay))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'heron-ai-workspace-icon-editor' }, IconEditorOverlay))
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({ name: 'sidebar.footer.action', id: 'heron-ai-workspace-status' }, WorkspaceStatus))
  ctx.effect(() => {
    void refresh()
    void loadDecorations()
    const timer = setInterval(() => { void refresh() }, 30000)
    const onFocus = () => { if (document.visibilityState === 'visible') void refresh() }
    document.addEventListener('visibilitychange', onFocus)
    const tag = document.createElement('style')
        tag.textContent = `
.heron-ai-workspace-sync-error{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;padding:8px;cursor:pointer}
.heron-ai-project-editor{box-sizing:border-box;width:min(572px,calc(100vw - 48px));max-height:calc(100vh - 64px);overflow:auto;margin:auto;border:1px solid var(--dsw-alias-border-l4);border-radius:22px;padding:22px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;box-shadow:0 20px 70px #0003}
.heron-ai-project-editor::backdrop{background:#0007}
.heron-ai-project-editor *{box-sizing:border-box}
.heron-ai-project-editor button,.heron-ai-project-editor input{font:inherit;color:inherit}
.heron-ai-project-editor button{cursor:pointer;border:0;background:none}
.heron-ai-project-editor button:disabled{cursor:default;opacity:.4}
.heron-ai-project-editor header{display:flex;align-items:center;justify-content:space-between;margin-bottom:18px}
.heron-ai-project-editor h2{margin:0;font-size:24px;font-weight:650;line-height:1.3}
.heron-ai-project-close{display:flex;padding:4px;color:var(--dsw-alias-label-secondary)!important;border-radius:6px}
.heron-ai-project-close:hover{background:var(--dsw-alias-bg-layer-3)}
.heron-ai-project-name{display:flex;align-items:center;height:44px;border:1px solid var(--dsw-alias-border-l4);border-radius:14px;overflow:hidden;transition:border-color .15s}
.heron-ai-project-name:focus-within{border-color:var(--dsw-alias-label-secondary)}
.heron-ai-project-name-icon{display:flex;align-items:center;justify-content:center;align-self:stretch;width:44px;flex-shrink:0;border-right:1px solid var(--dsw-alias-border-l4)}
.heron-ai-project-name input{width:100%;height:100%;padding:0 10px;min-width:0;border:0;outline:0;background:none;font-size:17px}
.heron-ai-project-editor h3{font-size:17px;font-weight:600;margin:16px 0 8px}
.heron-ai-project-folders{border:1px solid var(--dsw-alias-border-l4);border-radius:12px;overflow:hidden}
.heron-ai-project-folder{display:flex;align-items:center;gap:10px;min-height:53px;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l4)}
.heron-ai-project-folder>svg{flex-shrink:0;color:var(--dsw-alias-label-secondary)}
.heron-ai-project-folder-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:17px}
.heron-ai-project-primary{opacity:0;border:1px solid var(--dsw-alias-border-l4)!important;border-radius:13px;padding:3px 10px;white-space:nowrap;color:var(--dsw-alias-label-secondary)!important;font-size:15px!important}
.heron-ai-project-primary.is-primary,.heron-ai-project-folder:hover .heron-ai-project-primary,.heron-ai-project-folder:focus-within .heron-ai-project-primary{opacity:1}
.heron-ai-project-remove-folder{display:flex;align-items:center;justify-content:center;padding:3px;color:var(--dsw-alias-label-secondary)!important}
.heron-ai-project-remove-folder svg{width:16px;height:16px}
.heron-ai-project-add{display:flex;gap:10px;align-items:center;width:100%;padding:15px 14px;text-align:left;font-size:17px!important}
.heron-ai-project-add:hover{background:var(--dsw-alias-bg-layer-3)}
.heron-ai-project-add svg{color:var(--dsw-alias-label-secondary)}
.heron-ai-project-editor footer{display:flex;align-items:center;gap:12px;margin-top:22px}
.heron-ai-project-editor footer button{border-radius:12px;padding:6px 16px;font-size:17px;line-height:1.4}
.heron-ai-project-remove{color:#fa6c64!important;background:color-mix(in srgb,#fa6c64 10%,transparent)!important}
.heron-ai-project-footer-spacer{flex:1}
.heron-ai-project-cancel{color:var(--dsw-alias-label-secondary)!important;padding-inline:10px!important}
.heron-ai-project-save{background:var(--dsw-alias-label-primary)!important;color:var(--dsw-alias-bg-base)!important;min-width:72px}
.heron-ai-project-error{font-size:13px;color:#fa6c64;margin:12px 0 0;overflow-wrap:anywhere}
@media(max-width:520px){.heron-ai-project-editor{padding:18px}.heron-ai-project-editor footer{gap:8px}.heron-ai-project-editor footer button{padding:6px 10px;font-size:14px}.heron-ai-project-primary{font-size:13px!important;padding:3px 7px}}
.heron-ai-icon-editor{box-sizing:border-box;width:min(340px,calc(100vw - 32px));margin:auto;border:1px solid var(--dsw-alias-border-l4);border-radius:16px;padding:16px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;box-shadow:0 20px 70px #0003}
.heron-ai-icon-editor::backdrop{background:#0005}
.heron-ai-icon-editor *{box-sizing:border-box}
.heron-ai-icon-editor button,.heron-ai-icon-editor input{font:inherit;color:inherit}
.heron-ai-icon-editor button{cursor:pointer;border:0;background:none}
.heron-ai-icon-editor header{display:flex;align-items:center;gap:12px;margin-bottom:14px}
.heron-ai-icon-editor header>div{flex:1;min-width:0}
.heron-ai-icon-editor h2{margin:0;font-size:15px;font-weight:650}
.heron-ai-icon-editor header p{margin:2px 0 0;font-size:12px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.heron-ai-icon-preview{display:grid;place-items:center;width:44px;height:44px;flex:none;border-radius:12px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary)}
.heron-ai-icon-preview img{width:30px;height:30px;object-fit:contain}
.heron-ai-icon-tabs{display:flex;gap:4px;padding:3px;border-radius:10px;background:var(--dsw-alias-bg-layer-1, #0002);margin-bottom:12px}
.heron-ai-icon-tabs button{flex:1;height:28px;border-radius:7px!important;font-size:13px!important;color:var(--dsw-alias-label-secondary)!important}
.heron-ai-icon-tabs button[aria-selected=true]{background:var(--dsw-alias-bg-layer-3)!important;color:var(--dsw-alias-label-primary)!important}
.heron-ai-icon-drop{display:flex!important;flex-direction:column;align-items:center;justify-content:center;gap:4px;width:100%;height:96px;border:1px dashed var(--dsw-alias-border-l4)!important;border-radius:12px!important;font-size:13px!important;color:var(--dsw-alias-label-secondary)!important}
.heron-ai-icon-drop small{font-size:11px;color:var(--dsw-alias-label-tertiary)}
.heron-ai-icon-drop:hover,.heron-ai-icon-drop.is-over{border-color:var(--dsw-alias-state-business-primary)!important;color:var(--dsw-alias-label-primary)!important}
.heron-ai-icon-emojis{display:grid;grid-template-columns:repeat(8,1fr);gap:4px}
.heron-ai-icon-emojis button{height:34px;border-radius:8px!important;font-size:18px!important;background:var(--dsw-alias-bg-layer-3)!important}
.heron-ai-icon-emojis button[aria-pressed=true]{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}
.heron-ai-icon-text{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.heron-ai-icon-text input{width:64px;height:34px;border:1px solid var(--dsw-alias-border-l4);border-radius:8px;background:none;text-align:center;font-size:16px;outline:0}
.heron-ai-icon-text input:focus{border-color:var(--dsw-alias-label-secondary)}
.heron-ai-icon-text small{width:100%;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.heron-ai-icon-colors{display:flex;gap:6px}
.heron-ai-icon-colors button{width:22px;height:22px;border-radius:6px!important}
.heron-ai-icon-colors button[aria-pressed=true]{outline:2px solid var(--dsw-alias-label-primary);outline-offset:1px}
.heron-ai-icon-editor footer{display:flex;align-items:center;gap:8px;margin-top:16px}
.heron-ai-icon-editor footer button{border-radius:10px;padding:5px 14px;font-size:13px}
`
    document.head.appendChild(tag)
    return () => { disposed = true; clearInterval(timer); document.removeEventListener('visibilitychange', onFocus); tag.remove() }
  })
}
