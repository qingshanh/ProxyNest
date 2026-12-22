import React, { useEffect, useState } from 'react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import {
  Activity,
  Layers,
  LayoutDashboard,
  Link2,
  LogOut,
  Menu,
  Moon,
  Rss,
  Server,
  Settings,
  Share2,
  ShieldAlert,
  Star,
  Sun,
  User,
  X
} from 'lucide-react'
import { useAuth } from './auth'

const navItems = [
  { to: '/', label: '仪表盘', end: true, icon: LayoutDashboard },
  { to: '/subscriptions', label: '订阅管理', icon: Rss },
  { to: '/nodes', label: '节点池', icon: Server },
  { to: '/reusable-nodes', label: '优质节点池', icon: Star },
  { to: '/tasks', label: '任务中心', icon: Activity },
  { to: '/artifacts', label: '订阅输出', icon: Share2 },
  { to: '/shares', label: '订阅分发', icon: Link2 },
  { to: '/settings', label: '设置', icon: Settings }
]

export function Layout() {
  const { user, logout } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const [theme, setTheme] = useState(
    () => localStorage.getItem('proxynest_theme') || localStorage.getItem('bestsub_theme') || 'light'
  )
  const [sidebarOpen, setSidebarOpen] = useState(false)

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('proxynest_theme', theme)
  }, [theme])

  useEffect(() => {
    setSidebarOpen(false)
    window.scrollTo({ top: 0, behavior: 'auto' })
  }, [location.pathname])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSidebarOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const handleLogout = async () => {
    await logout()
    navigate('/login')
  }

  const currentNav = navItems.find((item) =>
    item.end ? location.pathname === item.to : location.pathname.startsWith(item.to)
  )

  return (
    <div style={{ display: 'flex', minHeight: '100vh' }}>
      {/* Mobile topbar (fixed opaque bar preventing overlap with page titles) */}
      <header className="mobile-topbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={() => setSidebarOpen(true)}
            aria-label="打开导航菜单"
          >
            <Menu size={18} />
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <div style={{
              width: 26, height: 26, borderRadius: 7,
              background: 'linear-gradient(135deg, var(--c-primary), var(--c-primary-hover))',
              display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0
            }}>
              <Layers size={14} color="#fff" />
            </div>
            <span style={{ fontWeight: 700, fontSize: '.98em', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {currentNav?.label || 'ProxyNest'}
            </span>
          </div>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          aria-label="切换主题"
        >
          {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
        </button>
      </header>

      {/* Mobile overlay */}
      {sidebarOpen && (
        <div
          onClick={() => setSidebarOpen(false)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'var(--c-overlay)',
            zIndex: 90,
            backdropFilter: 'blur(2px)'
          }}
        />
      )}

      {/* Sidebar */}
      <aside className={`app-sidebar ${sidebarOpen ? 'open' : ''}`}>
        <div style={{ padding: '18px 18px 10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{
              width: 36, height: 36, borderRadius: 10,
              background: 'linear-gradient(135deg, var(--c-primary), var(--c-primary-hover))',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              boxShadow: '0 2px 10px rgba(79,110,247,.3)'
            }}>
              <Layers size={18} color="#fff" />
            </div>
            <div>
              <div style={{ fontWeight: 700, fontSize: '1.12em', lineHeight: 1.2 }}>ProxyNest</div>
              <div style={{ fontSize: '.72em', color: 'var(--c-text-dim)' }}>智能节点聚合面板</div>
            </div>
          </div>
          {sidebarOpen && (
            <button
              type="button"
              className="btn btn-ghost btn-icon mobile-only"
              onClick={() => setSidebarOpen(false)}
              aria-label="关闭菜单"
            >
              <X size={16} />
            </button>
          )}
        </div>

        <div style={{
          margin: '12px 16px 6px', fontSize: '.7em', fontWeight: 600,
          color: 'var(--c-text-dim)', textTransform: 'uppercase', letterSpacing: '1px'
        }}>
          导航菜单
        </div>

        <nav aria-label="主导航" style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 2, padding: '0 10px' }}>
          {navItems.map((item) => {
            const IconComp = item.icon
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) => (isActive ? 'nav-link active' : 'nav-link')}
                onClick={() => setSidebarOpen(false)}
              >
                <IconComp size={17} />
                <span>{item.label}</span>
              </NavLink>
            )
          })}
        </nav>

        <div style={{ padding: '12px', borderTop: '1px solid var(--c-border)', display: 'flex', flexDirection: 'column', gap: 6 }}>
          {user && (
            <button
              type="button"
              className="sidebar-btn"
              onClick={() => navigate('/settings')}
              title="查看账号与安全设置"
              style={{
                justifyContent: 'space-between',
                background: user.defaultPasswordWarning ? 'rgba(245,158,11,.12)' : 'var(--c-surface-muted)',
                border: user.defaultPasswordWarning ? '1px solid rgba(245,158,11,.4)' : '1px solid var(--c-border)',
                color: 'var(--c-text)'
              }}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                <User size={14} style={{ flexShrink: 0, color: user.defaultPasswordWarning ? 'var(--c-warning)' : 'var(--c-primary)' }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 500 }}>
                  {user.username}
                </span>
              </span>
              {user.defaultPasswordWarning && (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: '.72em', color: 'var(--c-warning)', fontWeight: 600, flexShrink: 0 }}>
                  <ShieldAlert size={13} />
                  弱密码
                </span>
              )}
            </button>
          )}
          <button
            type="button"
            className="sidebar-btn"
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          >
            {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            {theme === 'dark' ? '亮色模式' : '暗色模式'}
          </button>
          <button
            type="button"
            className="sidebar-btn"
            onClick={handleLogout}
          >
            <LogOut size={16} />
            退出登录
          </button>
        </div>
      </aside>

      <style>{`
        .nav-link {
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 9px 14px;
          border-radius: 8px;
          color: var(--c-text-dim);
          font-size: .9em;
          font-weight: 450;
          transition: all .15s;
          position: relative;
        }
        .nav-link:hover { color: var(--c-text); background: var(--c-nav-hover); }
        .nav-link.active {
          color: var(--c-primary);
          background: var(--c-primary-light);
          font-weight: 600;
        }
        .nav-link.active::before {
          content: '';
          position: absolute;
          left: -2px;
          top: 50%;
          transform: translateY(-50%);
          width: 3px;
          height: 20px;
          background: var(--c-primary);
          border-radius: 2px;
        }
        .sidebar-btn {
          display: flex;
          align-items: center;
          gap: 8px;
          width: 100%;
          padding: 8px 12px;
          border-radius: 6px;
          border: none;
          background: transparent;
          color: var(--c-text-dim);
          font-size: .85em;
          transition: all .15s;
        }
        .sidebar-btn:hover { background: var(--c-nav-hover); color: var(--c-text); }
      `}</style>

      <main className="app-main">
        <Outlet />
      </main>
    </div>
  )
}
