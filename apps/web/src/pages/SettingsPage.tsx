import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Download, LogOut, ShieldAlert, ShieldCheck, Upload } from 'lucide-react'
import { api } from '../api'
import { useAuth } from '../auth'
import type { AppSettings, BackupImportSection, BackupPayload, ScheduledRunType } from '../types'

type ScheduleTaskForm = {
  id: string
  type: ScheduledRunType
  enabled: boolean
  cron: string
  notifyTelegram?: boolean
}

const defaultScheduleTasks: ScheduleTaskForm[] = [
  { id: 'full', type: 'full', enabled: false, cron: '0 4 * * *', notifyTelegram: true },
  { id: 'pool_alive', type: 'pool_alive', enabled: false, cron: '30 */6 * * *', notifyTelegram: false },
  { id: 'speed', type: 'speed', enabled: false, cron: '0 */8 * * *', notifyTelegram: false },
  { id: 'unlock', type: 'unlock', enabled: false, cron: '20 */8 * * *', notifyTelegram: false }
]

const scheduleTaskLabels: Record<ScheduledRunType, string> = {
  full: '全量测试', pool_alive: '优质池测活', speed: '测速', unlock: '解锁检测'
}

const dedupeDescriptions: Record<string, string> = {
  strict_uri: '完整 URI 或完整配置一致才算重复，最保守。',
  normalized_config: '忽略节点名称，按核心连接参数去重，适合保留同入口但认证或传输配置不同的节点。',
  endpoint: '同协议、同服务器地址、同端口即视为重复，去重力度更大，作为当前默认策略。',
  exit_ip_after_alive: '测活后按出口 IP 和国家辅助去重；入库前没有出口 IP 时先按入口地址兜底。'
}

export function SettingsPage() {
  const { user, logout } = useAuth()
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<{ type: string; text: string } | null>(null)

  const [newUsername, setNewUsername] = useState('')
  const [oldPassword, setOldPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [changingPwd, setChangingPwd] = useState(false)
  const [loggingOutAll, setLoggingOutAll] = useState(false)

  const [backupIncludeSecrets, setBackupIncludeSecrets] = useState(false)
  const [backupIncludeAliveNodes, setBackupIncludeAliveNodes] = useState(true)
  const [exportingBackup, setExportingBackup] = useState(false)
  const [importingBackup, setImportingBackup] = useState(false)
  const [backupPreview, setBackupPreview] = useState<BackupPayload | null>(null)
  const [backupFilename, setBackupFilename] = useState('')
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge')
  const [importSections, setImportSections] = useState<Record<BackupImportSection, boolean>>({
    settings: true,
    sources: true,
    shares: true,
    reusablePool: true,
    aliveNodes: true
  })
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const [telegramBotToken, setTelegramBotToken] = useState('')
  const [telegramChatId, setTelegramChatId] = useState('')
  const [telegramApiBaseUrl, setTelegramApiBaseUrl] = useState('https://api.telegram.org')
  const [telegramEnabled, setTelegramEnabled] = useState(false)
  const [testingTg, setTestingTg] = useState(false)

  const [aliveConcurrency, setAliveConcurrency] = useState(100)
  const [speedConcurrency, setSpeedConcurrency] = useState(8)
  const [unlockConcurrency, setUnlockConcurrency] = useState(40)

  const [dedupeMode, setDedupeMode] = useState('endpoint')
  const [autoDeleteFailedFetches, setAutoDeleteFailedFetches] = useState(3)
  const [maxNodesPerSource, setMaxNodesPerSource] = useState(20000)
  const [maxNodesPerBatch, setMaxNodesPerBatch] = useState(50000)
  const [truncateOverLimit, setTruncateOverLimit] = useState(true)
  const [aliveTimeoutMs, setAliveTimeoutMs] = useState(30000)
  const [speedTimeoutMs, setSpeedTimeoutMs] = useState(30000)
  const [unlockTimeoutMs, setUnlockTimeoutMs] = useState(30000)
  const [openaiUnlockUrl, setOpenaiUnlockUrl] = useState('https://chatgpt.com/')
  const [youtubeUnlockUrl, setYoutubeUnlockUrl] = useState('https://www.youtube.com/premium')
  const [netflixUnlockUrl, setNetflixUnlockUrl] = useState('https://www.netflix.com/title/80018499')
  const [disneyUnlockUrl, setDisneyUnlockUrl] = useState('https://www.disneyplus.com/')

  const [publicBaseUrl, setPublicBaseUrl] = useState('')
  const [runHistoryRetentionDays, setRunHistoryRetentionDays] = useState(30)
  const [scheduleTasks, setScheduleTasks] = useState<ScheduleTaskForm[]>(defaultScheduleTasks)
  const [geoipMode, setGeoipMode] = useState('local_with_api_fallback')
  const [geoipApiUrl, setGeoipApiUrl] = useState('')
  const [geoipDatabaseUrl, setGeoipDatabaseUrl] = useState('https://downloads.ip66.dev/db/ip66.mmdb')
  const [geoipAutoUpdate, setGeoipAutoUpdate] = useState(false)
  const [geoipUpdateCron, setGeoipUpdateCron] = useState('0 3 * * *')
  const [updatingGeoip, setUpdatingGeoip] = useState(false)

  const [poolAbsoluteMinSpeedMBps, setPoolAbsoluteMinSpeedMBps] = useState(1)
  const [poolMinSpeedMBps, setPoolMinSpeedMBps] = useState(3)
  const [poolMaxLatencyMs, setPoolMaxLatencyMs] = useState(800)
  const [poolAliveFailures, setPoolAliveFailures] = useState(3)
  const [poolSpeedFailures, setPoolSpeedFailures] = useState(3)
  const [poolLatencyFailures, setPoolLatencyFailures] = useState(3)
  const [poolMaxSize, setPoolMaxSize] = useState(1200)
  const [smartClashTemplate, setSmartClashTemplate] = useState(true)

  const [githubToken, setGithubToken] = useState('')
  const [githubRawProxyPrefix, setGithubRawProxyPrefix] = useState('')
  const [githubApiBaseUrl, setGithubApiBaseUrl] = useState('https://api.github.com')
  const [ghDiscoveryEnabled, setGhDiscoveryEnabled] = useState(false)
  const [ghSearchDays, setGhSearchDays] = useState(7)
  const [ghMaxRepos, setGhMaxRepos] = useState(40)
  const [ghMaxCandidates, setGhMaxCandidates] = useState(120)
  const [ghMaxAdditions, setGhMaxAdditions] = useState(30)
  const [ghConcurrency, setGhConcurrency] = useState(12)
  const [ghValidateCandidates, setGhValidateCandidates] = useState(true)
  const [ghQueries, setGhQueries] = useState('')

  function mergeScheduleTasks(tasks: AppSettings['schedule']['tasks'] = []): ScheduleTaskForm[] {
    const byId = new Map(tasks.map((t) => [t.id, t]))
    return defaultScheduleTasks.map((t) => ({ ...t, ...byId.get(t.id) }))
  }

  const fetch = useCallback(async () => {
    try {
      const data = await api.settings.get()
      setSettings(data)
      setAliveConcurrency(data.concurrency.aliveRecommended)
      setSpeedConcurrency(data.concurrency.speedRecommended)
      setUnlockConcurrency(data.concurrency.unlockRecommended)
      setDedupeMode(data.dedupe.defaultMode)
      setAutoDeleteFailedFetches(data.subscriptions.autoDeleteFailedFetches)
      setMaxNodesPerSource(data.subscriptions.maxNodesPerSource ?? 20000)
      setMaxNodesPerBatch(data.subscriptions.maxNodesPerBatch ?? 50000)
      setTruncateOverLimit(data.subscriptions.truncateOverLimit ?? true)
      setAliveTimeoutMs(data.probeTimeouts.aliveMs)
      setSpeedTimeoutMs(data.probeTimeouts.speedMs)
      setUnlockTimeoutMs(data.probeTimeouts.unlockMs)
      setOpenaiUnlockUrl(data.unlockTest.openai)
      setYoutubeUnlockUrl(data.unlockTest.youtube)
      setNetflixUnlockUrl(data.unlockTest.netflix)
      setDisneyUnlockUrl(data.unlockTest.disney)
      setPublicBaseUrl(data.publicBaseUrl)
      setRunHistoryRetentionDays(data.schedule.runHistoryRetentionDays ?? 30)
      setScheduleTasks(mergeScheduleTasks(data.schedule.tasks))
      setGeoipMode(data.geoip.mode)
      setGeoipApiUrl(data.geoip.apiUrl)
      setGeoipDatabaseUrl(data.geoip.databaseUrl)
      setGeoipAutoUpdate(data.geoip.autoUpdate)
      setGeoipUpdateCron(data.geoip.updateCron)
      setPoolAbsoluteMinSpeedMBps(data.reusablePool.absoluteMinSpeedMBps)
      setPoolMinSpeedMBps(data.reusablePool.minSpeedMBps)
      setPoolMaxLatencyMs(data.reusablePool.maxLatencyMs)
      setPoolAliveFailures(data.reusablePool.removeAfterAliveFailures)
      setPoolSpeedFailures(data.reusablePool.removeAfterSpeedFailures)
      setPoolLatencyFailures(data.reusablePool.removeAfterLatencyFailures)
      setPoolMaxSize(data.reusablePool.maxPoolSize ?? 1200)
      setSmartClashTemplate(data.export?.smartClashTemplate ?? true)
      setTelegramEnabled(data.telegram.enabled)
      setTelegramChatId(data.telegram.chatId)
      setTelegramApiBaseUrl(data.telegram.apiBaseUrl || 'https://api.telegram.org')
      setGithubRawProxyPrefix(data.github.rawProxyPrefix)
      setGithubApiBaseUrl(data.github.apiBaseUrl)
      setGhDiscoveryEnabled(data.github.discovery.enabled)
      setGhSearchDays(data.github.discovery.searchDays)
      setGhMaxRepos(data.github.discovery.maxRepos)
      setGhMaxCandidates(data.github.discovery.maxCandidates)
      setGhMaxAdditions(data.github.discovery.maxAdditions)
      setGhConcurrency(data.github.discovery.concurrency)
      setGhValidateCandidates(data.github.discovery.validateCandidates)
      setGhQueries(data.github.discovery.queries.join('\n'))
    } finally { setLoading(false) }
  }, [])

  useEffect(() => { fetch() }, [fetch])

  const showMsg = (type: string, text: string) => {
    setMessage({ type, text })
    setTimeout(() => setMessage(null), 3000)
  }

  const handleUpdateAccount = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmedUser = newUsername.trim()
    if (!oldPassword) { showMsg('error', '请输入当前密码以验证身份'); return }
    if (!trimmedUser && !newPassword) { showMsg('error', '请填写新用户名或新密码'); return }
    if (newPassword && newPassword.length < 8) { showMsg('error', '新密码至少 8 位'); return }
    setChangingPwd(true)
    try {
      await api.auth.updateAccount({
        oldPassword,
        newUsername: trimmedUser || undefined,
        newPassword: newPassword || undefined
      })
      setOldPassword(''); setNewPassword(''); setNewUsername('')
      showMsg('success', '账号信息已更新，所有旧会话已失效，请重新登录')
      setTimeout(() => { window.location.href = '/login' }, 1400)
    } catch (err) { showMsg('error', err instanceof Error ? err.message : '修改失败') }
    finally { setChangingPwd(false) }
  }

  const handleLogoutAll = async () => {
    if (!confirm('确定注销所有已登录设备的会话？当前设备也将退出登录。')) return
    setLoggingOutAll(true)
    try {
      await api.auth.logoutAll()
      await logout()
      window.location.href = '/login'
    } catch (err) { showMsg('error', err instanceof Error ? err.message : '操作失败') }
    finally { setLoggingOutAll(false) }
  }

  const handleExportBackup = async () => {
    setExportingBackup(true)
    try {
      const { blob, filename } = await api.backup.exportFile({
        includeSecrets: backupIncludeSecrets,
        includeAliveNodes: backupIncludeAliveNodes
      })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
      showMsg('success', `备份已导出：${filename}`)
    } catch (err) {
      showMsg('error', err instanceof Error ? err.message : '导出备份失败')
    } finally {
      setExportingBackup(false)
    }
  }

  const handleBackupFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    try {
      const raw = await file.text()
      const parsed = JSON.parse(raw) as BackupPayload
      if (parsed.app !== 'proxynest' || parsed.schemaVersion !== 1) {
        throw new Error('不是有效的 ProxyNest v1 备份文件')
      }
      setBackupPreview(parsed)
      setBackupFilename(file.name)
      setImportSections({
        settings: Boolean(parsed.settings),
        sources: Array.isArray(parsed.sources) && parsed.sources.length > 0,
        shares: Array.isArray(parsed.shares) && parsed.shares.length > 0,
        reusablePool: Array.isArray(parsed.reusablePool) && parsed.reusablePool.length > 0,
        aliveNodes: Array.isArray(parsed.aliveNodes) && parsed.aliveNodes.length > 0
      })
    } catch (err) {
      setBackupPreview(null)
      setBackupFilename('')
      showMsg('error', err instanceof Error ? err.message : '解析备份文件失败')
    } finally {
      e.target.value = ''
    }
  }

  const handleImportBackup = async () => {
    if (!backupPreview) return
    const selected = (Object.entries(importSections) as Array<[BackupImportSection, boolean]>)
      .filter(([, enabled]) => enabled)
      .map(([key]) => key)
    if (selected.length === 0) {
      showMsg('error', '请至少选择一个要导入的模块')
      return
    }
    if (importMode === 'replace' && !confirm('覆盖恢复将清空所选模块的现有数据再写入备份内容，确定继续？')) {
      return
    }
    setImportingBackup(true)
    try {
      const res = await api.backup.importData(backupPreview, importMode, selected)
      showMsg(
        'success',
        `导入成功：设置 ${res.applied.settings ? '已更新' : '跳过'}，订阅源 ${res.applied.sources}，分发 ${res.applied.shares}，优质节点 ${res.applied.reusablePool}，活跃节点 ${res.applied.aliveNodes}`
      )
      setBackupPreview(null)
      setBackupFilename('')
      await fetch()
    } catch (err) {
      showMsg('error', err instanceof Error ? err.message : '导入备份失败')
    } finally {
      setImportingBackup(false)
    }
  }

  const saveConcurrency = async () => {
    setSaving(true)
    try { await api.settings.patch({ concurrency: { aliveRecommended: aliveConcurrency, speedRecommended: speedConcurrency, unlockRecommended: unlockConcurrency } }); showMsg('success', '并发设置已保存') }
    catch (e) { showMsg('error', e instanceof Error ? e.message : '保存失败') }
    finally { setSaving(false) }
  }

  const saveDedupe = async () => {
    setSaving(true)
    try {
      await api.settings.patch({
        dedupe: { defaultMode: dedupeMode },
        subscriptions: {
          autoDeleteFailedFetches,
          maxNodesPerSource,
          maxNodesPerBatch,
          truncateOverLimit
        }
      })
      showMsg('success', '订阅限制与去重策略已保存')
    }
    catch (e) { showMsg('error', e instanceof Error ? e.message : '保存失败') }
    finally { setSaving(false) }
  }

  const saveGeneral = async () => {
    setSaving(true)
    try { await api.settings.patch({ publicBaseUrl, probeTimeouts: { aliveMs: aliveTimeoutMs, speedMs: speedTimeoutMs, unlockMs: unlockTimeoutMs }, unlockTest: { openai: openaiUnlockUrl, youtube: youtubeUnlockUrl, netflix: netflixUnlockUrl, disney: disneyUnlockUrl }, schedule: { runHistoryRetentionDays, tasks: scheduleTasks }, geoip: { mode: geoipMode, apiUrl: geoipApiUrl, databaseUrl: geoipDatabaseUrl, autoUpdate: geoipAutoUpdate, updateCron: geoipUpdateCron } }); showMsg('success', '设置已保存') }
    catch (e) { showMsg('error', e instanceof Error ? e.message : '保存失败') }
    finally { setSaving(false) }
  }

  const saveReusablePool = async () => {
    setSaving(true)
    try {
      await api.settings.patch({
        reusablePool: {
          absoluteMinSpeedMBps: poolAbsoluteMinSpeedMBps,
          minSpeedMBps: poolMinSpeedMBps,
          maxLatencyMs: poolMaxLatencyMs,
          removeAfterAliveFailures: poolAliveFailures,
          removeAfterSpeedFailures: poolSpeedFailures,
          removeAfterLatencyFailures: poolLatencyFailures,
          maxPoolSize: poolMaxSize
        }
      })
      showMsg('success', '优质节点池规则已保存')
    } catch (e) { showMsg('error', e instanceof Error ? e.message : '保存失败') }
    finally { setSaving(false) }
  }

  const saveExportSettings = async (nextSmart: boolean) => {
    setSmartClashTemplate(nextSmart)
    setSaving(true)
    try {
      await api.settings.patch({ export: { smartClashTemplate: nextSmart } })
      showMsg('success', nextSmart ? '已开启 Clash 智能分流订阅模板，产物已重新生成' : '已切换为纯净节点列表模式，产物已重新生成')
    } catch (e) { showMsg('error', e instanceof Error ? e.message : '保存失败') }
    finally { setSaving(false) }
  }

  const updateScheduleTask = (id: string, patch: Partial<ScheduleTaskForm>) => {
    setScheduleTasks((items) => items.map((i) => i.id === id ? { ...i, ...patch } : i))
  }

  const saveTelegram = async () => {
    setSaving(true)
    try { await api.settings.patch({ telegram: { enabled: telegramEnabled, botToken: telegramBotToken || undefined, chatId: telegramChatId, apiBaseUrl: telegramApiBaseUrl } }); showMsg('success', 'Telegram 设置已保存') }
    catch (e) { showMsg('error', e instanceof Error ? e.message : '保存失败') }
    finally { setSaving(false) }
  }

  const saveGithub = async () => {
    setSaving(true)
    try { await api.settings.patch({ github: { token: githubToken || undefined, rawProxyPrefix: githubRawProxyPrefix, apiBaseUrl: githubApiBaseUrl, discovery: { enabled: ghDiscoveryEnabled, searchDays: ghSearchDays, maxRepos: ghMaxRepos, maxCandidates: ghMaxCandidates, maxAdditions: ghMaxAdditions, concurrency: ghConcurrency, validateCandidates: ghValidateCandidates, queries: ghQueries.split('\n').map((q) => q.trim()).filter(Boolean) } } }); showMsg('success', 'GitHub 设置已保存') }
    catch (e) { showMsg('error', e instanceof Error ? e.message : '保存失败') }
    finally { setSaving(false) }
  }

  const testTelegram = async () => {
    setTestingTg(true)
    try { await api.settings.testTelegram(); showMsg('success', 'Telegram 测试通知已发送') }
    catch (e) { showMsg('error', e instanceof Error ? e.message : '发送失败') }
    finally { setTestingTg(false) }
  }

  const updateGeoip = async () => {
    setUpdatingGeoip(true)
    try {
      const result = await api.settings.updateGeoip()
      setSettings(result.settings)
      setGeoipDatabaseUrl(result.settings.geoip.databaseUrl)
      showMsg('success', `GeoIP 已更新 (${(result.bytes / 1024 / 1024).toFixed(1)} MB)`)
    } catch (e) { showMsg('error', e instanceof Error ? e.message : 'GeoIP 更新失败') }
    finally { setUpdatingGeoip(false) }
  }

  if (loading) return <div className="loading">加载中...</div>

  return (
    <div>
      {message && <div className={`toast toast-${message.type}`}>{message.text}</div>}
      <div className="section-title">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="3"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/>
        </svg>
        设置
      </div>

      <div style={{ display: 'grid', gap: 20, maxWidth: 900 }}>

        {/* Account & Security */}
        <div className="card">
          <div className="card-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <ShieldCheck size={17} style={{ color: 'var(--c-primary)' }} />
              账号与安全
            </span>
            <span style={{ fontSize: '.82em', fontWeight: 500, color: 'var(--c-text-dim)' }}>
              当前登录账号：<strong style={{ color: 'var(--c-text)' }}>{user?.username || 'admin'}</strong>
            </span>
          </div>

          {user?.defaultPasswordWarning && (
            <div className="alert alert-error" style={{ marginBottom: 14, display: 'flex', alignItems: 'center', gap: 8 }}>
              <ShieldAlert size={16} style={{ flexShrink: 0 }} />
              <span>检测到您仍在使用默认弱密码，请立即修改管理员密码以确保面板安全。</span>
            </div>
          )}

          <form onSubmit={handleUpdateAccount}>
            <div className="grid-3" style={{ alignItems: 'flex-end' }}>
              <div className="form-group">
                <label>当前密码 *</label>
                <input type="password" value={oldPassword} onChange={(e) => setOldPassword(e.target.value)} placeholder="必填，用于校验身份" />
              </div>
              <div className="form-group">
                <label>新用户名 (留空不改)</label>
                <input type="text" value={newUsername} onChange={(e) => setNewUsername(e.target.value)} placeholder={user?.username || 'admin'} />
              </div>
              <div className="form-group">
                <label>新密码 (至少 8 位，留空不改)</label>
                <input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder="留空表示不修改密码" />
              </div>
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 4 }}>
              <button className="btn btn-primary" disabled={changingPwd}>
                {changingPwd ? '保存中...' : '更新账号信息'}
              </button>
              <button type="button" className="btn btn-danger" onClick={handleLogoutAll} disabled={loggingOutAll}>
                <LogOut size={14} />
                {loggingOutAll ? '注销中...' : '注销所有设备会话'}
              </button>
            </div>
          </form>
        </div>

        {/* One-click Backup & Import */}
        <div className="card">
          <div className="card-header">一键备份与导入</div>
          <div style={{ display: 'grid', gap: 16 }}>
            <div style={{ padding: '14px 16px', borderRadius: 10, background: 'var(--c-surface-muted)', border: '1px solid var(--c-border)' }}>
              <div style={{ fontWeight: 600, fontSize: '.95em', marginBottom: 8 }}>导出配置备份 (.json)</div>
              <div style={{ fontSize: '.8em', color: 'var(--c-text-dim)', marginBottom: 10, lineHeight: 1.5 }}>
                打包导出全部系统设置、订阅源管理、订阅分发链接与优质节点池数据（不包含账号密码哈希与会话）。
              </div>
              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 12, fontSize: '.88em' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
                  <input type="checkbox" checked={backupIncludeSecrets} onChange={(e) => setBackupIncludeSecrets(e.target.checked)} />
                  包含敏感密钥 (主订阅 Token / Telegram / GitHub Token)
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
                  <input type="checkbox" checked={backupIncludeAliveNodes} onChange={(e) => setBackupIncludeAliveNodes(e.target.checked)} />
                  包含当前活跃节点快照
                </label>
              </div>
              <button type="button" className="btn btn-primary btn-sm" onClick={handleExportBackup} disabled={exportingBackup}>
                <Download size={14} />
                {exportingBackup ? '正在生成备份...' : '一键导出备份'}
              </button>
            </div>

            <div style={{ padding: '14px 16px', borderRadius: 10, background: 'var(--c-surface-muted)', border: '1px solid var(--c-border)' }}>
              <div style={{ fontWeight: 600, fontSize: '.95em', marginBottom: 8 }}>从备份文件导入恢复</div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={handleBackupFileChange}
                style={{ display: 'none' }}
              />
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => fileInputRef.current?.click()}>
                <Upload size={14} />
                选择备份 JSON 文件
              </button>

              {backupPreview && (
                <div style={{ marginTop: 14, display: 'grid', gap: 12 }}>
                  <div style={{ fontSize: '.82em', color: 'var(--c-text-dim)', lineHeight: 1.6 }}>
                    <div>已加载：<strong>{backupFilename}</strong></div>
                    <div>导出时间：{new Date(backupPreview.exportedAt).toLocaleString('zh-CN')} · {backupPreview.includesSecrets ? '包含敏感密钥' : '已脱敏（导入后保留本地密钥）'}</div>
                    <div>
                      内容摘要：设置 {backupPreview.settings ? '有' : '无'} /
                      订阅源 {Array.isArray(backupPreview.sources) ? backupPreview.sources.length : 0} /
                      分发链接 {Array.isArray(backupPreview.shares) ? backupPreview.shares.length : 0} /
                      优质节点 {Array.isArray(backupPreview.reusablePool) ? backupPreview.reusablePool.length : 0} /
                      活跃节点 {Array.isArray(backupPreview.aliveNodes) ? backupPreview.aliveNodes.length : 0}
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: '.86em' }}>
                    {([
                      ['settings', '系统设置'],
                      ['sources', '订阅源'],
                      ['shares', '分发链接'],
                      ['reusablePool', '优质节点池'],
                      ['aliveNodes', '活跃节点快照']
                    ] as Array<[BackupImportSection, string]>).map(([key, label]) => (
                      <label key={key} style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={importSections[key]}
                          onChange={(e) => setImportSections((prev) => ({ ...prev, [key]: e.target.checked }))}
                        />
                        {label}
                      </label>
                    ))}
                  </div>

                  <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center', fontSize: '.86em' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                      <input type="radio" name="importMode" checked={importMode === 'merge'} onChange={() => setImportMode('merge')} />
                      合并导入（保留本地独有项）
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', color: importMode === 'replace' ? 'var(--c-danger)' : undefined }}>
                      <input type="radio" name="importMode" checked={importMode === 'replace'} onChange={() => setImportMode('replace')} />
                      覆盖恢复（清空所选模块后写入）
                    </label>
                  </div>

                  {importMode === 'replace' && (
                    <div className="alert alert-error" style={{ fontSize: '.82em' }}>
                      警告：覆盖恢复模式会先删除所选模块中的全部本地记录，请确保已导出当前备份。
                    </div>
                  )}

                  <div style={{ display: 'flex', gap: 8 }}>
                    <button type="button" className="btn btn-primary btn-sm" onClick={handleImportBackup} disabled={importingBackup}>
                      {importingBackup ? '正在导入...' : '确认导入恢复'}
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setBackupPreview(null); setBackupFilename('') }}>
                      取消
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Concurrency */}
        <div className="card">
          <div className="card-header">默认并发配置</div>
          <div className="form-row" style={{ alignItems: 'flex-end' }}>
            <div className="form-group">
              <label>测活并发 (推荐 300)</label>
              <input type="number" value={aliveConcurrency} onChange={(e) => setAliveConcurrency(Number(e.target.value))} />
            </div>
            <div className="form-group">
              <label>测速并发 (推荐 4)</label>
              <input type="number" value={speedConcurrency} onChange={(e) => setSpeedConcurrency(Number(e.target.value))} />
            </div>
            <div className="form-group">
              <label>解锁并发 (推荐 40)</label>
              <input type="number" value={unlockConcurrency} onChange={(e) => setUnlockConcurrency(Number(e.target.value))} />
            </div>
            <button className="btn btn-primary" onClick={saveConcurrency} disabled={saving} style={{ flexShrink: 0 }}>保存</button>
          </div>
        </div>

        {/* Dedupe & Auto-delete */}
        <div className="card">
          <div className="card-header">订阅限制、去重与自动清理</div>
          <div className="grid-2" style={{ alignItems: 'flex-start', marginBottom: 12 }}>
            <div className="form-group">
              <label>默认去重策略</label>
              <select value={dedupeMode} onChange={(e) => setDedupeMode(e.target.value)}>
                <option value="strict_uri">严格 URI</option>
                <option value="normalized_config">标准化配置</option>
                <option value="endpoint">协议+IP+端口</option>
                <option value="exit_ip_after_alive">出口 IP</option>
              </select>
              <div style={{ color: 'var(--c-text-dim)', fontSize: '.8em', marginTop: 6, lineHeight: 1.5 }}>
                {dedupeDescriptions[dedupeMode]}
              </div>
            </div>
            <div className="form-group">
              <label>连续失败自动删除阈值 (0=禁用)</label>
              <input type="number" min={0} max={100} value={autoDeleteFailedFetches} onChange={(e) => setAutoDeleteFailedFetches(Number(e.target.value))} />
            </div>
            <div className="form-group">
              <label>单订阅节点上限 (500~200000)</label>
              <input type="number" min={500} max={200000} step={1000} value={maxNodesPerSource} onChange={(e) => setMaxNodesPerSource(Number(e.target.value))} />
            </div>
            <div className="form-group">
              <label>批量导入总节点上限 (1000~500000)</label>
              <input type="number" min={1000} max={500000} step={1000} value={maxNodesPerBatch} onChange={(e) => setMaxNodesPerBatch(Number(e.target.value))} />
            </div>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: '.9em', marginBottom: 12 }}>
            <input type="checkbox" checked={truncateOverLimit} onChange={(e) => setTruncateOverLimit(e.target.checked)} />
            节点超限时自动保留前 N 个节点（关闭则整条订阅标记失败）
          </label>
          <button className="btn btn-primary" onClick={saveDedupe} disabled={saving}>保存</button>
        </div>

        {/* Reusable pool */}
        <div className="card">
          <div className="card-header">优质节点池规则</div>
          <div className="grid-3" style={{ marginBottom: 14 }}>
            <div className="form-group">
              <label>入池硬性最低速度 MB/s</label>
              <input type="number" step="0.1" value={poolAbsoluteMinSpeedMBps} onChange={(e) => setPoolAbsoluteMinSpeedMBps(Number(e.target.value))} />
            </div>
            <div className="form-group">
              <label>入池最低速度 MB/s</label>
              <input type="number" value={poolMinSpeedMBps} onChange={(e) => setPoolMinSpeedMBps(Number(e.target.value))} />
            </div>
            <div className="form-group">
              <label>高延迟阈值 ms</label>
              <input type="number" value={poolMaxLatencyMs} onChange={(e) => setPoolMaxLatencyMs(Number(e.target.value))} />
            </div>
            <div className="form-group">
              <label>连续综合不达标移除次数</label>
              <input type="number" value={poolAliveFailures} onChange={(e) => setPoolAliveFailures(Number(e.target.value))} />
            </div>
            <div className="form-group">
              <label>测速不达标参考次数</label>
              <input type="number" value={poolSpeedFailures} onChange={(e) => setPoolSpeedFailures(Number(e.target.value))} />
            </div>
            <div className="form-group">
              <label>高延迟参考次数</label>
              <input type="number" value={poolLatencyFailures} onChange={(e) => setPoolLatencyFailures(Number(e.target.value))} />
            </div>
            <div className="form-group">
              <label>优质池容量上限</label>
              <input type="number" min={100} max={5000} value={poolMaxSize} onChange={(e) => setPoolMaxSize(Number(e.target.value))} />
            </div>
          </div>
          <div style={{ color: 'var(--c-text-dim)', fontSize: '.78em', marginBottom: 12, lineHeight: 1.5 }}>
            说明：开启容错保护后，偶发单次测活失败不会立即删除优质节点（仅暂不导出并进入指数退避复检），高价值解锁节点会额外增加 1~2 次宽限次数。
          </div>
          <button className="btn btn-primary" onClick={saveReusablePool} disabled={saving}>保存</button>
        </div>

        {/* Export Template */}
        <div className="card">
          <div className="card-header">订阅导出格式</div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontWeight: 500 }}>
            <input
              type="checkbox"
              checked={smartClashTemplate}
              disabled={saving}
              onChange={(e) => saveExportSettings(e.target.checked)}
            />
            开启 Clash / Mihomo 智能分流策略组模板
          </label>
          <div style={{ color: 'var(--c-text-dim)', fontSize: '.8em', marginTop: 8, lineHeight: 1.5 }}>
            开启后，导出的 Clash YAML 会自动包含 <code>🚀 节点选择</code>、<code>♻️ 自动选择</code>、<code>⚡ 故障转移</code>、<code>🤖 OpenAI</code>、<code>🎬 流媒体</code>、按国家自动测速分组以及常见直连/分流规则；关闭则仅导出纯净的 <code>ProxyNest</code> 单一选单组。
          </div>
        </div>

        {/* General */}
        <div className="card">
          <div className="card-header">通用设置</div>
          <div className="form-group">
            <label>公开域名 (publicBaseUrl)</label>
            <input type="text" value={publicBaseUrl} onChange={(e) => setPublicBaseUrl(e.target.value)} placeholder="https://example.com" />
          </div>
          <div style={{ marginBottom: 14 }}>
            <label style={{ fontSize: '.85em', fontWeight: 500, color: 'var(--c-text-dim)', display: 'block', marginBottom: 8 }}>各类测试超时 (ms)</label>
            <div className="grid-3">
              <div className="form-group">
                <label>测活超时</label>
                <input type="number" value={aliveTimeoutMs} onChange={(e) => setAliveTimeoutMs(Number(e.target.value))} />
              </div>
              <div className="form-group">
                <label>测速超时</label>
                <input type="number" value={speedTimeoutMs} onChange={(e) => setSpeedTimeoutMs(Number(e.target.value))} />
              </div>
              <div className="form-group">
                <label>解锁超时</label>
                <input type="number" value={unlockTimeoutMs} onChange={(e) => setUnlockTimeoutMs(Number(e.target.value))} />
              </div>
            </div>
            <div style={{ color: 'var(--c-text-dim)', fontSize: '.78em', marginTop: 4, lineHeight: 1.5 }}>
              默认统一为 30000 毫秒；任务中心和接口默认值都会读取这里。
            </div>
          </div>
          <div style={{ marginBottom: 14 }}>
            <label style={{ fontSize: '.85em', fontWeight: 500, color: 'var(--c-text-dim)', display: 'block', marginBottom: 8 }}>流媒体与解锁测试链接</label>
            <div className="grid-2">
              <div className="form-group">
                <label>OpenAI / ChatGPT</label>
                <input type="text" value={openaiUnlockUrl} onChange={(e) => setOpenaiUnlockUrl(e.target.value)} placeholder="https://chatgpt.com/" />
              </div>
              <div className="form-group">
                <label>YouTube</label>
                <input type="text" value={youtubeUnlockUrl} onChange={(e) => setYoutubeUnlockUrl(e.target.value)} placeholder="https://www.youtube.com/premium" />
              </div>
              <div className="form-group">
                <label>Netflix</label>
                <input type="text" value={netflixUnlockUrl} onChange={(e) => setNetflixUnlockUrl(e.target.value)} placeholder="https://www.netflix.com/title/80018499" />
              </div>
              <div className="form-group">
                <label>Disney+</label>
                <input type="text" value={disneyUnlockUrl} onChange={(e) => setDisneyUnlockUrl(e.target.value)} placeholder="https://www.disneyplus.com/" />
              </div>
            </div>
            <div style={{ color: 'var(--c-text-dim)', fontSize: '.78em', marginTop: 4, lineHeight: 1.5 }}>
              默认 OpenAI 已改为 `chatgpt.com` 首页，更接近真实访问；如果你有更稳的测试页，也可以在这里自行替换。
            </div>
          </div>
          {settings?.mihomo && (
            <div className={settings.mihomo.exists ? 'alert alert-success' : 'alert alert-error'}>
              Mihomo：{settings.mihomo.configured ? settings.mihomo.bin : '未配置 MIHOMO_BIN'}
              {settings.mihomo.configured ? (settings.mihomo.exists ? '，文件存在' : '，文件不存在') : ''}
            </div>
          )}
          <div style={{ marginBottom: 14 }}>
            <label style={{ fontSize: '.85em', fontWeight: 500, color: 'var(--c-text-dim)', display: 'block', marginBottom: 6 }}>定时任务</label>
            <div style={{ display: 'grid', gap: 8 }}>
              {scheduleTasks.map((task) => (
                <div key={task.id} style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 120 }}>
                    <input type="checkbox" checked={task.enabled} onChange={(e) => updateScheduleTask(task.id, { enabled: e.target.checked })} />
                    {scheduleTaskLabels[task.type]}
                  </label>
                  <input type="text" value={task.cron} onChange={(e) => updateScheduleTask(task.id, { cron: e.target.value })}
                         placeholder="0 4 * * *" style={{ width: 150 }} disabled={!task.enabled} />
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <input type="checkbox" checked={Boolean(task.notifyTelegram)} onChange={(e) => updateScheduleTask(task.id, { notifyTelegram: e.target.checked })} />
                    Telegram
                  </label>
                </div>
              ))}
            </div>
          </div>
          <div style={{ marginBottom: 14 }}>
            <label>历史任务保留天数 (0=不自动清理)</label>
            <input type="number" min={0} value={runHistoryRetentionDays} onChange={(e) => setRunHistoryRetentionDays(Math.max(0, Number(e.target.value)))} style={{ width: 160, display: 'block', marginTop: 5 }} />
          </div>
          <div className="form-row" style={{ alignItems: 'flex-start' }}>
            <div className="form-group">
              <label>GeoIP 模式</label>
              <select value={geoipMode} onChange={(e) => setGeoipMode(e.target.value)}>
                <option value="local_with_api_fallback">本地优先，在线兜底</option>
                <option value="local_only">仅本地</option>
                <option value="api_only">仅在线</option>
              </select>
            </div>
            <div className="form-group">
              <label>GeoIP API URL</label>
              <input type="text" value={geoipApiUrl} onChange={(e) => setGeoipApiUrl(e.target.value)} />
              <div style={{ color: 'var(--c-text-dim)', fontSize: '.78em', marginTop: 4, lineHeight: 1.5 }}>
                可留空使用默认 api；也可填 https://ipwho.is/{'{ip}'} 等。GitHub 目录或规则集链接无效。
              </div>
            </div>
          </div>
          <div className="form-row" style={{ alignItems: 'flex-start' }}>
            <div className="form-group">
              <label>GeoIP 本地库下载地址</label>
              <input type="text" value={geoipDatabaseUrl} onChange={(e) => setGeoipDatabaseUrl(e.target.value)} />
              <div style={{ color: 'var(--c-text-dim)', fontSize: '.78em', marginTop: 4, lineHeight: 1.5 }}>
                默认 ip66 日更 MMDB；也可换成 DB-IP Lite 或 IPinfo Lite 的 MMDB 地址。
              </div>
            </div>
            <div className="form-group">
              <label>本地库定时更新 cron</label>
              <input type="text" value={geoipUpdateCron} onChange={(e) => setGeoipUpdateCron(e.target.value)} />
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
                <input type="checkbox" checked={geoipAutoUpdate} onChange={(e) => setGeoipAutoUpdate(e.target.checked)} />
                自动更新
              </label>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button className="btn btn-primary" style={{ marginTop: 4 }} onClick={saveGeneral} disabled={saving}>保存</button>
            <button className="btn btn-ghost" style={{ marginTop: 4 }} onClick={updateGeoip} disabled={updatingGeoip}>
              {updatingGeoip ? '更新中...' : '立即更新 GeoIP 本地库'}
            </button>
            {settings?.geoip.lastUpdatedAt && <span className="badge badge-success">已更新 {new Date(settings.geoip.lastUpdatedAt).toLocaleString('zh-CN')}</span>}
            {settings?.geoip.lastUpdateError && <span className="badge badge-danger" title={settings.geoip.lastUpdateError}>更新失败</span>}
          </div>
        </div>

        {/* GitHub Discovery */}
        <div className="card">
          <div className="card-header">GitHub 订阅发现</div>
          <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', marginBottom: 14 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input type="checkbox" checked={ghDiscoveryEnabled} onChange={(e) => setGhDiscoveryEnabled(e.target.checked)} />
              全量任务时自动搜索 GitHub 免费订阅
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input type="checkbox" checked={ghValidateCandidates} onChange={(e) => setGhValidateCandidates(e.target.checked)} />
              验证候选订阅
            </label>
          </div>
          <div className="form-group">
            <label>GitHub Token (可选，用于提高 API 限额)</label>
            <input type="password" value={githubToken} onChange={(e) => setGithubToken(e.target.value)}
                   placeholder={settings?.github.tokenSet ? '(已设置)' : 'ghp_xxx'} />
          </div>
          <div className="form-row">
            <div className="form-group">
              <label>API 基础地址</label>
              <input type="text" value={githubApiBaseUrl} onChange={(e) => setGithubApiBaseUrl(e.target.value)} />
            </div>
            <div className="form-group">
              <label>Raw 代理前缀</label>
              <input type="text" value={githubRawProxyPrefix} onChange={(e) => setGithubRawProxyPrefix(e.target.value)} placeholder="https://ghproxy.net/或留空" />
            </div>
          </div>
          <div className="grid-3" style={{ marginTop: 12, marginBottom: 14 }}>
            <div className="form-group">
              <label>搜索天数</label>
              <input type="number" value={ghSearchDays} onChange={(e) => setGhSearchDays(Number(e.target.value))} />
            </div>
            <div className="form-group">
              <label>最大仓库数</label>
              <input type="number" value={ghMaxRepos} onChange={(e) => setGhMaxRepos(Number(e.target.value))} />
            </div>
            <div className="form-group">
              <label>最大候选数</label>
              <input type="number" value={ghMaxCandidates} onChange={(e) => setGhMaxCandidates(Number(e.target.value))} />
            </div>
            <div className="form-group">
              <label>最大添加数</label>
              <input type="number" value={ghMaxAdditions} onChange={(e) => setGhMaxAdditions(Number(e.target.value))} />
            </div>
            <div className="form-group">
              <label>并发数</label>
              <input type="number" value={ghConcurrency} onChange={(e) => setGhConcurrency(Number(e.target.value))} />
            </div>
          </div>
          <div className="form-group">
            <label>搜索查询词 (每行一个)</label>
            <textarea value={ghQueries} onChange={(e) => setGhQueries(e.target.value)} rows={4}
                      placeholder="free clash subscription&#10;clash nodes&#10;免费 节点 订阅" />
          </div>
          <button className="btn btn-primary" onClick={saveGithub} disabled={saving}>保存 GitHub 设置</button>
        </div>

        {/* Telegram */}
        <div className="card">
          <div className="card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>Telegram 通知</span>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 400, fontSize: '.9em' }}>
              <input type="checkbox" checked={telegramEnabled} onChange={(e) => setTelegramEnabled(e.target.checked)} /> 启用
            </label>
          </div>
          <div className="form-row">
            <div className="form-group">
              <label>Bot Token</label>
              <input type="password" value={telegramBotToken} onChange={(e) => setTelegramBotToken(e.target.value)}
                     placeholder={settings?.telegram.botTokenSet ? '(已设置)' : '123456:token'} />
            </div>
            <div className="form-group">
              <label>Chat ID</label>
              <input type="text" value={telegramChatId} onChange={(e) => setTelegramChatId(e.target.value)} placeholder="123456" />
            </div>
            <div className="form-group">
              <label>API 反代地址</label>
              <input type="text" value={telegramApiBaseUrl} onChange={(e) => setTelegramApiBaseUrl(e.target.value)} placeholder="https://api.telegram.org" />
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
            <button className="btn btn-primary" onClick={saveTelegram} disabled={saving}>保存</button>
            <button className="btn btn-ghost" onClick={testTelegram} disabled={testingTg}>
              {testingTg ? '发送中...' : '发送测试通知'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
