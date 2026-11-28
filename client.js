window.__ModuleLoader__.load({
  id: 'dsh-appshot',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /**
     * Poll cadence, in milliseconds.
     *
     * The interval bounds how long a finished capture waits before the page
     * notices it, so it adds directly to the perceived latency: an 800 ms poll
     * made a 180 ms capture feel like a second. Short intervals are cheap
     * while a capture is expected, so the poll starts fast and backs off when
     * nothing is waiting — a page sitting idle for minutes must not send
     * twenty requests a second.
     */
    const POLL_FAST_MS = 120
    const POLL_IDLE_MS = 1500

    /** How long the fly-in takes, in milliseconds. */
    const FLY_MS = 420

    /**
     * Snapshots captured but not yet attached.
     *
     * The reference codec is called at send time, long after the capture, so
     * the text has to outlive the click. Entries are dropped once the message
     * leaves, or after this many captures, whichever comes first.
     */
    const pending = new Map()
    const MAX_PENDING = 12

    /** Prefix that makes an appshot reference distinguishable from other sources. */
    const REF_PREFIX = 'appshot:'

    /**
     * Display label for one capture.
     *
     * The application leads: "appshot" is the same word for every snapshot and
     * carries no information, while the process name is what a reader needs to
     * recognise the capture at a glance. The window title follows as the
     * subject, and is trimmed because real titles run long.
     *
     * @param {object} shot - snapshot payload.
     * @returns {string} a short label.
     */
    function appshotLabel(shot) {
      const app = shot?.application?.name || ''
      const title = String(shot?.windowTitle || '').trim()
      const subject = title.length > 48 ? `${title.slice(0, 47)}…` : title

      if (app && subject && subject !== app) return `${app} · ${subject}`
      if (app) return app
      if (subject) return subject
      return '窗口'
    }

    /**
     * Window used by the "automatic" destination rule.
     *
     * Consecutive appshots belong together: taking several in a row and having
     * each open a new chat would scatter one reading session across many
     * conversations.
     */
    const RECENT_CHAT_MS = 60_000

    /**
     * Settings page for Appshots.
     *
     * Layout follows the host's own settings pages: a title, a short
     * description, then grouped rows on a bordered panel. Controls are written
     * here rather than imported so the entry keeps working when a Client
     * package changes shape; only `--dsw-alias-*` tokens are referenced.
     */
    const STYLE_ID = 'dsh-appshot-settings-style'
    const CSS = `
.dsh-appshot-page {
  display: flex;
  flex-direction: column;
  gap: 20px;
  /* Fill the panel without exceeding it: the host section already supplies
     outer spacing, and an unconstrained flex child overflows on a narrow
     window. */
  width: 100%;
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
  padding: 4px 0 32px;
  color: var(--dsw-alias-label-primary);
}
.dsh-appshot-head h1 { margin: 0 0 6px; font-size: 26px; font-weight: 600; letter-spacing: -0.01em; }
.dsh-appshot-head p { margin: 0; font-size: 13px; line-height: 1.55; color: var(--dsw-alias-label-secondary); }
.dsh-appshot-card {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  overflow: hidden;
  background: var(--dsw-alias-bg-layer-2);
}
.dsh-appshot-row {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 16px 18px;
  min-height: 56px;
  box-sizing: border-box;
  min-width: 0;
}
.dsh-appshot-row + .dsh-appshot-row { border-top: 1px solid var(--dsw-alias-border-l2); }
.dsh-appshot-rowText { flex: 1 1 auto; min-width: 0; }
.dsh-appshot-rowTitle { font-size: 14px; line-height: 1.4; font-weight: 500; }
.dsh-appshot-rowHint { margin-top: 3px; font-size: 12.5px; line-height: 1.45; color: var(--dsw-alias-label-tertiary); }
.dsh-appshot-switch { flex: 0 0 auto; position: relative; width: 44px; height: 26px; border: none; border-radius: 999px; cursor: pointer; background: var(--dsw-alias-bg-mask-1); transition: background 160ms ease; padding: 0; }
.dsh-appshot-switch[aria-checked="true"] { background: var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4D6BFE); }
.dsh-appshot-switch:disabled { opacity: 0.45; cursor: default; }
.dsh-appshot-knob { position: absolute; top: 3px; left: 3px; width: 20px; height: 20px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,0.3); transition: transform 160ms cubic-bezier(0.3, 0.7, 0.4, 1); }
.dsh-appshot-switch[aria-checked="true"] .dsh-appshot-knob { transform: translateX(18px); }
.dsh-appshot-value {
  flex: 0 0 auto;
  /* Never wider than the row: the hotkey text must stay whole even when the
     settings panel is narrow. */
  max-width: 45%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 13px;
  letter-spacing: 0.03em;
  color: var(--dsw-alias-label-secondary);
  padding: 6px 10px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-mask-1);
  font-variant-numeric: tabular-nums;
}
.dsh-appshot-select { flex: 0 0 auto; height: 34px; padding: 0 30px 0 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 9px; background: transparent; color: var(--dsw-alias-label-primary); font-size: 13px; cursor: pointer; appearance: none; background-image: linear-gradient(45deg, transparent 50%, currentColor 50%), linear-gradient(135deg, currentColor 50%, transparent 50%); background-position: calc(100% - 16px) 14px, calc(100% - 11px) 14px; background-size: 5px 5px, 5px 5px; background-repeat: no-repeat; }
.dsh-appshot-select:hover { background-color: var(--dsw-alias-interactive-bg-hover); }
.dsh-appshot-status { display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--dsw-alias-label-tertiary); padding: 0 2px; }
.dsh-appshot-dot { flex: 0 0 auto; width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-label-tertiary); }
.dsh-appshot-dot[data-state="on"] { background: var(--dsw-alias-state-success-primary); }
.dsh-appshot-dot[data-state="off"] { background: var(--dsw-alias-state-error-primary); }
.dsh-appshot-dot[data-state="unknown"] { background: transparent; border: 1px solid var(--dsw-alias-label-tertiary); }
`

    /** @returns {() => void} disposer removing the stylesheet. */
    function installStyles() {
      if (document.getElementById(STYLE_ID)) return () => {}
      const tag = document.createElement('style')
      tag.id = STYLE_ID
      tag.textContent = CSS
      document.head.appendChild(tag)
      return () => {
        tag.remove()
      }
    }

    /**
     * One labelled switch row.
     * @param {object} props - row props.
     * @returns {object} React element.
     */
    function SwitchRow({ title, hint, checked, onChange, disabled }) {
      return h(
        'div',
        { className: 'dsh-appshot-row' },
        h(
          'div',
          { className: 'dsh-appshot-rowText' },
          h('div', { className: 'dsh-appshot-rowTitle' }, title),
          hint ? h('div', { className: 'dsh-appshot-rowHint' }, hint) : null,
        ),
        h(
          'button',
          {
            type: 'button',
            role: 'switch',
            'aria-checked': checked ? 'true' : 'false',
            'aria-label': title,
            className: 'dsh-appshot-switch',
            disabled: disabled === true,
            onClick: () => onChange(!checked),
          },
          h('span', { className: 'dsh-appshot-knob' }),
        ),
      )
    }

    /**
     * Settings panel body.
     * @param {object} props - slot props.
     * @returns {object} React element.
     */
    function AppshotSettings() {
      const [state, setState] = React.useState({
        status: 'loading',
        hotkey: 'Ctrl + Ctrl',
        sound: true,
        captureText: true,
        destination: 'automatic',
        installed: false,
        error: null,
      })

      React.useEffect(() => {
        let cancelled = false
        void (async () => {
          try {
            const response = await fetch('/appshot/settings', { cache: 'no-store' })
            if (cancelled) return
            if (!response.ok) {
              setState((prev) => ({ ...prev, status: 'error', error: '设置读取失败' }))
              return
            }
            const data = await response.json()
            if (cancelled) return
            setState((prev) => ({ ...prev, ...data, status: 'ready', error: null }))
          } catch {
            if (!cancelled) setState((prev) => ({ ...prev, status: 'error', error: '设置读取失败' }))
          }
        })()
        return () => {
          cancelled = true
        }
      }, [])

      /**
       * Persist one setting, reverting the optimistic change when it fails.
       * @param {string} key - setting name.
       * @param {unknown} value - new value.
       */
      const update = React.useCallback((key, value) => {
        setState((prev) => ({ ...prev, [key]: value, error: null }))
        void (async () => {
          try {
            const response = await fetch('/appshot/settings', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ [key]: value }),
            })
            if (!response.ok) throw new Error(String(response.status))
            const data = await response.json()
            setState((prev) => ({ ...prev, ...data, error: null }))
          } catch {
            setState((prev) => ({ ...prev, [key]: !value, error: '未能保存，请重试' }))
          }
        })()
      }, [])

      const disabled = state.status !== 'ready'

      return h(
        'div',
        { className: 'dsh-appshot-page' },
        h(
          'div',
          { className: 'dsh-appshot-head' },
          h('h1', null, '应用快照'),
          h('p', null, '同时按下左右两个 Ctrl，把最前面的应用窗口连同它向系统暴露的文字一起送进输入框——包含滚动到屏幕外的部分，不需要 OCR。'),
        ),
        h(
          'div',
          { className: 'dsh-appshot-card' },
          h(
            'div',
            { className: 'dsh-appshot-row' },
            h(
              'div',
              { className: 'dsh-appshot-rowText' },
              h('div', { className: 'dsh-appshot-rowTitle' }, '快捷键'),
              h(
                'div',
                { className: 'dsh-appshot-rowHint' },
                state.hotkey === 'none'
                  ? '已关闭，按快捷键不会触发'
                  : '同时按下左右两个 Ctrl 键',
              ),
            ),
            h(
              'select',
              {
                className: 'dsh-appshot-select',
                value: state.hotkey,
                disabled,
                'aria-label': '快捷键',
                onChange: (event) => update('hotkey', event.target.value),
              },
              h('option', { value: 'ctrl-ctrl' }, 'Ctrl + Ctrl'),
              h('option', { value: 'none' }, '无'),
            ),
          ),
          h(
            'div',
            { className: 'dsh-appshot-row' },
            h(
              'div',
              { className: 'dsh-appshot-rowText' },
              h('div', { className: 'dsh-appshot-rowTitle' }, '快照发送到'),
              h(
                'div',
                { className: 'dsh-appshot-rowHint' },
                state.destination === 'automatic'
                  ? '最近用过当前会话就继续用，否则新开一个会话'
                  : state.destination === 'current'
                    ? '始终放进当前会话'
                    : '始终新开会话并切过去',
              ),
            ),
            h(
              'select',
              {
                className: 'dsh-appshot-select',
                value: state.destination,
                disabled,
                'aria-label': '快照发送到',
                onChange: (event) => update('destination', event.target.value),
              },
              h('option', { value: 'automatic' }, '自动'),
              h('option', { value: 'current' }, '当前会话'),
              h('option', { value: 'new' }, '新会话'),
            ),
          ),
          h(SwitchRow, {
            title: '附带窗口文字',
            hint: '把窗口暴露的文本一起发给模型，包括滚动到屏幕外的部分',
            checked: state.captureText,
            disabled,
            onChange: (value) => update('captureText', value),
          }),
          h(SwitchRow, {
            title: '播放提示音',
            hint: '截取窗口时播放快门音',
            checked: state.sound,
            disabled,
            onChange: (value) => update('sound', value),
          }),
        ),
        h(
          'div',
          { className: 'dsh-appshot-status' },
          h('span', {
            className: 'dsh-appshot-dot',
            'data-state': state.status !== 'ready' ? 'unknown' : state.installed ? 'on' : 'off',
          }),
          h(
            'span',
            null,
            state.status === 'loading'
              ? '正在读取设置…'
              : state.error
                ? state.error
                : state.installed
                  ? '快捷键已就绪'
                  : '快捷键未就绪，重启 DSH 后再试',
          ),
        ),
      )
    }

    return {
      name: 'appshot-client',
      inject: ['conversation', 'sessions', 'slots', 'inputTriggers', 'uiWorkspace', 'uiConversation'],

      apply(ctx) {
        const state = {
          polls: 0,
          hits: 0,
          attached: 0,
          animated: 0,
          inserted: 0,
          lastError: null,
          lastStage: 'boot',
          history: [],
        }
        globalThis.__DSH_APPSHOT__ = state

        /**
         * Record one pipeline stage for later inspection.
         * @param {string} stage - stage name.
         * @param {string} [detail] - extra detail.
         */
        function mark(stage, detail) {
          state.lastStage = detail ? `${stage}: ${detail}` : stage
          state.history.push(state.lastStage)
          if (state.history.length > 40) state.history.shift()
        }

        ctx.effect(installStyles, 'appshot: settings styles')
        ctx.effect(
          () =>
            ctx.slots.inject('settings.section', () =>
              ctx.slots.register(
                {
                  name: 'settings.section',
                  id: 'appshot',
                  order: 40,
                  // Without a label the navigation row renders the icon with no
                  // name. Every other settings section supplies one; this is the
                  // field the shell reads for the row text, not the plugin's own
                  // locale title.
                  label: () => '应用快照',
                },
                AppshotSettings,
              ),
            ),
          'appshot: settings section',
        )

        // ---------------------------------------------------------------
        // Settings navigation icon.
        //
        // Without a registration the shell falls back to a generic gear, which
        // says nothing about what this section does. The glyph is a viewfinder:
        // the same shape as icon.svg, drawn inline because a Client module
        // cannot fetch its own package asset.
        // ---------------------------------------------------------------
        function AppshotNavIcon({ size = 16, active = false }) {
          const stroke = active ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)'
          return h(
            'svg',
            {
              width: size,
              height: size,
              viewBox: '0 0 24 24',
              fill: 'none',
              'aria-hidden': 'true',
              style: { display: 'block' },
            },
            // Four corner brackets: the capture frame.
            h('path', {
              d: 'M3 8V5a2 2 0 0 1 2-2h3',
              stroke, strokeWidth: 1.8, strokeLinecap: 'round',
            }),
            h('path', {
              d: 'M16 3h3a2 2 0 0 1 2 2v3',
              stroke, strokeWidth: 1.8, strokeLinecap: 'round',
            }),
            h('path', {
              d: 'M21 16v3a2 2 0 0 1-2 2h-3',
              stroke, strokeWidth: 1.8, strokeLinecap: 'round',
            }),
            h('path', {
              d: 'M8 21H5a2 2 0 0 1-2-2v-3',
              stroke, strokeWidth: 1.8, strokeLinecap: 'round',
            }),
            // The captured window inside the frame.
            h('rect', {
              x: 8, y: 9, width: 8, height: 6, rx: 1.5,
              stroke, strokeWidth: 1.6,
            }),
          )
        }

        ctx.effect(
          () =>
            ctx.slots.inject('settings.section.icon', function* () {
              yield ctx.slots.register(
                { name: 'settings.section.icon', id: 'appshot', order: 40 },
                AppshotNavIcon,
              )
            }),
          'appshot: settings nav icon',
        )

        // ---------------------------------------------------------------
        // Reference source: carries the accessibility tree into the prompt.
        //
        // The composer only sends what the draft holds, and a file attachment
        // reaches the model as a path it must go read. A reference is the one
        // public route that puts arbitrary text into the submitted message:
        // `clipboardText` decides what the draft shows, `serialize` decides
        // what the model receives. So the draft shows a short chip and the
        // model gets the whole tree.
        // ---------------------------------------------------------------
        ctx.effect(
          () =>
            ctx.inputTriggers.registerSource({
              trigger: '@',
              name: 'appshot',
              order: 90,
              showGroupTitle: false,
              candidates(_session, req) {
                const query = String(req?.query ?? '').toLowerCase()
                const rows = []
                for (const [id, shot] of pending) {
                  const label = appshotLabel(shot)
                  if (query && !label.toLowerCase().includes(query)) continue
                  rows.push({
                    name: id,
                    label,
                    description: `${shot.width}×${shot.height}${shot.text ? '，含窗口文字' : ''}`,
                    value: id,
                  })
                }
                return Promise.resolve(rows)
              },
              onPick({ candidate }) {
                const id = String(candidate?.value ?? '')
                const shot = pending.get(id)
                if (!shot) return undefined
                return {
                  insert: {
                    source: 'appshot',
                    ref: id,
                    label: appshotLabel(shot),
                    appearance: 'file',
                    clipboardText: `[${appshotLabel(shot)}]`,
                  },
                }
              },
              codec: {
                clipboardText: (ref) => {
                  const shot = pending.get(String(ref).replace(REF_PREFIX, ''))
                  return `[应用快照: ${shot?.windowTitle || '窗口'}]`
                },
                serialize: (ref) => {
                  const id = String(ref).replace(REF_PREFIX, '')
                  const shot = pending.get(id)
                  if (!shot) return Promise.resolve('')
                  // Full tree, inline in the message: this is what the model
                  // reads, and it never appears in the composer.
                  return Promise.resolve(shot.text || '')
                },
              },
            }),
          'appshot: @ reference source',
        )

        // ---------------------------------------------------------------
        // Transcript presentation.
        //
        // The reference serializes to the whole accessibility tree, which is
        // what the model needs. Left alone, the sent bubble would show
        // thousands of lines. A UserText rule claims that span and a node
        // component renders it as one expandable card — the same mechanism
        // `@file` references use. The claim changes only how the span looks;
        // the message still carries every line to the model.
        // ---------------------------------------------------------------
        const ENVELOPE = /<appshot\b[\s\S]*?<\/appshot>/u

        /**
         * Transcript card for one envelope.
         * @param {object} props - node props supplied by the slot.
         * @returns {object} element.
         */
        function AppshotNode({ raw, interactive }) {
          const [open, setOpen] = React.useState(false)
          const text = typeof raw === 'string' ? raw : ''
          const openTag = text.slice(0, text.indexOf('>') + 1)
          const appMatch = /\bapp="([^"]*)"/u.exec(openTag)
          const titleMatch = /window-title="([^"]*)"/u.exec(openTag)
          const app = appMatch && appMatch[1] ? appMatch[1] : ''
          const title = titleMatch && titleMatch[1] ? titleMatch[1] : ''
          // Application first for the same reason as the chip: it is what
          // identifies the capture, and it stays stable while the page title
          // changes.
          const subject = title.length > 48 ? `${title.slice(0, 47)}…` : title
          const label = app && subject && subject !== app ? `${app} · ${subject}` : app || subject || '窗口'
          const lines = text ? text.split('\n').length : 0

          return h(
            'div',
            {
              'data-appshot-card': 'true',
              style: {
                margin: '6px 0',
                border: '1px solid var(--dsw-alias-border-l2)',
                borderRadius: '10px',
                background: 'var(--dsw-alias-bg-layer-2)',
                overflow: 'hidden',
                maxWidth: '100%',
              },
            },
            h(
              'button',
              {
                type: 'button',
                onClick: interactive ? () => setOpen((v) => !v) : undefined,
                disabled: !interactive,
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  width: '100%',
                  padding: '10px 12px',
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-primary)',
                  font: 'inherit',
                  fontSize: '13px',
                  textAlign: 'left',
                  cursor: interactive ? 'pointer' : 'default',
                },
              },
              h('span', { 'aria-hidden': 'true' }, '🖼'),
              h(
                'span',
                {
                  style: {
                    flex: '1 1 auto',
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  },
                },
                label,
              ),
              h(
                'span',
                {
                  style: {
                    flex: '0 0 auto',
                    color: 'var(--dsw-alias-label-tertiary)',
                    fontSize: '12px',
                  },
                },
                `${lines} 行${interactive ? (open ? ' · 收起' : ' · 展开') : ''}`,
              ),
            ),
            open
              ? h(
                  'pre',
                  {
                    style: {
                      margin: 0,
                      padding: '0 12px 12px',
                      maxHeight: '360px',
                      overflow: 'auto',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                      fontSize: '12px',
                      lineHeight: 1.5,
                      color: 'var(--dsw-alias-label-secondary)',
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    },
                  },
                  text,
                )
              : null,
          )
        }

        ctx.effect(
          () => {
            const rule = {
              id: 'appshot',
              // Between plain text and `@file` links: an envelope never starts
              // where a path rule would also claim.
              order: 60,
              match(text, from) {
                const found = ENVELOPE.exec(text.slice(from))
                if (!found) return undefined
                const start = from + found.index
                const end = start + found[0].length
                return {
                  id: 'appshot',
                  start,
                  end,
                  data: { envelope: found[0] },
                }
              },
            }
            const off = ctx.uiConversation.userText.register(rule)
            return () => {
              off?.()
            }
          },
          'appshot: transcript rule',
        )

        ctx.effect(
          () =>
            ctx.slots.inject('conversation.user.text.node', function* () {
              yield ctx.slots.register(
                { name: 'conversation.user.text.node', key: 'appshot', priority: 100 },
                AppshotNode,
              )
            }),
          'appshot: transcript node',
        )

        /**
         * Sessions that currently hold a live scope, newest first.
         * @returns {string[]} candidate session ids.
         */
        function candidateSessions() {
          try {
            const list = ctx.sessions.list.getSnapshot()
            const ids = Array.isArray(list?.ids) ? list.ids : []
            return [...ids].reverse()
          } catch {
            return []
          }
        }

        /**
         * The Session whose conversation the page is currently showing.
         *
         * The workspace service keeps its selection private, but it persists
         * that selection under a known storage key, so reading it here gives
         * the actual current chat rather than a guess from list order. List
         * order is "most recently updated", which after a new Session is
         * created points at the new Session — using it as "current" is what
         * made every capture open another chat.
         *
         * @returns {string|undefined} the current session id.
         */
        function currentSessionId() {
          const live = candidateSessions()
          const isLive = (id) => id !== undefined && id !== null && live.includes(String(id))

          try {
            const raw = window.localStorage?.getItem('dsh.sessions.current')
            if (raw) {
              const parsed = JSON.parse(raw)
              // The store persists either the value or a wrapper holding it.
              const candidate =
                parsed?.sessionId ??
                parsed?.value?.sessionId ??
                parsed?.value ??
                parsed
              if (typeof candidate === 'string' && isLive(candidate)) return candidate
            }
          } catch {
            // Fall through to the last-resort guess below.
          }

          return live[0]
        }

        /**
         * When this plugin last saw each Session on screen.
         *
         * The catalog's `updatedAt` records when the conversation's content
         * changed, not when the user was looking at it — a chat opened five
         * seconds ago may have been written hours before. "Recently used" has
         * to mean observed presence, so the switch is timestamped here.
         *
         * @type {Map<string, number>}
         */
        const seen = new Map()

        /** Remember which Session is on screen, refreshing its timestamp. */
        function observeCurrent() {
          const id = currentSessionId()
          if (id) seen.set(id, Date.now())
        }

        /**
         * Whether a Session was on screen within the recent-chat window.
         * @param {string} sessionId - session identity.
         * @returns {boolean} true when it counts as recently used.
         */
        function isRecent(sessionId) {
          if (!sessionId) return false
          const at = seen.get(sessionId)
          return typeof at === 'number' && Date.now() - at < RECENT_CHAT_MS
        }

        /**
         * Where a capture should land, honouring the configured destination.
         *
         * The automatic rule follows the one Codex documents: keep using the
         * current chat when it was used recently, otherwise start a new chat.
         *
         * @returns {{mode: 'current'|'new', sessionId?: string}} the decision.
         */
        function chooseTarget() {
          const destination = state.destination || 'automatic'
          const current = currentSessionId()

          if (destination === 'current') return { mode: 'current', sessionId: current }
          if (destination === 'new') return { mode: 'new' }

          if (current && isRecent(current)) return { mode: 'current', sessionId: current }
          return { mode: 'new' }
        }

        /**
         * Locate the composer on screen, falling back to its usual place.
         * @returns {{left: number, top: number, width: number, height: number}} rect.
         */
        function railRect() {
          for (const selector of ['[data-composer-card]', '[data-composer-overlay]']) {
            for (const node of document.querySelectorAll(selector)) {
              if (!node || node.hidden) continue
              const style = window.getComputedStyle(node)
              if (style.display === 'none' || style.visibility === 'hidden') continue
              const box = node.getBoundingClientRect()
              if (box.width <= 0 || box.height <= 0) continue
              if (box.top < window.innerHeight * 0.35) continue
              return { left: box.left, top: box.top, width: box.width, height: box.height }
            }
          }
          const width = window.innerWidth
          return { left: width * 0.5 - 260, top: window.innerHeight * 0.72, width: 520, height: 120 }
        }

        /**
         * Draw the thumbnail flying from the captured window into the composer.
         * @param {object} shot - snapshot payload, including source bounds.
         * @param {Blob} blob - captured PNG bytes.
         * @returns {{cancel: () => void}|null} a handle that removes the overlay.
         */
        function flyIn(shot, blob) {
          try {
            const target = railRect()
            const url = URL.createObjectURL(blob)
            const layer = document.createElement('div')
            layer.setAttribute('data-appshot-flyin', 'true')
            Object.assign(layer.style, {
              position: 'fixed',
              inset: '0',
              pointerEvents: 'none',
              zIndex: '2147483000',
            })

            const thumb = document.createElement('img')
            thumb.src = url
            Object.assign(thumb.style, {
              position: 'fixed',
              objectFit: 'cover',
              borderRadius: '8px',
              boxShadow: '0 12px 40px rgba(0, 0, 0, 0.35)',
              willChange: 'transform, opacity',
              transformOrigin: 'top left',
            })

            const hasSource =
              typeof shot.sourceX === 'number' &&
              typeof shot.sourceY === 'number' &&
              typeof shot.sourceWidth === 'number' &&
              typeof shot.sourceHeight === 'number' &&
              shot.sourceWidth > 0 &&
              shot.sourceHeight > 0

            const start = hasSource
              ? { left: shot.sourceX, top: shot.sourceY, width: shot.sourceWidth, height: shot.sourceHeight }
              : {
                  left: window.innerWidth * 0.2,
                  top: window.innerHeight * 0.15,
                  width: window.innerWidth * 0.6,
                  height: window.innerHeight * 0.45,
                }

            const end = { left: target.left + 16, top: target.top - 76, width: 64, height: 64 }

            Object.assign(thumb.style, {
              left: `${start.left}px`,
              top: `${start.top}px`,
              width: `${start.width}px`,
              height: `${start.height}px`,
              opacity: '0.92',
            })

            layer.appendChild(thumb)
            document.body.appendChild(layer)

            const frame = thumb.animate(
              [
                {
                  left: `${start.left}px`,
                  top: `${start.top}px`,
                  width: `${start.width}px`,
                  height: `${start.height}px`,
                  opacity: 0.92,
                  borderRadius: '4px',
                },
                {
                  left: `${end.left}px`,
                  top: `${end.top}px`,
                  width: `${end.width}px`,
                  height: `${end.height}px`,
                  opacity: 1,
                  borderRadius: '8px',
                },
              ],
              { duration: FLY_MS, easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)', fill: 'forwards' },
            )

            const cleanup = () => {
              try {
                URL.revokeObjectURL(url)
                layer.remove()
              } catch {
                // Already gone.
              }
            }

            frame.onfinish = () => setTimeout(cleanup, 90)
            frame.oncancel = cleanup
            setTimeout(cleanup, FLY_MS + 6000)
            state.animated++
            return { cancel: cleanup }
          } catch {
            return null
          }
        }

        /**
         * Put the image into a session's composer and record the reference.
         *
         * @param {object} shot - snapshot payload.
         * @param {Blob} blob - captured PNG bytes.
         * @param {string} sessionId - target session.
         * @returns {boolean} whether the composer accepted it.
         */
        function deliver(shot, blob, sessionId) {
          const actx = ctx.sessions.scope(sessionId)
          if (!actx) return false

          const file = new File([blob], shot.name, { type: 'image/png' })
          const animation = flyIn(shot, blob)

          let input
          let attachmentId = null
          try {
            const drafts = ctx.conversation.createDrafts(sessionId, [file], true)
            if (!drafts || drafts.length === 0) {
              animation?.cancel()
              return false
            }
            input = ctx.conversation.input.for(actx)
            if (!input.addAttachments(drafts.map((draft) => draft.id))) {
              animation?.cancel()
              return false
            }
            attachmentId = drafts[0]?.id ?? null
          } catch {
            animation?.cancel()
            return false
          }

          // The text rides in as an @ chip so the composer stays readable while
          // the whole tree still reaches the model. A chip is an editor node,
          // not draft text: it only appears through the scoped insert event,
          // which needs the current draft revision and a caret span.
          if (shot.text) {
            try {
              pending.set(shot.id, shot)
              while (pending.size > MAX_PENDING) {
                const oldest = pending.keys().next().value
                pending.delete(oldest)
              }

              const snapshot = input.state?.getSnapshot?.()
              const draftRev = typeof snapshot?.draftRev === 'number' ? snapshot.draftRev : 0

              actx.emit('slash/input-insert-reference', {
                reference: {
                  source: 'appshot',
                  ref: shot.id,
                  label: appshotLabel(shot),
                  appearance: 'file',
                  clipboardText: `[${appshotLabel(shot)}]`,
                },
                span: { start: 0, end: 0, draftRev },
              })
              state.inserted++
            } catch (error) {
              mark('chip-failed', String(error && error.message ? error.message : error))
            }
          }

          state.attached++
          return true
        }

        /**
         * Fetch raw PNG bytes directly from the host (zero Base64 / JS loop),
         * falling back to data-URL decoding if only pngBase64 is present.
         * @param {object} shot - snapshot payload from the host.
         * @returns {Promise<Blob>} PNG blob.
         */
        async function loadShotBlob(shot) {
          if (shot.imageUrl && shot.id) {
            const response = await fetch(shot.imageUrl, {
              cache: 'no-store',
              headers: { 'x-appshot-id': String(shot.id) },
            })
            if (response.ok) return response.blob()
          }
          if (shot.pngBase64) {
            const response = await fetch(`data:image/png;base64,${shot.pngBase64}`)
            return response.blob()
          }
          throw new Error('snapshot image unavailable')
        }

        /**
         * Hand one capture to the composer, honouring the destination rule.
         * @param {object} shot - snapshot payload from the host.
         */
        async function attach(shot) {
          try {
            const blob = await loadShotBlob(shot)
            mark('file', `${blob.size}B`)

            const target = chooseTarget()
            state.lastTarget = target

            if (target.mode === 'current' && target.sessionId) {
              if (deliver(shot, blob, target.sessionId)) {
                mark('delivered', `current ${target.sessionId}`)
                return
              }
            }

            // New chat: `startSession` both creates the Session and moves the
            // UI to it, so the snapshot is visible without a second step.
            try {
              const list = ctx.sessions.list.getSnapshot()
              const sessionId = target.sessionId ?? candidateSessions()[0]
              const summary = sessionId ? list?.byId?.[sessionId] : undefined
              const workspaceId = summary?.workspaceId ?? undefined

              ctx.uiWorkspace.startSession(workspaceId)
              mark('started-new', String(workspaceId ?? 'default'))

              // The new Session appears asynchronously; probe quickly starting at 25 ms.
              let attempts = 0
              const tryDeliver = () => {
                attempts++
                const live = candidateSessions()
                for (const id of live) {
                  if (deliver(shot, blob, id)) {
                    mark('delivered', `new ${id}`)
                    return
                  }
                }
                if (attempts < 60) setTimeout(tryDeliver, 40)
                else mark('new-session-timeout')
              }
              setTimeout(tryDeliver, 25)
              return
            } catch (error) {
              mark('start-failed', String(error && error.message ? error.message : error))
            }

            if (target.sessionId) {
              deliver(shot, blob, target.sessionId)
              mark('fallback-current')
            } else {
              mark('no-live-session')
            }
          } catch (error) {
            state.lastError = String(error && error.message ? error.message : error)
            mark('error', state.lastError)
          }
        }

        ctx.effect(() => {
          let stopped = false
          let fallbackTimer = null
          let watcher = null
          let es = null
          let sseConnected = false
          const seenIds = new Set()

          const handleShot = (shot) => {
            if (!shot || !shot.id || seenIds.has(shot.id)) return
            seenIds.add(shot.id)
            if (seenIds.size > 32) {
              const oldest = seenIds.values().next().value
              seenIds.delete(oldest)
            }
            state.hits++
            state.lastHitAt = Date.now()
            state.destination = shot.destination || state.destination
            void attach(shot)
          }

          observeCurrent()
          watcher = setInterval(observeCurrent, 2000)

          const drainPending = async () => {
            if (stopped) return
            state.polls++
            try {
              while (!stopped) {
                const response = await fetch('/appshot/pending', { cache: 'no-store' })
                if (response.status !== 200) break
                const shot = await response.json()
                handleShot(shot)
              }
            } catch (error) {
              state.lastError = String(error && error.message ? error.message : error)
            }
          }

          const scheduleFallbackPoll = () => {
            if (stopped || sseConnected) return
            const delay = document.hasFocus() ? 250 : 900
            fallbackTimer = setTimeout(async () => {
              fallbackTimer = null
              if (stopped || sseConnected) return
              await drainPending()
              scheduleFallbackPoll()
            }, delay)
          }

          const onFocus = () => {
            observeCurrent()
            if (!sseConnected) void drainPending()
          }
          window.addEventListener('focus', onFocus)

          // Primary transport: EventSource SSE (<5ms push, zero idle polling).
          if (typeof EventSource === 'function') {
            es = new EventSource('/appshot/events')
            es.onopen = () => {
              sseConnected = true
              if (fallbackTimer) {
                clearTimeout(fallbackTimer)
                fallbackTimer = null
              }
              mark('sse-connected')
            }
            es.addEventListener('appshot', (event) => {
              try {
                handleShot(JSON.parse(event.data))
              } catch (error) {
                state.lastError = String(error && error.message ? error.message : error)
              }
            })
            es.onerror = () => {
              sseConnected = false
              mark('sse-reconnecting')
              if (!fallbackTimer) scheduleFallbackPoll()
            }
          } else {
            mark('polling-fallback')
            void drainPending().then(scheduleFallbackPoll)
          }

          return () => {
            stopped = true
            window.removeEventListener('focus', onFocus)
            if (es) es.close()
            if (fallbackTimer) clearTimeout(fallbackTimer)
            if (watcher) clearInterval(watcher)
          }
        }, 'appshot: snapshot stream')
      },
    }
  },
})
