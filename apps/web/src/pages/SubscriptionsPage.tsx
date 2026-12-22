import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckSquare,
  Compass,
  Copy,
  Edit3,
  GitBranch,
  LayoutGrid,
  List,
  Plus,
  QrCode,
  RefreshCw,
  Rss,
  Search,
  Square,
  Trash2
} from 'lucide-react'
import { api } from '../api'
import { QrShareModal } from '../components/QrShareModal'
import type { DedupeMode, DirectoryDiscoveryResult, GithubDiscoveryResult, SourceEntity } from '../types'

type StatusFilter = 'all' | 'valid' | 'invalid' | 'empty' | 'disabled'
type OriginFilter = 'all' | 'manual' | 'curated' | 'github'
type ViewMode = 'cards' | 'table'

async function copyText(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    // Fallback below
  }
  const input = document.createElement('textarea')
  input.value = text
  input.setAttribute('readonly', 'true')
  input.style.position = 'fixed'
  input.style.left = '-9999px'
  document.body.appendChild(input)
  input.select()
  input.setSelectionRange(0, text.length)
  document.execCommand('copy')
  document.body.removeChild(input)
}

function originInfo(discoveredBy: string | null): { label: string; kind: OriginFilter; badgeClass: string } {
  if (!discoveredBy) return { label: '手动导入', kind: 'manual', badgeClass: 'badge-dim' }
  if (discoveredBy.startsWith('curated:')) {
    return { label: '精选源', kind: 'curated', badgeClass: 'badge-success' }
  }
  if (discoveredBy === 'github') {
    return { label: 'GitHub', kind: 'github', badgeClass: 'badge-info' }
  }
  return { label: discoveredBy, kind: 'github', badgeClass: 'badge-info' }
}

function formatTime(value: string | null): string {
  if (!value) return '-'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

export function SubscriptionsPage() {
  const [sources, setSources] = useState<SourceEntity[]>([])
  const [loading, setLoading] = useState(true)
  const [toast, setToast] = useState<string | null>(null)
  const [showAdd, setShowAdd] = useState(false)
  const [batchText, setBatchText] = useState('')
  const [dedupeMode, setDedupeMode] = useState<DedupeMode>('endpoint')
  const [adding, setAdding] = useState(false)
  const [addResult, setAddResult] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshingIds, setRefreshingIds] = useState<Record<string, boolean>>({})
  const [discovering, setDiscovering] = useState(false)
  const [discoveringDirectory, setDiscoveringDirectory] = useState(false)
  const [discoverResult, setDiscoverResult] = useState<GithubDiscoveryResult | null>(null)
  const [directoryDiscoverResult, setDirectoryDiscoverResult] = useState<DirectoryDiscoveryResult | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const [searchText, setSearchText] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [originFilter, setOriginFilter] = useState<OriginFilter>('all')
  const [viewMode, setViewMode] = useState<ViewMode>(() =>
    (localStorage.getItem('proxynest_sub_view') as ViewMode) || 'cards'
  )
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())

  const [qrTarget, setQrTarget] = useState<SourceEntity | null>(null)
  const [editTarget, setEditTarget] = useState<SourceEntity | null>(null)
  const [editName, setEditName] = useState('')
  const [editUrl, setEditUrl] = useState('')
  const [editThreshold, setEditThreshold] = useState('')
  const [savingEdit, setSavingEdit] = useState(false)

  const showToast = (msg: string) => {
    setToast(msg)
    setTimeout(() => setToast(null), 2200)
  }

  const fetchSources = useCallback(async () => {
    setLoading(true)
    try {
      const data = await api.subscriptions.list()
      setSources(data.items)
      setSelectedIds(new Set())
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchSources()
  }, [fetchSources])

  const changeViewMode = (mode: ViewMode) => {
    setViewMode(mode)
    localStorage.setItem('proxynest_sub_view', mode)
  }

  const summary = useMemo(() => {
    let valid = 0
    let invalid = 0
    let totalNodes = 0
    let aliveNodes = 0
    for (const s of sources) {
      if (s.valid && s.enabled) valid += 1
      if (!s.valid || !s.enabled) invalid += 1
      totalNodes += s.nodeCount
      aliveNodes += s.aliveCount ?? 0
    }
    return { total: sources.length, valid, invalid, totalNodes, aliveNodes }
  }, [sources])

  const filteredSources = useMemo(() => {
    const q = searchText.trim().toLowerCase()
    return sources.filter((source) => {
      if (q) {
        const hay = `${source.name ?? ''} ${source.url} ${source.discoveredBy ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      if (statusFilter === 'valid' && (!source.valid || !source.enabled)) return false
      if (statusFilter === 'invalid' && source.valid) return false
      if (statusFilter === 'empty' && source.nodeCount > 0) return false
      if (statusFilter === 'disabled' && source.enabled) return false
      if (originFilter !== 'all' && originInfo(source.discoveredBy).kind !== originFilter) return false
      return true
    })
  }, [sources, searchText, statusFilter, originFilter])

  const handleBatchAdd = async () => {
    const lines = batchText.trim().split('\n').filter(Boolean)
    if (!lines.length) return
    const seenUrls = new Set<string>()
    const items = lines.flatMap((line) => {
      const trimmed = line.trim()
      const lastSpace = trimmed.lastIndexOf(' ')
      let item: { name?: string; url: string }
      if (lastSpace > 0) {
        const maybeUrl = trimmed.slice(lastSpace + 1)
        if (maybeUrl.startsWith('http://') || maybeUrl.startsWith('https://')) {
          item = { name: trimmed.slice(0, lastSpace).trim(), url: maybeUrl }
        } else {
          item = { url: trimmed }
        }
      } else {
        item = { url: trimmed }
      }
      const normalizedUrl = item.url.trim().replace(/\/+$/, '')
      if (seenUrls.has(normalizedUrl)) return []
      seenUrls.add(normalizedUrl)
      return [{ ...item, url: normalizedUrl }]
    })
    setAdding(true)
    setAddResult(null)
    try {
      const result = await api.subscriptions.batch(items, dedupeMode)
      setAddResult(
        `成功导入 ${result.created} 个，去重后节点 ${result.stats.uniqueNodes} 个` +
        (result.failed.length ? `\n失败: ${result.failed.map((f) => `${f.url}: ${f.error}`).join(', ')}` : '')
      )
      setBatchText('')
      await fetchSources()
    } catch (e) {
      setAddResult(e instanceof Error ? e.message : '添加失败')
    } finally {
      setAdding(false)
    }
  }

  const handleDiscover = async () => {
    if (!confirm('将在 GitHub 搜索免费订阅源并校验协议质量，可能需要几分钟，确定继续？')) return
    setDiscovering(true)
    setDiscoverResult(null)
    try {
      const result = await api.subscriptions.discoverGithub()
      setDiscoverResult(result)
      await fetchSources()
    } catch (e) {
      alert(e instanceof Error ? e.message : 'GitHub 发现失败')
    } finally {
      setDiscovering(false)
    }
  }

  const handleDirectoryDiscover = async () => {
    setDiscoveringDirectory(true)
    setDirectoryDiscoverResult(null)
    try {
      const result = await api.subscriptions.discoverDirectory()
      setDirectoryDiscoverResult(result)
      await fetchSources()
      showToast(`精选源探索完成：新增 ${result.added} 个`)
    } catch (e) {
      alert(e instanceof Error ? e.message : '精选源发现失败')
    } finally {
      setDiscoveringDirectory(false)
    }
  }

  const handleRefresh = async (id: string) => {
    setRefreshingIds((prev) => ({ ...prev, [id]: true }))
    try {
      await api.subscriptions.refresh(id)
      await fetchSources()
      showToast('订阅刷新成功')
    } catch (e) {
      alert(e instanceof Error ? e.message : '刷新失败')
      await fetchSources()
    } finally {
      setRefreshingIds((prev) => ({ ...prev, [id]: false }))
    }
  }

  const handleRefreshAll = async () => {
    setRefreshing(true)
    try {
      const result = await api.subscriptions.refreshAll()
      showToast(
        `刷新完成：成功 ${result.refreshed}，失败 ${result.failed}` +
        (result.deleted ? `，清理 ${result.deleted}` : '')
      )
      await fetchSources()
    } catch (e) {
      alert(e instanceof Error ? e.message : '刷新失败')
    } finally {
      setRefreshing(false)
    }
  }

  const handleToggle = async (source: SourceEntity) => {
    try {
      await api.subscriptions.update(source.id, { enabled: !source.enabled })
      await fetchSources()
    } catch (e) {
      alert(e instanceof Error ? e.message : '操作失败')
    }
  }

  const openEditModal = (source: SourceEntity) => {
    setEditTarget(source)
    setEditName(source.name ?? '')
    setEditUrl(source.url)
    setEditThreshold(source.autoDeleteFailedFetches == null ? '' : String(source.autoDeleteFailedFetches))
  }

  const saveEdit = async () => {
    if (!editTarget) return
    const trimmedThreshold = editThreshold.trim()
    const nextThreshold = trimmedThreshold === '' ? null : Number(trimmedThreshold)
    if (nextThreshold != null && (!Number.isInteger(nextThreshold) || nextThreshold < 0)) {
      alert('自动删除阈值请输入 0 或正整数；留空表示使用全局设置')
      return
    }
    setSavingEdit(true)
    try {
      await api.subscriptions.update(editTarget.id, {
        name: editName,
        url: editUrl.trim(),
        autoDeleteFailedFetches: nextThreshold
      })
      setEditTarget(null)
      await fetchSources()
      showToast('订阅信息已更新')
    } catch (e) {
      alert(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSavingEdit(false)
    }
  }

  const handleDelete = async (source: SourceEntity) => {
    if (!confirm(`确定删除订阅 "${source.name || source.url}"？`)) return
    try {
      await api.subscriptions.delete(source.id)
      await fetchSources()
      showToast('订阅已删除')
    } catch (e) {
      alert(e instanceof Error ? e.message : '删除失败')
    }
  }

  const handleBatchDelete = async () => {
    if (!selectedIds.size) return
    if (!confirm(`确定删除已选中的 ${selectedIds.size} 个订阅？`)) return
    try {
      const res = await api.subscriptions.batchDelete([...selectedIds])
      showToast(`已删除 ${res.deleted} 个订阅`)
      await fetchSources()
    } catch (e) {
      alert(e instanceof Error ? e.message : '批量删除失败')
    }
  }

  const handleCleanupDead = async () => {
    const targets = sources.filter((s) => !s.valid || s.nodeCount === 0)
    if (!targets.length) {
      showToast('没有失效或 0 节点的订阅')
      return
    }
    if (!confirm(`发现 ${targets.length} 个失效或 0 节点的订阅，确定全部清理？`)) return
    try {
      const res = await api.subscriptions.batchDelete(targets.map((s) => s.id))
      showToast(`已清理 ${res.deleted} 个无效订阅`)
      await fetchSources()
    } catch (e) {
      alert(e instanceof Error ? e.message : '清理失败')
    }
  }

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleSelectAllFiltered = () => {
    if (filteredSources.length > 0 && filteredSources.every((s) => selectedIds.has(s.id))) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(filteredSources.map((s) => s.id)))
    }
  }

  const handleCopyUrl = async (source: SourceEntity) => {
    await copyText(source.url)
    setCopiedId(source.id)
    setTimeout(() => setCopiedId(null), 1500)
  }

  const handleCopyAllUrls = async () => {
    const urls = filteredSources.map((source) => source.url).filter(Boolean)
    if (!urls.length) return
    await copyText(urls.join('\n'))
    showToast(`已复制 ${urls.length} 条订阅地址`)
  }

  const dedupeLabels: Record<DedupeMode, string> = {
    strict_uri: '严格 URI',
    normalized_config: '标准化配置',
    endpoint: '协议+IP+端口',
    exit_ip_after_alive: '出口 IP（测活后）'
  }

  if (loading) return <div className="loading">加载中...</div>

  const renderProtocolChips = (typeSummary: Record<string, number>) => {
    const entries = Object.entries(typeSummary).sort((a, b) => b[1] - a[1])
    if (!entries.length) return <span className="chip">暂无节点</span>
    const shown = entries.slice(0, 4)
    const rest = entries.length - shown.length
    return (
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
        {shown.map(([k, v]) => (
          <span key={k} className="chip">
            <strong style={{ color: 'var(--c-text)' }}>{k}</strong> {v}
          </span>
        ))}
        {rest > 0 && <span className="chip">+{rest}</span>}
      </div>
    )
  }

  return (
    <div>
      {toast && <div className="toast toast-success">{toast}</div>}

      {qrTarget && (
        <QrShareModal
          title={qrTarget.name || '订阅源链接'}
          subtitle={qrTarget.url}
          url={qrTarget.url}
          onClose={() => setQrTarget(null)}
        />
      )}

      {editTarget && (
        <div className="modal-overlay" onClick={() => setEditTarget(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 500 }}>
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Edit3 size={18} style={{ color: 'var(--c-primary)' }} />
              编辑订阅源
            </h2>
            <div className="form-group">
              <label>订阅名称</label>
              <input value={editName} onChange={(e) => setEditName(e.target.value)} placeholder="留空自动展示 URL" />
            </div>
            <div className="form-group">
              <label>订阅地址 (URL)</label>
              <input value={editUrl} onChange={(e) => setEditUrl(e.target.value)} placeholder="https://..." />
            </div>
            <div className="form-group">
              <label>连续失败自动删除阈值（留空=全局，0=禁用）</label>
              <input
                type="number"
                min={0}
                value={editThreshold}
                onChange={(e) => setEditThreshold(e.target.value)}
                placeholder="全局默认"
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button type="button" className="btn btn-ghost" onClick={() => setEditTarget(null)}>取消</button>
              <button type="button" className="btn btn-primary" onClick={saveEdit} disabled={savingEdit || !editUrl.trim()}>
                {savingEdit ? '保存中...' : '保存'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Header */}
      <div className="page-header">
        <div className="section-title" style={{ marginBottom: 0 }}>
          <Rss size={22} style={{ color: 'var(--c-primary)' }} />
          订阅管理
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-ghost btn-sm" onClick={handleDirectoryDiscover} disabled={discoveringDirectory}>
            <Compass size={15} />
            {discoveringDirectory ? '探索中...' : '精选源发现'}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={handleDiscover} disabled={discovering}>
            <GitBranch size={15} />
            {discovering ? '搜索中...' : 'GitHub 发现'}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={handleRefreshAll} disabled={refreshing}>
            <RefreshCw size={15} className={refreshing ? 'spin' : undefined} />
            {refreshing ? '刷新中...' : '全部刷新'}
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowAdd(!showAdd)}>
            <Plus size={15} />
            {showAdd ? '收起添加' : '添加订阅'}
          </button>
        </div>
      </div>

      {/* Summary metrics */}
      <div className="grid-summary" style={{ marginBottom: 16 }}>
        <div className="stat-mini">
          <span className="stat-mini-val">{summary.total}</span>
          <span className="stat-mini-lbl">订阅总数</span>
        </div>
        <div className="stat-mini">
          <span className="stat-mini-val" style={{ color: 'var(--c-success)' }}>{summary.valid}</span>
          <span className="stat-mini-lbl">正常可用</span>
        </div>
        <div className="stat-mini">
          <span className="stat-mini-val" style={{ color: summary.invalid > 0 ? 'var(--c-warning)' : 'var(--c-text-dim)' }}>
            {summary.invalid}
          </span>
          <span className="stat-mini-lbl">异常 / 停用</span>
        </div>
        <div className="stat-mini">
          <span className="stat-mini-val" style={{ color: 'var(--c-info)' }}>{summary.totalNodes}</span>
          <span className="stat-mini-lbl">解析总节点</span>
        </div>
        <div className="stat-mini">
          <span className="stat-mini-val" style={{ color: 'var(--c-primary)' }}>{summary.aliveNodes}</span>
          <span className="stat-mini-lbl">当前存活产出</span>
        </div>
      </div>

      {/* Discovery results */}
      {discoverResult && (
        <div className="card" style={{ marginBottom: 16, borderColor: discoverResult.failed.length ? 'var(--c-warning)' : 'var(--c-success)' }}>
          <div className="card-header">
            <span>GitHub 发现结果</span>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setDiscoverResult(null)}>关闭</button>
          </div>
          <div className="grid-3" style={{ fontSize: '.88em' }}>
            <div>搜索仓库: <strong>{discoverResult.searchedRepos}</strong></div>
            <div>候选 URL: <strong>{discoverResult.candidateUrls}</strong></div>
            <div>验证通过: <strong>{discoverResult.validUrls}</strong></div>
            <div>成功添加: <strong style={{ color: 'var(--c-success)' }}>{discoverResult.added}</strong></div>
            <div>跳过已存在: <strong>{discoverResult.skippedExisting}</strong></div>
            <div>失败: <strong style={{ color: 'var(--c-danger)' }}>{discoverResult.failed.length}</strong></div>
          </div>
          {discoverResult.failed.length > 0 && (
            <div className="alert alert-error" style={{ marginTop: 12, marginBottom: 0, whiteSpace: 'pre-wrap' }}>
              {discoverResult.failed.slice(0, 5).map((item) => `${item.url}: ${item.error}`).join('\n')}
            </div>
          )}
        </div>
      )}

      {directoryDiscoverResult && (
        <div className="card" style={{ marginBottom: 16, borderColor: directoryDiscoverResult.failed.length ? 'var(--c-warning)' : 'var(--c-success)' }}>
          <div className="card-header">
            <span>精选源发现结果</span>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setDirectoryDiscoverResult(null)}>关闭</button>
          </div>
          <div className="grid-3" style={{ fontSize: '.88em' }}>
            <div>内置源数: <strong>{directoryDiscoverResult.searchedPages}</strong></div>
            <div>新增候选: <strong>{directoryDiscoverResult.validUrls}</strong></div>
            <div>成功添加: <strong style={{ color: 'var(--c-success)' }}>{directoryDiscoverResult.added}</strong></div>
            <div>跳过已存在: <strong>{directoryDiscoverResult.skippedExisting}</strong></div>
            <div>失败: <strong style={{ color: 'var(--c-danger)' }}>{directoryDiscoverResult.failed.length}</strong></div>
          </div>
          {directoryDiscoverResult.failed.length > 0 && (
            <div className="alert alert-error" style={{ marginTop: 12, marginBottom: 0, whiteSpace: 'pre-wrap' }}>
              {directoryDiscoverResult.failed.slice(0, 5).map((item) => `${item.url}: ${item.error}`).join('\n')}
            </div>
          )}
        </div>
      )}

      {/* Batch Add Drawer */}
      {showAdd && (
        <div className="card" style={{ marginBottom: 16 }}>
          <div className="card-header">批量添加订阅（支持 Clash / V2Ray / sing-box / Netch / TG 公开频道链接）</div>
          <div style={{ color: 'var(--c-text-dim)', fontSize: '.84em', marginBottom: 10 }}>
            每行一个地址，格式：<code>名称 https://example.com/sub</code>（名称可选，支持 <code>https://t.me/s/频道名</code>）
          </div>
          <div className="form-group">
            <textarea
              value={batchText}
              onChange={(e) => setBatchText(e.target.value)}
              placeholder={'机场A https://example1.com/sub\nhttps://example2.com/sub\nTG频道 https://t.me/s/example_channel'}
              rows={5}
            />
          </div>
          <div className="form-row">
            <div className="form-group">
              <label>入库去重策略</label>
              <select value={dedupeMode} onChange={(e) => setDedupeMode(e.target.value as DedupeMode)}>
                {Object.entries(dedupeLabels).map(([k, v]) => (
                  <option key={k} value={k}>{v}</option>
                ))}
              </select>
            </div>
            <button type="button" className="btn btn-primary" onClick={handleBatchAdd} disabled={adding || !batchText.trim()}>
              {adding ? '导入中...' : '确认导入'}
            </button>
          </div>
          {addResult && (
            <div className={`alert ${addResult.includes('失败') ? 'alert-error' : 'alert-success'}`} style={{ marginTop: 12, marginBottom: 0, whiteSpace: 'pre-wrap' }}>
              {addResult}
            </div>
          )}
        </div>
      )}

      {/* Filter & Batch Toolbar */}
      <div className="toolbar">
        <div className="toolbar-group" style={{ flex: 1 }}>
          <div style={{ position: 'relative', flex: '1 1 210px', maxWidth: 300 }}>
            <Search size={15} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--c-text-dim)' }} />
            <input
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="搜索订阅名称或 URL..."
              style={{ width: '100%', paddingLeft: 32 }}
            />
          </div>
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as StatusFilter)} style={{ minWidth: 118 }}>
            <option value="all">全部状态</option>
            <option value="valid">有效可用</option>
            <option value="invalid">拉取失效</option>
            <option value="empty">0 节点</option>
            <option value="disabled">已禁用</option>
          </select>
          <select value={originFilter} onChange={(e) => setOriginFilter(e.target.value as OriginFilter)} style={{ minWidth: 118 }}>
            <option value="all">全部来源</option>
            <option value="curated">精选源</option>
            <option value="github">GitHub</option>
            <option value="manual">手动导入</option>
          </select>
        </div>

        <div className="toolbar-group">
          {filteredSources.length > 0 && (
            <>
              <button type="button" className="btn btn-ghost btn-sm" onClick={toggleSelectAllFiltered}>
                {filteredSources.every((s) => selectedIds.has(s.id)) ? <CheckSquare size={14} /> : <Square size={14} />}
                全选
              </button>
              {selectedIds.size > 0 && (
                <button type="button" className="btn btn-danger btn-sm" onClick={handleBatchDelete}>
                  <Trash2 size={14} />
                  删除选中 ({selectedIds.size})
                </button>
              )}
              <button type="button" className="btn btn-ghost btn-sm" onClick={handleCleanupDead} title="一键删除所有失效或 0 节点源">
                清理无效源
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={handleCopyAllUrls}>
                <Copy size={14} />
                复制链接
              </button>
            </>
          )}
          <div className="desktop-only" style={{ display: 'inline-flex', gap: 4, borderLeft: '1px solid var(--c-border)', paddingLeft: 8 }}>
            <button
              type="button"
              className={`btn btn-xs ${viewMode === 'cards' ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => changeViewMode('cards')}
              title="卡片视图"
            >
              <LayoutGrid size={14} />
            </button>
            <button
              type="button"
              className={`btn btn-xs ${viewMode === 'table' ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => changeViewMode('table')}
              title="精简列表视图"
            >
              <List size={14} />
            </button>
          </div>
        </div>
      </div>

      {/* Empty state */}
      {filteredSources.length === 0 ? (
        <div className="card">
          <div className="empty-state">
            <Rss size={42} />
            <span>{sources.length === 0 ? '暂无订阅源，点击右上角「精选源发现」或「添加订阅」开始' : '没有符合当前筛选条件的订阅源'}</span>
          </div>
        </div>
      ) : (
        <>
          {/* Card View (always visible on mobile, selectable on desktop) */}
          <div className={viewMode === 'cards' ? 'grid-cards' : 'mobile-only mobile-card-list'}>
            {filteredSources.map((source) => {
              const origin = originInfo(source.discoveredBy)
              const isRefreshing = Boolean(refreshingIds[source.id])
              const selected = selectedIds.has(source.id)
              const aliveCount = source.aliveCount ?? 0
              const speedCount = source.speedCount ?? 0
              const reusableCount = source.reusableCount ?? 0
              const yieldPct = source.nodeCount > 0 ? Math.round((aliveCount / source.nodeCount) * 100) : 0

              return (
                <div
                  key={source.id}
                  className="card"
                  style={{
                    padding: '16px 18px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 12,
                    opacity: !source.enabled ? 0.65 : 1,
                    borderColor: selected
                      ? 'var(--c-primary)'
                      : !source.valid
                        ? 'rgba(239, 68, 68, 0.35)'
                        : undefined
                  }}
                >
                  {/* Card Top */}
                  <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, minWidth: 0, flex: 1 }}>
                      <input
                        type="checkbox"
                        checked={selected}
                        onChange={() => toggleSelect(source.id)}
                        style={{ marginTop: 4, flexShrink: 0 }}
                        aria-label={`选择 ${source.name || source.url}`}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 600, fontSize: '.98em', wordBreak: 'break-word', lineHeight: 1.35 }}>
                          {source.name || '未命名订阅'}
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 5 }}>
                          <span className={`badge ${origin.badgeClass}`}>{origin.label}</span>
                          <span className={`badge ${source.valid ? 'badge-success' : 'badge-danger'}`}>
                            {source.valid ? '有效' : '失效'}
                          </span>
                          {!source.enabled && <span className="badge badge-dim">已禁用</span>}
                          {source.failedFetchCount > 0 && (
                            <span className="badge badge-warning">连续失败 {source.failedFetchCount} 次</span>
                          )}
                          {source.autoDeleteFailedFetches != null && (
                            <span className="badge badge-info">阈值 {source.autoDeleteFailedFetches}</span>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Metrics strip */}
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
                      gap: 8,
                      padding: '8px 10px',
                      borderRadius: 8,
                      background: 'var(--c-surface-muted)',
                      border: '1px solid var(--c-border)',
                      fontSize: '.8em'
                    }}
                  >
                    <div>
                      <div style={{ color: 'var(--c-text-dim)', fontSize: '.85em' }}>节点数</div>
                      <div style={{ fontWeight: 700, fontSize: '1.1em' }}>{source.nodeCount}</div>
                    </div>
                    <div>
                      <div style={{ color: 'var(--c-text-dim)', fontSize: '.85em' }}>存活产出</div>
                      <div style={{ fontWeight: 700, fontSize: '1.1em', color: aliveCount > 0 ? 'var(--c-success)' : 'var(--c-text-dim)' }}>
                        {aliveCount} {source.nodeCount > 0 && <span style={{ fontSize: '.78em', fontWeight: 500 }}>({yieldPct}%)</span>}
                      </div>
                    </div>
                    <div>
                      <div style={{ color: 'var(--c-text-dim)', fontSize: '.85em' }}>高速</div>
                      <div style={{ fontWeight: 700, fontSize: '1.1em', color: speedCount > 0 ? 'var(--c-info)' : 'var(--c-text-dim)' }}>
                        {speedCount}
                      </div>
                    </div>
                    <div>
                      <div style={{ color: 'var(--c-text-dim)', fontSize: '.85em' }}>优质池</div>
                      <div style={{ fontWeight: 700, fontSize: '1.1em', color: reusableCount > 0 ? 'var(--c-primary)' : 'var(--c-text-dim)' }}>
                        {reusableCount}
                      </div>
                    </div>
                  </div>

                  {/* Protocols */}
                  {renderProtocolChips(source.typeSummary)}

                  {/* URL row */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '6px 10px',
                      borderRadius: 7,
                      background: 'var(--c-bg)',
                      border: '1px solid var(--c-border)'
                    }}
                  >
                    <span
                      title={source.url}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: '.79em',
                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                        color: 'var(--c-text-dim)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap'
                      }}
                    >
                      {source.url}
                    </span>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleCopyUrl(source)} title="复制地址">
                      {copiedId === source.id ? <Check size={13} color="var(--c-success)" /> : <Copy size={13} />}
                    </button>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => setQrTarget(source)} title="查看二维码">
                      <QrCode size={13} />
                    </button>
                  </div>

                  {/* Error alert if any */}
                  {source.lastError && (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: 6,
                        padding: '7px 10px',
                        borderRadius: 7,
                        background: 'var(--c-danger-light)',
                        color: 'var(--c-danger)',
                        fontSize: '.78em',
                        lineHeight: 1.4,
                        wordBreak: 'break-word'
                      }}
                    >
                      <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                      <span>{source.lastError}</span>
                    </div>
                  )}

                  {/* Footer: timestamps & actions */}
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, paddingTop: 4, borderTop: '1px solid var(--c-border)' }}>
                    <div style={{ fontSize: '.76em', color: 'var(--c-text-dim)', display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                      <span>成功: {formatTime(source.lastSuccessAt)}</span>
                      <span>拉取: {formatTime(source.lastFetchAt)}</span>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleRefresh(source.id)} disabled={isRefreshing}>
                        <RefreshCw size={12} />
                        {isRefreshing ? '刷新中' : '刷新'}
                      </button>
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => openEditModal(source)}>
                        编辑
                      </button>
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleToggle(source)}>
                        {source.enabled ? '禁用' : '启用'}
                      </button>
                      <button type="button" className="btn btn-ghost btn-xs" style={{ color: 'var(--c-danger)' }} onClick={() => handleDelete(source)}>
                        删除
                      </button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>

          {/* Clean Compact Desktop Table View */}
          {viewMode === 'table' && (
            <div className="card desktop-only" style={{ padding: 0, overflowX: 'auto' }}>
              <table>
                <thead>
                  <tr>
                    <th style={{ width: 38 }}>
                      <input
                        type="checkbox"
                        checked={filteredSources.length > 0 && filteredSources.every((s) => selectedIds.has(s.id))}
                        onChange={toggleSelectAllFiltered}
                        aria-label="全选"
                      />
                    </th>
                    <th>订阅源与地址</th>
                    <th>来源 / 状态</th>
                    <th>节点 / 存活产出</th>
                    <th>协议分布</th>
                    <th>上次成功</th>
                    <th style={{ textAlign: 'right' }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredSources.map((source) => {
                    const origin = originInfo(source.discoveredBy)
                    const aliveCount = source.aliveCount ?? 0
                    return (
                      <tr key={source.id} style={!source.enabled ? { opacity: 0.6 } : undefined}>
                        <td>
                          <input
                            type="checkbox"
                            checked={selectedIds.has(source.id)}
                            onChange={() => toggleSelect(source.id)}
                            aria-label={`选择 ${source.name || source.url}`}
                          />
                        </td>
                        <td style={{ maxWidth: 320 }}>
                          <div style={{ fontWeight: 600, marginBottom: 3, wordBreak: 'break-word' }}>
                            {source.name || '未命名订阅'}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                            <span
                              title={source.url}
                              style={{
                                fontSize: '.78em',
                                color: 'var(--c-text-dim)',
                                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                maxWidth: 240
                              }}
                            >
                              {source.url}
                            </span>
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleCopyUrl(source)} title="复制">
                              {copiedId === source.id ? <Check size={12} color="var(--c-success)" /> : <Copy size={12} />}
                            </button>
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setQrTarget(source)} title="二维码">
                              <QrCode size={12} />
                            </button>
                          </div>
                          {source.lastError && (
                            <div style={{ fontSize: '.76em', color: 'var(--c-danger)', marginTop: 4 }} title={source.lastError}>
                              ⚠ {source.lastError.slice(0, 72)}
                            </div>
                          )}
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                            <span className={`badge ${origin.badgeClass}`}>{origin.label}</span>
                            <span className={`badge ${source.valid ? 'badge-success' : 'badge-danger'}`}>
                              {source.valid ? '有效' : '失效'}
                            </span>
                            {source.failedFetchCount > 0 && (
                              <span className="badge badge-warning">失败{source.failedFetchCount}</span>
                            )}
                          </div>
                        </td>
                        <td>
                          <div style={{ fontWeight: 600 }}>{source.nodeCount} 个</div>
                          <div style={{ fontSize: '.78em', color: aliveCount > 0 ? 'var(--c-success)' : 'var(--c-text-dim)' }}>
                            存活 {aliveCount} · 优质 {source.reusableCount ?? 0}
                          </div>
                        </td>
                        <td style={{ maxWidth: 230 }}>{renderProtocolChips(source.typeSummary)}</td>
                        <td style={{ fontSize: '.82em', color: 'var(--c-text-dim)', whiteSpace: 'nowrap' }}>
                          {formatTime(source.lastSuccessAt)}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <div style={{ display: 'inline-flex', gap: 4 }}>
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleRefresh(source.id)}>刷新</button>
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => openEditModal(source)}>编辑</button>
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleToggle(source)}>
                              {source.enabled ? '禁用' : '启用'}
                            </button>
                            <button type="button" className="btn btn-ghost btn-xs" style={{ color: 'var(--c-danger)' }} onClick={() => handleDelete(source)}>删除</button>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  )
}
