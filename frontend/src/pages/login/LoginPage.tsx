/**
 * 登录页（P0-1-30）
 *
 * 依据：`docs/03-前端设计.md` §二（`/login` = 登录**含首登改密**，公开路由）、
 *      `design/login.html` 的构成（左"识别板" + 右"操作板"的非对称两栏，两态同屏可切）、
 *      `02` §4.1 的四端点与首登强制改密注记。
 *
 * ## 一条链路的两个态，为什么放在同一页
 *
 * 首登用户的处境是"我有会话、但除改密外所有 API 都 403"（后端闸门
 * `installPasswordChangeGate`）。把它做成**独立页面**会带来两个问题：
 * ① 用户从登录页被"扔"到另一个页面，会以为是两个功能；
 * ② 那个页面在"没有会话"时的表现（还能填吗？会不会弄丢输入？）需要额外定义。
 * 放在同一页、用 `?view=` 表达两态，则"当前在哪一步"是地址栏里可见、可刷新、可分享的。
 *
 * ## 识别板构成：几何卡通角色小队
 *
 * 左侧主视觉采用「几何卡通角色小队」SVG 互动舞台（视线随鼠标/打字跟随，输密码时转头回避，
 * 点击显隐密码小眼睛时偷看）。环境 / 端口 / 依赖读数属内部运维信息，不在登录页对外展示；
 * `/health` 正常返回时只在右下角页脚补一个版本号。
 */

import { Alert, Button } from 'antd'
import type { AuthUser } from '@doubulea/shared'
import { Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { useState } from 'react'

import { useCurrentUser, useLogout } from '../../api/auth.js'
import { useHealth } from '../../api/health.js'
import { useFeedback } from '../../app/feedback.js'
import { useT } from '../../app/i18n.js'
import { HOME_PATH, loginPath, safeRedirectTarget, type LoginView } from '../../app/paths.js'
import { ChangePasswordForm } from './ChangePasswordForm.js'
import { LoginCharacterSquad, type SquadFocusField } from './LoginCharacterSquad.js'
import { LoginForm } from './LoginForm.js'

export function LoginPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()
  const location = useLocation()
  const feedback = useFeedback()
  const health = useHealth()
  const { t } = useT()
  const { data: user, isPending } = useCurrentUser()
  const logout = useLogout()

  const view: LoginView = searchParams.get('view') === 'password' ? 'password' : 'login'
  /** 首登强制改密态仅在登录/会话真实返回 `mustChangePassword` 时激活，日常登录页不暴露入口 */
  const mustChangePassword = user?.mustChangePassword === true

  /**
   * 登录成功时把"刚用过的那个密码"留在内存里，供首登改密当 `oldPassword`。
   * 刷新 / 换标签页就没了 —— 那时表单会退回"要求输入当前密码"，属预期。
   */
  const [knownOldPassword, setKnownOldPassword] = useState<string | null>(null)
  const [focusField, setFocusField] = useState<SquadFocusField>('none')
  const [passwordVisible, setPasswordVisible] = useState(false)
  const [usernameLength, setUsernameLength] = useState(0)
  const [errorTick, setErrorTick] = useState(0)

  const goToView = (next: LoginView) => {
    setFocusField('none')
    setPasswordVisible(false)
    setSearchParams(next === 'login' ? {} : { view: 'password' }, { replace: true, state: location.state })
  }

  const handleBackToLogin = () => {
    setKnownOldPassword(null)
    setFocusField('none')
    setPasswordVisible(false)
    logout.mutate(undefined, {
      onSettled: () => {
        goToView('login')
      },
    })
  }

  const handleAuthenticated = (authenticated: AuthUser, password: string) => {
    if (authenticated.mustChangePassword) {
      setKnownOldPassword(password)
      feedback.ok(t('login.initialPasswordOk'))
      goToView('password')
      return
    }
    feedback.ok(t('login.welcomeBack', { name: authenticated.nickname ?? authenticated.username }))
    navigate(safeRedirectTarget(location, HOME_PATH, authenticated.id), { replace: true })
  }

  const handlePasswordChanged = (updatedUser: AuthUser) => {
    setKnownOldPassword(null)
    feedback.ok(t('login.passwordUpdated'))
    navigate(safeRedirectTarget(location, HOME_PATH, updatedUser.id), { replace: true })
  }

  const bumpError = () => {
    setErrorTick((prev) => prev + 1)
  }

  // ⚠️ `isPending` 不收窄 `data`（它是 `AuthUser | null | undefined`）⇒ 判断必须**先把
  //    `undefined` 排除**，否则「还没问到」会被当成"有会话"、`user.mustChangePassword` 直接抛。
  if (!isPending && user != null) {
    // 已登录且不缺改密 ⇒ 登录页没有存在的理由（也避免"登录后按后退又回到登录页"）
    if (!user.mustChangePassword) {
      return <Navigate to={safeRedirectTarget(location, HOME_PATH, user.id)} replace />
    }
    // 首登未改密 ⇒ 无论从哪进来都停在改密态（与后端闸门 `installPasswordChangeGate` 同一判据）
    if (view !== 'password') return <Navigate to={loginPath('password')} replace state={location.state} />
  } else if (!isPending && view === 'password') {
    // 改密态必须有会话：没有就直接给登录态（否则用户填完只会拿到 401）
    return <Navigate to={loginPath()} replace state={location.state} />
  }

  return (
    <div className="auth">
      {/* 左：识别板（品牌标识 + 几何卡通角色互动舞台） */}
      <section className="auth__ident reveal is-in">
        <div className="row">
          <span className="rail__mark" aria-hidden="true">
            A
          </span>
          <div>
            <p style={{ fontFamily: 'var(--font-display)', fontWeight: 800, letterSpacing: '-0.03em' }}>
              doubuleA
            </p>
          </div>
        </div>

        <LoginCharacterSquad
          focusField={focusField}
          passwordVisible={passwordVisible}
          usernameLength={usernameLength}
          errorTick={errorTick}
        />
      </section>

      {/* 右：操作板。日常只展示登录表单；仅当服务端返回 mustChangePassword 时切入首登改密 */}
      <main className="auth__panel" aria-label={t('login.formAria')}>
        <div className="auth__form stack">
          <div className="row">
            <h2 style={{ fontSize: 'var(--fs-lg)' }}>
              {mustChangePassword ? t('login.tabPassword') : t('login.title')}
            </h2>
          </div>

          {!mustChangePassword ? (
            <LoginForm
              onAuthenticated={handleAuthenticated}
              onFocusFieldChange={setFocusField}
              onPasswordVisibleChange={setPasswordVisible}
              onUsernameLengthChange={setUsernameLength}
              onAuthError={bumpError}
            />
          ) : (
            <div className="stack stack--tight">
              <Alert
                type="info"
                showIcon
                message={
                  knownOldPassword === null ? t('login.alertNeedOld') : t('login.alertInitial')
                }
              />
              <ChangePasswordForm
                knownOldPassword={knownOldPassword}
                submitLabel={t('login.submitAndEnter')}
                onSuccess={handlePasswordChanged}
                onFocusFieldChange={setFocusField}
                onPasswordVisibleChange={setPasswordVisible}
                onAuthError={bumpError}
              />
              <div className="row">
                <Button
                  type="link"
                  size="small"
                  loading={logout.isPending}
                  onClick={handleBackToLogin}
                  style={{ padding: 0 }}
                >
                  {t('login.backToLogin')}
                </Button>
              </div>
            </div>
          )}
        </div>

        <div className="auth__foot">
          <p className="kicker">
            {t('login.foot')}
            {health.data !== undefined && ` · v${health.data.version}`}
          </p>
        </div>
      </main>
    </div>
  )
}
