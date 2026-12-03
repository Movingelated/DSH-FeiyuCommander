/**
 * 大肥鱼指挥官 —— 客户端半身（「设置 → 大肥鱼指挥官」）
 *
 * 写入通道：宿主行声明了 volatile Config 字段，DSH 的 settings 服务因此把它暴露成
 * 命名空间 `feiyu-commander`，本面板直接读写 —— 保存即生效、无需重启。
 *
 * 三条硬性纪律（照 LanChat 的实战教训）：
 *   ① factory(require) 执行路径上绝不能有 React Hook，Hook 只能在组件渲染时调用；
 *   ② 只用主题 token 上色，浅色/深色都跟着主题走，不硬编码颜色；
 *   ③ 任何异步调用都 try/catch，失败只显示错误文本，绝不让设置页崩掉。
 */
window.__ModuleLoader__.load({
  // ⚠️ id 必须与 package.json 的包名**逐字一致**：宿主侧按 `${id}/client.js` 路由。
  id: '@local/dsh-feiyu-commander',
  factory(require) {
    let React
    try {
      React = require('react')
    } catch {
      React = null
    }
    if (!React || typeof React.createElement !== 'function') {
      return { inject: [], apply() {} }
    }
    const h = React.createElement

    /** 本插件在 profile patch 里的行 id，也是 settings 命名空间。 */
    const NS = 'feiyu-commander'

    const C = {
      border: 'var(--dsw-alias-border-l1)',
      text: 'var(--dsw-alias-label-primary)',
      muted: 'var(--dsw-alias-label-secondary)',
      accent: 'var(--dsw-alias-brand-primary)',
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      err: 'var(--dsw-alias-state-error-primary)',
      card: 'var(--dsw-alias-bg-layer-1)',
      field: 'var(--dsw-alias-bg-layer-2)',
    }

    const S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 14, fontSize: 13, lineHeight: 1.6, color: C.text },
      card: { border: `1px solid ${C.border}`, borderRadius: 8, padding: '12px 14px', background: C.card },
      row: { display: 'flex', alignItems: 'center', gap: 10, justifyContent: 'space-between' },
      title: { fontWeight: 600, marginBottom: 2 },
      sub: { fontWeight: 600, marginTop: 4, marginBottom: 2 },
      hint: { color: C.muted, fontSize: 12 },
      field: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 9px',
        borderRadius: 6,
        border: `1px solid ${C.border}`,
        background: C.field,
        color: C.text,
        font: 'inherit',
      },
      btn: {
        padding: '4px 10px',
        borderRadius: 6,
        border: `1px solid ${C.border}`,
        background: 'transparent',
        color: C.text,
        cursor: 'pointer',
        font: 'inherit',
        whiteSpace: 'nowrap',
      },
      btnPrimary: {
        padding: '5px 12px',
        borderRadius: 6,
        border: `1px solid ${C.accent}`,
        background: C.accent,
        color: '#fff',
        cursor: 'pointer',
        font: 'inherit',
      },
      badge: (color) => ({
        display: 'inline-block',
        padding: '1px 7px',
        borderRadius: 999,
        fontSize: 11,
        border: `1px solid ${color}`,
        color,
      }),
      line: { display: 'flex', alignItems: 'center', gap: 8 },
      tag: {
        fontSize: 11,
        padding: '0 6px',
        borderRadius: 4,
        border: `1px solid ${C.border}`,
        color: C.muted,
        whiteSpace: 'nowrap',
      },
      foldHead: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        cursor: 'pointer',
        padding: '4px 0',
        userSelect: 'none',
      },
    }

    const DEFAULTS = {
      gameDir: '',
      reportsDir: '',
      doctrineLibPath: '',
      autoCurate: true,
      maxDrivenAI: 4,
      maxStrategyLessons: 60,
      warPaceSec: 10,
      devPaceSec: 20,
      auditPaceSec: 60,
      wakePollSec: 15,
      wakeSessions: [],
    }

    // 字段定义：key 必须与宿主 Config schema 的 volatile 字段一一对应
    const TEXT_FIELDS = [
      {
        key: 'gameDir',
        label: '游戏用户目录',
        hint: '留空 = 自动检测（读注册表的「文档」位置，兼容 OneDrive 重定向）。这里要指向包含 state.txt 的那个目录',
      },
      {
        key: 'reportsDir',
        label: '战报目录',
        hint: '留空 = <游戏用户目录>\\feiyu-reports。一局结束时战报自动归档到这里',
      },
      {
        key: 'doctrineLibPath',
        label: '战法库 JSON',
        hint: '留空 = <游戏用户目录>\\feiyu-strategy.json。feiyu_mission 会自动从这里检索战法',
      },
    ]

    const NUM_FIELDS = [
      { key: 'maxDrivenAI', label: '最多同时接管几个 AI', hint: '多 AI 同时指挥时的上限，默认 4' },
      { key: 'maxStrategyLessons', label: '战法库容量上限', hint: '战法库是越攒越大的，满了应当调高这个值，而不是删战法' },
      { key: 'warPaceSec', label: '作战参谋节拍（秒）', hint: '多久出一份提案，默认 10' },
      { key: 'devPaceSec', label: '发展参谋节拍（秒）', hint: '默认 20' },
      { key: 'auditPaceSec', label: '督察节拍（秒）', hint: '默认 60' },
      { key: 'wakePollSec', label: '监听开局的轮询间隔（秒）', hint: '0 = 不在插件里监听（改用外部脚本）' },
    ]

    function Panel(props) {
      const ctx = props.ctx
      const [cfg, setCfg] = React.useState(null)
      const [rev, setRev] = React.useState(undefined)
      const [status, setStatus] = React.useState('正在读取配置…')
      const [tone, setTone] = React.useState('muted')
      const [saved, setSaved] = React.useState(false)
      const [nsNames, setNsNames] = React.useState('')
      const [probe, setProbe] = React.useState(null) // { ok, text }
      const [showSess, setShowSess] = React.useState(false)
      const [manualId, setManualId] = React.useState('')
      const cfgRef = React.useRef(null)
      const revRef = React.useRef(undefined)
      const savedTimer = React.useRef(null)
      cfgRef.current = cfg
      revRef.current = rev

      const fmtTime = (ms) => {
        try {
          const d = new Date(Number(ms))
          const p = (n) => (n < 10 ? '0' + n : String(n))
          const today = new Date()
          const sameDay = d.toDateString() === today.toDateString()
          return (
            (sameDay ? '今天 ' : p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ') +
            p(d.getHours()) +
            ':' +
            p(d.getMinutes())
          )
        } catch {
          return ''
        }
      }

      // ---------------- 会话列表（折叠；点开才拉取）----------------
      const [sess, setSess] = React.useState(null)
      const [sessErr, setSessErr] = React.useState('')
      const loadSessions = React.useCallback(async () => {
        setSessErr('')
        try {
          const pickTitle = (it) => {
            const vals = it && it.projections && it.projections.values
            if (vals && typeof vals === 'object') {
              for (const k of Object.keys(vals)) {
                if (!/title/i.test(k)) continue
                const raw = vals[k]
                const s = typeof raw === 'string' ? raw : raw && (raw.title || raw.value || raw.text)
                if (typeof s === 'string' && s.trim()) return s.trim()
              }
            }
            if (it && it.cwd) {
              const base = String(it.cwd).replace(/[\\/]+$/, '').split(/[\\/]/).pop()
              if (base) return base + '（工作区）'
            }
            return '会话 ' + String((it && it.sessionId) || '').slice(0, 8)
          }
          let items = []
          const ctrl = new AbortController()
          const rs = ctx && ctx.remote && ctx.remote.session
          if (rs && typeof rs.list === 'function') {
            const res = await rs.list({}, ctrl.signal)
            const val = res && res.ok === true ? res.value : res
            items = (val && val.items) || []
          } else if (ctx?.sessions?.search) {
            const res = await ctx.sessions.search('', ctrl.signal)
            const val = res && res.ok === true ? res.value : res
            items = (val && val.items) || []
          }
          const list = []
          for (const it of items) {
            if (!it) continue
            if (it.origin === 'subagent') continue
            const id = String(it.sessionId || it.id || '')
            if (!id) continue
            list.push({
              id,
              title: pickTitle(it),
              running: it.running === true,
              updatedAt: Number(it.updatedAt) || 0,
            })
          }
          list.sort((a, b) => b.updatedAt - a.updatedAt)
          setSess(list)
          if (list.length === 0) setSessErr('没有读到会话（在别的会话里发一条消息后再刷新）')
        } catch (e) {
          setSess([])
          setSessErr('读取会话列表失败：' + String((e && e.message) || e))
        }
      }, [ctx])

      const flashSaved = React.useCallback(() => {
        setSaved(true)
        if (savedTimer.current) clearTimeout(savedTimer.current)
        savedTimer.current = setTimeout(() => setSaved(false), 2500)
      }, [])

      // ---------------- 配置读写 ----------------
      const loadCfg = React.useCallback(async () => {
        let settings
        try {
          settings = ctx?.remote?.settings
        } catch (e) {
          setStatus(`访问 remote.settings 失败：${String(e?.message ?? e)}`)
          setTone('err')
          return null
        }
        if (!settings?.describe) {
          setStatus('remote.settings 不可用')
          setTone('err')
          return null
        }
        try {
          const res = await settings.describe()
          const view = res?.ok === true ? res.value : res?.ok === undefined ? res : null
          if (!view || !Array.isArray(view.namespaces)) {
            setStatus(`settings.describe 未返回命名空间：${String(res?.error?.message ?? res?.error ?? '空响应')}`)
            setTone('err')
            return null
          }
          setNsNames(view.namespaces.map((n) => n.ns).join('、'))
          const ns = view.namespaces.find((n) => n.ns === NS)
          if (!ns) {
            setStatus(`settings 里没有 ${NS} 命名空间 —— 插件宿主行可能未激活或未声明 volatile 配置`)
            setTone('warn')
            return null
          }
          const value = ns.value && typeof ns.value === 'object' ? ns.value : {}
          setCfg({ ...DEFAULTS, ...value })
          setRev(ns.revision)
          setStatus('')
          setTone('muted')
          return value
        } catch (e) {
          setStatus(`读取配置失败：${String(e?.message ?? e)}`)
          setTone('err')
          return null
        }
      }, [ctx])

      React.useEffect(() => {
        loadCfg()
      }, [loadCfg])

      /** 只刷新 revision，不动界面上已乐观更新的值。写完一次就必须刷新，否则下次保存会撞版本冲突。 */
      const refreshRev = React.useCallback(async () => {
        try {
          const settings = ctx?.remote?.settings
          if (!settings?.describe) return
          const res = await settings.describe()
          const view = res?.ok === true ? res.value : res?.ok === undefined ? res : null
          const list = (view && (view.namespaces || view.items || view)) || []
          const arr = Array.isArray(list) ? list : []
          const ns = arr.find((n) => n && n.ns === NS)
          if (ns && typeof ns.revision === 'number') setRev(ns.revision)
        } catch {
          /* 刷新失败就让下一次写入不做版本校验，比直接报错好 */
          setRev(undefined)
        }
      }, [ctx])

      const writeField = React.useCallback(
        async (key, value) => {
          const next = { ...(cfgRef.current ?? DEFAULTS), [key]: value }
          setCfg(next)
          let settings
          try {
            settings = ctx?.remote?.settings
          } catch {
            settings = null
          }
          if (!settings?.mutate) {
            setStatus('remote.settings.mutate 不可用，无法保存')
            setTone('err')
            return
          }
          try {
            const res = await settings.mutate(NS, [{ op: 'set', path: [key], value }], revRef.current)
            const ok = res?.ok === true || res?.ok === undefined
            if (!ok) {
              setStatus(`保存失败：${String(res?.error?.message ?? res?.error ?? '未知错误')}`)
              setTone('err')
              return
            }
            const view = res?.ok === true ? res.value : res
            if (view && typeof view.revision === 'number') {
              setRev(view.revision)
            } else {
              // 返回值常常不带 revision（宿主侧 mutate 的返回类型是 void）。
              // 不刷新的话，下一次保存会把陈旧 revision 当期望值，撞版本冲突而失败。
              await refreshRev()
            }
            setStatus('')
            setTone('muted')
            flashSaved()
          } catch (e) {
            setStatus(`保存失败：${String(e?.message ?? e)}`)
            setTone('err')
          }
        },
        [ctx, flashSaved, refreshRev],
      )

      // ---------------- 目录：浏览 / 验证 ----------------
      const browse = React.useCallback(
        async (key) => {
          try {
            const dp = ctx?.remote?.directoryPicker
            if (!dp?.pick) {
              setProbe({ ok: false, text: '当前 DSH 版本没有 open 目录选择器，请手动填写路径' })
              return
            }
            const ctrl = new AbortController()
            const picked = await dp.pick(ctrl.signal)
            if (picked && typeof picked === 'string') {
              await writeField(key, picked)
              setProbe(null)
            }
          } catch (e) {
            setProbe({ ok: false, text: '打开目录选择器失败：' + String(e?.message ?? e) })
          }
        },
        [ctx, writeField],
      )

      /** 验证目录：列出里面的文件，看有没有 state.txt。 */
      const verify = React.useCallback(
        async (dir, what) => {
          const target = String(dir || '').trim()
          if (!target) {
            setProbe({ ok: false, text: '这一栏是空的（留空 = 自动检测），无法直接验证。填一个是路径再试，或在游戏开局后让 AI 用 feiyu_status 看生效目录。' })
            return
          }
          try {
            const dp = ctx?.remote?.directoryPicker
            if (!dp?.list) {
              setProbe({ ok: false, text: '当前 DSH 版本没有目录列举能力，无法验证' })
              return
            }
            const ctrl = new AbortController()
            const res = await dp.list(target, ctrl.signal)
            const val = res && res.ok === true ? res.value : res
            const items = (val && (val.items || val.entries || val.children)) || []
            const names = items.map((it) => String(it?.name ?? it?.path ?? it)).filter(Boolean)
            const hit = names.some((n) => /state\.txt$/i.test(n)) || names.includes('state.txt')
            if (names.length === 0) {
              setProbe({ ok: false, text: `目录可访问，但是空的：${target}` })
            } else if (what === 'state') {
              setProbe({
                ok: hit,
                text: hit
                  ? `✅ 找到 state.txt（共 ${names.length} 个条目）：${target}`
                  : `⚠ 这个目录能打开，但里面没有 state.txt（共 ${names.length} 个条目）。多半选错了一层，应该是 ...\\My Games\\Age of Empires IV`,
              })
            } else {
              setProbe({ ok: true, text: `✅ 目录可访问（${names.length} 个条目）：${target}` })
            }
          } catch (e) {
            setProbe({ ok: false, text: '无法访问该目录：' + String(e?.message ?? e) })
          }
        },
        [ctx],
      )

      const toneColor = tone === 'err' ? C.err : tone === 'warn' ? C.warn : C.muted

      // ---------------- 渲染 ----------------
      const dirRows = TEXT_FIELDS.map((f) => {
        const value = cfg ? String(cfg[f.key] ?? '') : ''
        return h(
          'div',
          { key: f.key, style: { marginBottom: 10 } },
          h('div', null, f.label),
          h('div', { style: S.hint }, f.hint),
          h(
            'div',
            { style: { ...S.line, marginTop: 5 } },
            h('input', {
              type: 'text',
              value,
              disabled: cfg === null,
              placeholder: f.key === 'gameDir' ? '（自动检测）' : '（默认）',
              onChange: (e) => setCfg({ ...(cfgRef.current ?? DEFAULTS), [f.key]: e.target.value }),
              onBlur: (e) => writeField(f.key, e.target.value),
              onKeyDown: (e) => {
                if (e.key === 'Enter') e.target.blur()
              },
              style: S.field,
            }),
            h('button', { type: 'button', style: S.btn, onClick: () => browse(f.key) }, '浏览…'),
            h(
              'button',
              { type: 'button', style: S.btn, onClick: () => verify(value, f.key === 'gameDir' ? 'state' : 'dir') },
              '验证',
            ),
          ),
        )
      })

      const numRows = NUM_FIELDS.map((f) =>
        h(
          'div',
          { key: f.key, style: S.row },
          h('div', null, h('div', null, f.label), h('div', { style: S.hint }, f.hint)),
          h('input', {
            type: 'number',
            value: cfg ? String(cfg[f.key] ?? '') : '',
            disabled: cfg === null,
            placeholder: String(DEFAULTS[f.key] ?? ''),
            onChange: (e) => setCfg({ ...(cfgRef.current ?? DEFAULTS), [f.key]: e.target.value }),
            onBlur: (e) => writeField(f.key, Number(e.target.value) || DEFAULTS[f.key]),
            onKeyDown: (e) => {
              if (e.key === 'Enter') e.target.blur()
            },
            style: { ...S.field, width: 120 },
          }),
        ),
      )

      const sel = cfg && Array.isArray(cfg.wakeSessions) ? cfg.wakeSessions : []
      const sessBlock = h(
        'div',
        null,
        h(
          'div',
          { style: S.foldHead, onClick: () => { setShowSess((v) => !v); if (!showSess && sess === null) loadSessions() } },
          h('span', { style: { ...S.tag, borderColor: C.accent, color: C.accent } }, showSess ? '▾' : '▸'),
          h('span', null, '对局开始时唤醒哪些会话'),
          h('span', { style: S.hint }, `已选 ${sel.length} 个`),
          h(
            'button',
            {
              type: 'button',
              style: { ...S.btn, marginLeft: 'auto' },
              onClick: (e) => {
                e.stopPropagation()
                setShowSess(true)
                loadSessions()
              },
            },
            '刷新列表',
          ),
        ),
        h('div', { style: S.hint }, '一局开始时，插件会把开局消息投进这些会话，让 AI 自己去接管。不选则回退到「最近调用过本插件工具的会话」。'),
        showSess
          ? h(
              'div',
              { style: { marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 260, overflowY: 'auto' } },
              sessErr ? h('div', { style: { ...S.hint, color: C.err } }, sessErr) : null,
              sess === null
                ? h('div', { style: S.hint }, '正在读取会话列表…')
                : sess.length === 0
                  ? h('div', { style: S.hint }, '没有读到会话')
                  : sess.map((s) =>
                      h(
                        'label',
                        {
                          key: s.id,
                          style: {
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            cursor: 'pointer',
                            padding: '4px 6px',
                            borderRadius: 6,
                            background: sel.indexOf(s.id) >= 0 ? 'rgba(90,160,240,0.10)' : 'transparent',
                          },
                        },
                        h('input', {
                          type: 'checkbox',
                          checked: sel.indexOf(s.id) >= 0,
                          disabled: cfg === null,
                          onChange: (e) => {
                            const next = e.target.checked ? sel.concat([s.id]) : sel.filter((x) => x !== s.id)
                            writeField('wakeSessions', next)
                          },
                          style: { width: 15, height: 15, cursor: 'pointer' },
                        }),
                        h('span', null, s.title),
                        s.running ? h('span', { style: S.badge(C.ok) }, '运行中') : null,
                        s.updatedAt ? h('span', { style: { ...S.hint, whiteSpace: 'nowrap' } }, fmtTime(s.updatedAt)) : null,
                        h('span', { style: { ...S.hint, marginLeft: 'auto', fontFamily: 'monospace' } }, s.id.slice(0, 12) + '…'),
                      ),
                    ),
            )
          : null,
        // 手填会话 id：列表读不到时（比如接口变动）还能自己填
        h(
          'div',
          { style: { ...S.line, marginTop: 8 } },
          h('input', {
            type: 'text',
            value: manualId,
            placeholder: '或直接粘贴会话 ID（feiyu_status 返回的 thisSession）',
            onChange: (e) => setManualId(e.target.value),
            style: S.field,
          }),
          h(
            'button',
            {
              type: 'button',
              style: S.btn,
              onClick: () => {
                const id = String(manualId || '').trim()
                if (!id) return
                if (sel.indexOf(id) >= 0) {
                  setManualId('')
                  return
                }
                writeField('wakeSessions', sel.concat([id]))
                setManualId('')
              },
            },
            '添加',
          ),
        ),
        sel.length
          ? h(
              'div',
              { style: { marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 6 } },
              sel.map((id) =>
                h(
                  'span',
                  { key: id, style: { ...S.tag, fontFamily: 'monospace' } },
                  id.slice(0, 12) + '… ',
                  h(
                    'span',
                    {
                      style: { cursor: 'pointer', color: C.err },
                      onClick: () => writeField('wakeSessions', sel.filter((x) => x !== id)),
                    },
                    '✕',
                  ),
                ),
              ),
            )
          : null,
      )

      return h(
        'div',
        { style: S.wrap },
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: S.row },
            h(
              'div',
              null,
              h('div', { style: S.title }, '大肥鱼指挥官'),
              h(
                'div',
                { style: S.hint },
                '把《帝国时代 IV》的内置 AI 交给 DeepSeek 指挥：实时读战况，参谋团分席决策，' +
                  '只通过写意图文件来合法地驱动 AI。需要配合游戏内「大肥鱼」模组使用。',
              ),
            ),
            h('span', { style: S.badge(cfg ? C.ok : C.muted) }, cfg ? '已连接' : '未就绪'),
          ),
          h('div', { style: { ...S.hint, marginTop: 6, color: toneColor } }, saved ? '✅ 已保存并即时生效' : status || '改动立即生效，无需重启'),
        ),

        h(
          'div',
          { style: S.card },
          h('div', { style: S.sub }, '目录'),
          h('div', { style: { ...S.hint, marginBottom: 10 } }, '这几项留空就用自动检测 / 默认值；只有自动检测失败时才需要手填。'),
          dirRows,
          probe
            ? h('div', { style: { marginTop: 6, color: probe.ok ? C.ok : C.err } }, probe.text)
            : null,
        ),

        h(
          'div',
          { style: S.card },
          h('div', { style: S.sub }, '对局'),
          h(
            'div',
            { style: { ...S.row, marginBottom: 8 } },
            h(
              'div',
              null,
              h('div', null, '一局结束自动归档战报'),
              h('div', { style: S.hint }, '对局分出胜负时把最终战况写进战报目录，免去手动调 feiyu_curate'),
            ),
            h('input', {
              type: 'checkbox',
              checked: cfg ? cfg.autoCurate === true : true,
              disabled: cfg === null,
              onChange: (e) => writeField('autoCurate', e.target.checked),
              style: { width: 16, height: 16, cursor: 'pointer' },
            }),
          ),
          numRows,
        ),

        h('div', { style: S.card }, h('div', { style: S.sub }, '唤醒'), sessBlock),

        h(
          'div',
          { style: S.card },
          h('div', { style: S.sub }, '排查'),
          h('div', { style: S.hint }, `配置命名空间：${NS}`),
          nsNames ? h('div', { style: S.hint }, `settings 现有命名空间：${nsNames}`) : null,
          h(
            'div',
            { style: { ...S.hint, marginTop: 4 } },
            '读不到 state.txt 时，先用 feiyu_status 看它报告的 gameDir 与 gameDirSource —— 那就是实际生效的目录。',
          ),
          h('div', { style: { ...S.row, justifyContent: 'flex-start', marginTop: 8 } },
            h('button', { type: 'button', style: S.btn, onClick: () => loadCfg() }, '重新读取配置'),
          ),
        ),
      )
    }

    /** 出错兜底：渲染异常只显示提示，不扩散到整个设置页。 */
    class Boundary extends React.Component {
      constructor(p) {
        super(p)
        this.state = { err: null }
      }
      static getDerivedStateFromError(err) {
        return { err }
      }
      render() {
        if (this.state.err) {
          return h(
            'div',
            { style: S.card },
            h('div', { style: S.title }, '大肥鱼设置面板渲染失败'),
            h('div', { style: S.hint }, String(this.state.err?.message ?? this.state.err)),
          )
        }
        return this.props.children
      }
    }

    return {
      inject: ['slots', 'remote', 'remote.settings', 'sessions', 'remote.session', 'remote.directoryPicker'],
      apply(ctx) {
        // ⚠️ 必须像参考插件那样：先 slots.inject(槽位名, 回调) 声明占用，再在回调里 register。
        //    直接 register 会注册不上；外面套 try/catch 又会**静默失败**（设置页里根本没有这一栏）。
        try {
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              { name: 'settings.section', id: 'feiyu-commander', order: 63, label: () => '大肥鱼指挥官' },
              function FeiyuSection() {
                return h(Boundary, null, h(Panel, { ctx }))
              },
            ),
          )
        } catch (e) {
          console.error('[feiyu] 设置面板注册失败：', e)
        }
      },
    }
  },
})
