import React, { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Eye, EyeOff, Layers, Lock, LogIn, User } from 'lucide-react'
import { useAuth } from '../auth'

export function LoginPage() {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [loading, setLoading] = useState(false)
  const { login, error } = useAuth()
  const navigate = useNavigate()

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!username.trim() || !password) return
    setLoading(true)
    try {
      await login(username.trim(), password)
      navigate('/')
    } catch {
      // error is set by auth context
    } finally {
      setLoading(false)
    }
  }

  return (
    <div style={{
      display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh',
      background: 'var(--c-bg)', position: 'relative', overflow: 'hidden'
    }}>
      {/* Background decoration */}
      <div style={{
        position: 'absolute', top: '-20%', right: '-10%',
        width: '500px', height: '500px', borderRadius: '50%',
        background: 'radial-gradient(circle, var(--c-primary-light) 0%, transparent 70%)',
        pointerEvents: 'none'
      }} />
      <div style={{
        position: 'absolute', bottom: '-15%', left: '-5%',
        width: '400px', height: '400px', borderRadius: '50%',
        background: 'radial-gradient(circle, rgba(16,185,129,.06) 0%, transparent 70%)',
        pointerEvents: 'none'
      }} />

      <div style={{
        width: '100%', maxWidth: 410, position: 'relative', zIndex: 1, padding: '0 16px'
      }}>
        {/* Logo */}
        <div style={{ textAlign: 'center', marginBottom: 28 }}>
          <div style={{
            width: 56, height: 56, borderRadius: 14, margin: '0 auto 16px',
            background: 'linear-gradient(135deg, var(--c-primary), var(--c-primary-hover))',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            boxShadow: '0 4px 20px rgba(79,110,247,.35)'
          }}>
            <Layers size={28} color="#fff" />
          </div>
          <h1 style={{ fontSize: '1.6em', fontWeight: 700, marginBottom: 4 }}>ProxyNest</h1>
          <p style={{ color: 'var(--c-text-dim)', fontSize: '.9em' }}>智能节点聚合与订阅分发面板</p>
        </div>

        {/* Login card */}
        <div className="login-card" style={{
          background: 'var(--c-surface)', border: '1px solid var(--c-border)',
          borderRadius: 14, padding: '28px 30px', boxShadow: '0 10px 40px rgba(0,0,0,.06)'
        }}>
          <style>{`@media (max-width: 768px) { .login-card { padding: 20px 18px !important; } }`}</style>
          <form onSubmit={handleSubmit} autoComplete="on">
            {error && (
              <div className="alert alert-error" style={{ marginBottom: 18 }}>{error}</div>
            )}
            <div className="form-group">
              <label htmlFor="login-username">管理员账号</label>
              <div style={{ position: 'relative' }}>
                <User
                  size={16}
                  style={{
                    position: 'absolute',
                    left: 12,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: 'var(--c-text-dim)',
                    pointerEvents: 'none'
                  }}
                />
                <input
                  id="login-username"
                  name="username"
                  type="text"
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="请输入用户名（默认 admin）"
                  autoFocus
                  style={{ width: '100%', paddingLeft: 38 }}
                />
              </div>
            </div>
            <div className="form-group">
              <label htmlFor="login-password">管理员密码</label>
              <div style={{ position: 'relative' }}>
                <Lock
                  size={16}
                  style={{
                    position: 'absolute',
                    left: 12,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: 'var(--c-text-dim)',
                    pointerEvents: 'none'
                  }}
                />
                <input
                  id="login-password"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="请输入密码"
                  style={{ width: '100%', paddingLeft: 38, paddingRight: 40 }}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? '隐藏密码' : '显示密码'}
                  style={{
                    position: 'absolute',
                    right: 8,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--c-text-dim)',
                    cursor: 'pointer',
                    padding: 4,
                    display: 'flex',
                    alignItems: 'center'
                  }}
                >
                  {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={loading || !username.trim() || !password}
              style={{ width: '100%', justifyContent: 'center', padding: '12px', marginTop: 6 }}
            >
              {loading ? '登录中...' : (
                <>
                  <LogIn size={16} />
                  登录面板
                </>
              )}
            </button>
          </form>
        </div>
      </div>
    </div>
  )
}
