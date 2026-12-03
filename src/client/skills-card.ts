/**
 * "应用技能" card: per-app notes the agent keeps (see ../skills.ts).
 * Compact collapsible list with live search & source filter, plus a centered
 * modal dialog for viewing, editing, and creating skills.
 */
import * as React from 'react'

const SKILLS_ROUTE = '/api/dsh-computer-use/skills'
const MAX_CHARS = 4000
const h = React.createElement

interface Skill { id: string; app: string; match: string[]; summary: string; content: string; source: 'builtin' | 'user'; overrides: boolean; updatedAt: number }
interface SkillsBody { ok: boolean; error?: string; dir?: string; skills?: Skill[] }
interface Draft { id: string; app: string; match: string; summary: string; content: string; isNew: boolean; source?: 'builtin' | 'user'; overrides?: boolean }
type SourceFilter = 'all' | 'user' | 'builtin'

const modalCss = `
@keyframes dshcu-backdrop-in{from{opacity:0}to{opacity:1}}
@keyframes dshcu-modal-in{from{opacity:0;transform:translateY(8px) scale(.97)}to{opacity:1;transform:translateY(0) scale(1)}}
.dshcu-skill-list{max-height:300px;overflow-y:auto;padding-right:2px;display:grid;gap:2px}
.dshcu-skill-row{display:flex;gap:10px;align-items:center;padding:9px 10px;border-radius:10px;border:1px solid transparent;transition:background .15s ease,border-color .15s ease}
.dshcu-skill-row:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.07));border-color:var(--dsw-alias-border-l2,rgba(127,127,127,.18))}
.dshcu-chip-tab{padding:4px 10px;border-radius:999px;font-size:12px;cursor:pointer;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));background:transparent;color:var(--dsw-alias-label-secondary,#666);transition:background .15s ease,color .15s ease,border-color .15s ease}
.dshcu-chip-tab:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08))}
.dshcu-chip-tab[data-active="true"]{background:color-mix(in srgb,var(--dshcu-accent,#1F1E1D) 12%,transparent);color:var(--dshcu-accent,#1F1E1D);border-color:var(--dshcu-accent,#1F1E1D);font-weight:600}
.dshcu-modal-backdrop{position:fixed;inset:0;z-index:9999;background:rgba(15,15,18,.48);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:20px;animation:dshcu-backdrop-in .16s ease}
.dshcu-modal{width:min(640px,100%);max-height:min(86vh,720px);display:flex;flex-direction:column;border-radius:16px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,inherit);border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));box-shadow:0 24px 64px rgba(0,0,0,.28);overflow:hidden;animation:dshcu-modal-in .18s cubic-bezier(.16,1,.3,1)}
`

export function SkillsCard({ S }: { S: Record<string, React.CSSProperties> }): React.ReactElement {
  const [skills, setSkills] = React.useState<Skill[] | null>(null)
  const [dir, setDir] = React.useState('')
  const [draft, setDraft] = React.useState<Draft | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [expanded, setExpanded] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const [filter, setFilter] = React.useState<SourceFilter>('all')
  const [note, setNote] = React.useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  const call = React.useCallback(async (body?: Record<string, unknown>): Promise<boolean> => {
    setBusy(true)
    try {
      const response = await fetch(SKILLS_ROUTE, body
        ? { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
        : { credentials: 'same-origin' })
      const result = await response.json() as SkillsBody
      if (!result.ok) throw new Error(result.error ?? '请求失败')
      setSkills(result.skills ?? [])
      setDir(result.dir ?? '')
      return true
    } catch (error) {
      setNote({ kind: 'error', text: (error as Error).message })
      return false
    } finally {
      setBusy(false)
    }
  }, [])

  React.useEffect(() => { void call() }, [call])

  React.useEffect(() => {
    if (!draft) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) setDraft(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [draft, busy])

  const edit = (skill: Skill): void => {
    setNote(null)
    setDraft({
      id: skill.id, app: skill.app, match: skill.match.join(', '),
      summary: skill.summary, content: skill.content, isNew: false,
      source: skill.source, overrides: skill.overrides,
    })
  }
  const openNew = (): void => {
    setNote(null)
    setDraft({ id: '', app: '', match: '', summary: '', content: '', isNew: true })
  }
  const save = async (): Promise<void> => {
    if (!draft) return
    setNote(null)
    const ok = await call({ op: 'save', id: draft.isNew ? '' : draft.id, app: draft.app, match: draft.match, summary: draft.summary, content: draft.content })
    if (ok) { setDraft(null); setNote({ kind: 'ok', text: '已保存' }) }
  }
  const remove = async (skill: Skill): Promise<void> => {
    setNote(null)
    if (await call({ op: 'delete', id: skill.id })) { if (draft?.id === skill.id) setDraft(null); setNote({ kind: 'ok', text: `已删除“${skill.app}”` }) }
  }
  const reset = async (id: string, app: string): Promise<void> => {
    setNote(null)
    if (await call({ op: 'reset', id })) { if (draft?.id === id) setDraft(null); setNote({ kind: 'ok', text: `已恢复“${app}”的内置版本` }) }
  }

  const allSkills = skills ?? []
  const userCount = allSkills.filter(s => s.source !== 'builtin').length
  const builtinCount = allSkills.length - userCount
  const q = query.trim().toLowerCase()
  const showList = expanded || q.length > 0
  const filtered = allSkills.filter(skill => {
    if (filter === 'user' && skill.source === 'builtin') return false
    if (filter === 'builtin' && skill.source !== 'builtin') return false
    if (!q) return true
    return skill.app.toLowerCase().includes(q)
      || skill.summary.toLowerCase().includes(q)
      || skill.match.some(m => m.toLowerCase().includes(q))
  })

  const small: React.CSSProperties = { ...S.secondary, padding: '4px 10px', fontSize: 12 }
  const tag: React.CSSProperties = { fontSize: 11, padding: '1px 7px', borderRadius: 999, border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3))', color: 'var(--dsw-alias-label-tertiary, #888)', whiteSpace: 'nowrap' }
  const invalid = draft !== null && (draft.app.trim() === '' || draft.content.trim() === '' || draft.content.length > MAX_CHARS)

  return h('section', { className: 'dshcu-card', style: S.card },
    h('style', null, modalCss),
    // Header with count pill & collapse toggle
    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        h('h3', { style: S.cardTitle }, '应用技能'),
        skills !== null ? h('span', { className: 'dshcu-badge', style: tag }, `共 ${allSkills.length} 项 · ${userCount} 自定义 / ${builtinCount} 内置`) : null,
      ),
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
        h('button', { type: 'button', className: 'dshcu-btn', style: small, disabled: busy, onClick: openNew }, '+ 新建技能'),
        h('button', {
          type: 'button', className: 'dshcu-btn', style: small, disabled: busy,
          onClick: () => setExpanded(prev => !prev),
        }, showList && !q ? '收起列表 ▴' : `展开列表 (${allSkills.length}) ▾`),
      ),
    ),
    h('p', { style: S.hint }, 'AI 对各个应用的操作笔记：打开应用时自动读取，不占用常规系统提示。支持实时搜索，点击「查看 / 编辑」在弹窗中修改。'),

    // Live search + quick filter bar
    h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
      h('div', { style: { position: 'relative', flex: '1 1 220px', minWidth: 180 } },
        h('input', {
          style: { ...S.input, width: '100%', boxSizing: 'border-box', paddingRight: q ? 30 : 12 },
          value: query,
          placeholder: '搜索应用名、进程名或摘要（输入即可过滤）…',
          onChange: (e: React.ChangeEvent<HTMLInputElement>) => setQuery(e.target.value),
        }),
        q ? h('button', {
          type: 'button',
          'aria-label': '清空搜索',
          onClick: () => setQuery(''),
          style: { position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)', border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-tertiary, #888)', cursor: 'pointer', fontSize: 15, lineHeight: 1, padding: '2px 4px' },
        }, '×') : null,
      ),
      showList ? h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
        h('button', { type: 'button', className: 'dshcu-chip-tab', 'data-active': String(filter === 'all'), onClick: () => setFilter('all') }, `全部 (${allSkills.length})`),
        h('button', { type: 'button', className: 'dshcu-chip-tab', 'data-active': String(filter === 'user'), onClick: () => setFilter('user') }, `自定义 (${userCount})`),
        h('button', { type: 'button', className: 'dshcu-chip-tab', 'data-active': String(filter === 'builtin'), onClick: () => setFilter('builtin') }, `内置 (${builtinCount})`),
        h('button', { type: 'button', className: 'dshcu-btn', style: small, disabled: busy, onClick: () => { void call() } }, '刷新'),
      ) : null,
    ),

    // Collapsible scrollable skill rows
    skills === null ? h('p', { style: S.hint }, busy ? '正在读取…' : '无法读取应用技能。')
      : !showList ? null
        : filtered.length === 0 ? h('p', { style: S.hint }, q ? `未找到包含「${query}」的应用技能。` : '当前分类下还没有应用技能。')
          : h('div', { className: 'dshcu-skill-list' }, ...filtered.map(skill => h('div', { key: skill.id, className: 'dshcu-skill-row' },
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { style: { fontSize: 13, fontWeight: 600, display: 'flex', gap: 8, alignItems: 'center' } },
                skill.app,
                h('span', { style: tag }, skill.source === 'builtin' ? '内置' : skill.overrides ? '已修改' : 'AI / 自定义'),
              ),
              h('div', { style: { ...S.hint, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `${skill.summary || '（无摘要）'} · ${skill.content.length} 字`),
            ),
            h('button', { type: 'button', className: 'dshcu-btn', style: small, disabled: busy, onClick: () => edit(skill) }, '查看 / 编辑'),
            skill.overrides ? h('button', { type: 'button', className: 'dshcu-btn', style: small, disabled: busy, onClick: () => { void reset(skill.id, skill.app) } }, '恢复内置') : null,
            h('button', { type: 'button', className: 'dshcu-btn', style: small, disabled: busy, onClick: () => { void remove(skill) } }, '删除'),
          ))),

    note !== null ? h('div', { style: { fontSize: 12, color: (note.kind === 'ok' ? S.ok : S.error)?.color } }, note.text) : null,
    showList && dir ? h('p', { style: S.hint }, `保存位置：${dir}（每个应用一个 .md 文件，也可直接编辑）。删除内置技能后，新建同名技能即可重新启用。`) : null,

    // Centered Modal Dialog for View / Edit / Create
    draft === null ? null : h('div', {
      className: 'dshcu-modal-backdrop',
      onClick: (e: React.MouseEvent<HTMLDivElement>) => { if (e.target === e.currentTarget && !busy) setDraft(null) },
    },
      h('div', { className: 'dshcu-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': draft.isNew ? '新建应用技能' : `编辑应用技能 ${draft.app}` },
        // Modal Header
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '16px 20px', borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.18))' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('strong', { style: { fontSize: 15 } }, draft.isNew ? '新建应用技能' : `编辑技能 · ${draft.app}`),
            !draft.isNew ? h('span', { style: tag }, draft.source === 'builtin' ? '内置' : draft.overrides ? '已修改' : 'AI / 自定义') : null,
          ),
          h('button', {
            type: 'button', 'aria-label': '关闭', disabled: busy, onClick: () => setDraft(null),
            style: { border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary, #666)', cursor: 'pointer', fontSize: 20, lineHeight: 1, padding: '2px 6px', borderRadius: 6 },
          }, '×'),
        ),
        // Modal Body
        h('div', { style: { padding: '16px 20px', overflowY: 'auto', display: 'grid', gap: 12 } },
          h('div', { style: S.grid2 },
            h('label', { style: S.label }, '应用名称',
              h('input', { style: S.input, value: draft.app, disabled: !draft.isNew, maxLength: 60, placeholder: '如 Obsidian', onChange: (e: React.ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, app: e.target.value }) })),
            h('label', { style: S.label }, '匹配的程序（逗号分隔）',
              h('input', { style: S.input, value: draft.match, maxLength: 200, placeholder: '如 Obsidian, obsidian.exe', onChange: (e: React.ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, match: e.target.value }) })),
          ),
          h('label', { style: S.label }, '摘要',
            h('input', { style: S.input, value: draft.summary, maxLength: 80, placeholder: '几个词说明这份技能讲什么', onChange: (e: React.ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, summary: e.target.value }) })),
          h('label', { style: S.label }, `内容（${draft.content.length} / ${MAX_CHARS} 字）`,
            h('textarea', {
              style: { ...S.input, minHeight: 240, resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.55 }, value: draft.content,
              placeholder: '- 一条一条写操作规律：入口在哪、快捷键、容易踩的坑',
              onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => setDraft({ ...draft, content: e.target.value }),
            })),
          draft.content.length > MAX_CHARS ? h('span', { style: S.error }, '内容过长，请精简至 4000 字以内') : null,
        ),
        // Modal Footer
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '14px 20px', borderTop: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.18))' } },
          h('div', { style: { display: 'flex', gap: 8 } },
            !draft.isNew && draft.overrides ? h('button', { type: 'button', className: 'dshcu-btn', style: S.secondary, disabled: busy, onClick: () => { void reset(draft.id, draft.app) } }, '恢复内置版本') : null,
          ),
          h('div', { style: { display: 'flex', gap: 8 } },
            h('button', { type: 'button', className: 'dshcu-btn', style: S.secondary, disabled: busy, onClick: () => setDraft(null) }, '取消'),
            h('button', { type: 'button', className: 'dshcu-btn', style: { ...S.primary, opacity: busy || invalid ? 0.5 : 1 }, disabled: busy || invalid, onClick: () => { void save() } }, '保存技能'),
          ),
        ),
      ),
    ),
  )
}
