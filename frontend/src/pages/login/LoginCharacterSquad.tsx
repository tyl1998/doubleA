/**
 * 登录页左侧「几何卡通角色小队」交互舞台
 *
 * 交互编排：
 * - 常规 / 鼠标移动：四名几何角色（高挑靛蓝柱、石墨熊猫胶囊、暖珊圆顶、金琥珀圆柱）
 *   以 2.5D 视差（身体绕底边轻倾 + 面部平移 + 瞳孔跟随）朝向光标，并带自然错峰眨眼；
 * - 聚焦用户名输入：随打字长度从左向右轻扫表单，神态专注微笑；
 * - 聚焦密码框（密文态）：全员同步向左转头回避，前排圆顶闭眼「> <」、圆柱吹口哨；
 * - 点击密码「小眼睛」显式查看明文：其余三名继续回避，后排石墨熊猫挑眉斜眼偷看；
 * - 登录 / 改密报错：短暂惊讶摇头反馈，随后恢复跟随。
 *
 * 配色完全派生自 `tokens.css` 语义令牌（无硬编码色值），自动适配暖纸、浅雾松绿、暗色三套主题，
 * 并遵循 `prefers-reduced-motion: reduce` 无障碍降级。
 */

import { useEffect, useRef, useState } from 'react'

import { useT } from '../../app/i18n.js'

export type SquadFocusField = 'none' | 'username' | 'password'

export interface LoginCharacterSquadProps {
  focusField: SquadFocusField
  /** 当前是否有密码框处于明文可见态 */
  passwordVisible: boolean
  /** 用户名当前字符数（用于打字时视线轻扫） */
  usernameLength: number
  /** 每次登录或改密失败递增，触发短暂惊讶反馈 */
  errorTick: number
}

type SquadMode = 'idle' | 'username' | 'password-hidden' | 'password-peek' | 'error'

type CharacterId = 'tall' | 'panda' | 'dome' | 'cylinder'

interface Point {
  x: number
  y: number
}

interface CharacterPose {
  skewDeg: number
  faceX: number
  faceY: number
  pupilX: number
  pupilY: number
}

const VIEWBOX_WIDTH = 460
const VIEWBOX_HEIGHT = 320

const CHARACTER_ANCHORS: Readonly<
  Record<
    CharacterId,
    {
      cx: number
      cy: number
      maxSkew: number
      maxFaceX: number
      maxFaceY: number
      maxPupil: number
    }
  >
> = {
  tall: { cx: 165, cy: 96, maxSkew: 5.2, maxFaceX: 8.5, maxFaceY: 4.5, maxPupil: 4.1 },
  panda: { cx: 271, cy: 132, maxSkew: 4.8, maxFaceX: 8, maxFaceY: 4.5, maxPupil: 4.6 },
  dome: { cx: 134, cy: 218, maxSkew: 5.5, maxFaceX: 9.5, maxFaceY: 4.5, maxPupil: 3.6 },
  cylinder: { cx: 336, cy: 198, maxSkew: 5, maxFaceX: 8, maxFaceY: 4.2, maxPupil: 3.4 },
}

const DEFAULT_TARGET: Point = { x: 430, y: 156 }
const AWAY_TARGET: Point = { x: -240, y: 72 }
const PEEK_TARGET: Point = { x: 640, y: 176 }
const ERROR_TARGET: Point = { x: 560, y: 184 }

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function computePose(id: CharacterId, target: Point, reducedMotion: boolean): CharacterPose {
  const cfg = CHARACTER_ANCHORS[id]
  const dx = target.x - cfg.cx
  const dy = target.y - cfg.cy
  const dist = Math.hypot(dx, dy)
  const ux = dist < 1 ? 0 : dx / dist
  const uy = dist < 1 ? 0 : dy / dist
  const intensity = Math.min(1, dist / 170)

  // 注意 SVG / CSS skewX 正角会让底边固定在 y=286 时顶部向左偏（y < 286 ⇒ y - oy < 0），
  // 因此朝右看（dx > 0）取负角度，朝左转头回避（dx < 0）取正角度。
  const skewDeg = reducedMotion ? 0 : clamp((-dx / 340) * cfg.maxSkew, -cfg.maxSkew, cfg.maxSkew)

  return {
    skewDeg,
    faceX: reducedMotion ? ux * 3 * intensity : ux * cfg.maxFaceX * intensity,
    faceY: reducedMotion ? uy * 1.5 * intensity : uy * cfg.maxFaceY * intensity,
    pupilX: ux * cfg.maxPupil * intensity,
    pupilY: uy * cfg.maxPupil * intensity,
  }
}

export function LoginCharacterSquad({
  focusField,
  passwordVisible,
  usernameLength,
  errorTick,
}: LoginCharacterSquadProps) {
  const { t } = useT()
  const svgRef = useRef<SVGSVGElement | null>(null)

  const [pointerTarget, setPointerTarget] = useState<Point>(DEFAULT_TARGET)
  const [gazeSource, setGazeSource] = useState<'pointer' | 'typing'>('typing')
  const [reducedMotion, setReducedMotion] = useState(false)
  const [blinking, setBlinking] = useState<Readonly<Record<CharacterId, boolean>>>({
    tall: false,
    panda: false,
    dome: false,
    cylinder: false,
  })
  const [errorActive, setErrorActive] = useState(false)

  // 无障碍：跟随系统 prefers-reduced-motion
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const sync = () => setReducedMotion(media.matches)
    sync()
    media.addEventListener('change', sync)
    return () => media.removeEventListener('change', sync)
  }, [])

  // 用户名输入变化时，让角色视线优先跟随打字进度
  useEffect(() => {
    if (focusField === 'username') {
      setGazeSource('typing')
    }
  }, [focusField, usernameLength])

  // 登录 / 改密失败时触发 1.4s 惊讶摇头反馈
  useEffect(() => {
    if (errorTick <= 0) return
    setErrorActive(true)
    const timer = window.setTimeout(() => setErrorActive(false), 1400)
    return () => window.clearTimeout(timer)
  }, [errorTick])

  // 全局指针跟踪（rAF 节流）
  useEffect(() => {
    if (reducedMotion) return
    let rafId: number | null = null
    let latestX = 0
    let latestY = 0
    let lastX: number | null = null
    let lastY: number | null = null

    const flush = () => {
      rafId = null
      const svg = svgRef.current
      if (svg === null) return
      const rect = svg.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const x = ((latestX - rect.left) / rect.width) * VIEWBOX_WIDTH
      const y = ((latestY - rect.top) / rect.height) * VIEWBOX_HEIGHT
      setPointerTarget({ x, y })
      setGazeSource('pointer')
    }

    const handlePointerMove = (event: PointerEvent) => {
      if (lastX !== null && lastY !== null && Math.hypot(event.clientX - lastX, event.clientY - lastY) < 2) {
        return
      }
      lastX = event.clientX
      lastY = event.clientY
      latestX = event.clientX
      latestY = event.clientY
      if (rafId === null) {
        rafId = window.requestAnimationFrame(flush)
      }
    }

    window.addEventListener('pointermove', handlePointerMove, { passive: true })
    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      if (rafId !== null) window.cancelAnimationFrame(rafId)
    }
  }, [reducedMotion])

  // 自然错峰眨眼
  useEffect(() => {
    if (reducedMotion) return
    const ids: readonly CharacterId[] = ['tall', 'panda', 'dome', 'cylinder']
    let blinkTimer: number | undefined
    let openTimer: number | undefined

    const scheduleNext = () => {
      const delay = 2800 + Math.random() * 2400
      blinkTimer = window.setTimeout(() => {
        const first = ids[Math.floor(Math.random() * ids.length)] ?? 'tall'
        const second = Math.random() < 0.35 ? ids[Math.floor(Math.random() * ids.length)] : undefined
        setBlinking((prev) => ({
          ...prev,
          [first]: true,
          ...(second !== undefined ? { [second]: true } : {}),
        }))
        openTimer = window.setTimeout(() => {
          setBlinking({ tall: false, panda: false, dome: false, cylinder: false })
          scheduleNext()
        }, 150)
      }, delay)
    }

    scheduleNext()
    return () => {
      if (blinkTimer !== undefined) window.clearTimeout(blinkTimer)
      if (openTimer !== undefined) window.clearTimeout(openTimer)
    }
  }, [reducedMotion])

  const mode: SquadMode = errorActive
    ? 'error'
    : passwordVisible && focusField !== 'username'
      ? 'password-peek'
      : focusField === 'password'
        ? 'password-hidden'
        : focusField === 'username'
          ? 'username'
          : 'idle'

  const typingTarget: Point = {
    x: 500 + Math.min(usernameLength, 24) * 7,
    y: 146,
  }

  const activeTarget: Point =
    mode === 'error'
      ? ERROR_TARGET
      : mode === 'password-hidden' || mode === 'password-peek'
        ? AWAY_TARGET
        : mode === 'username' && gazeSource === 'typing'
          ? typingTarget
          : pointerTarget

  const tallPose = computePose('tall', activeTarget, reducedMotion)
  const domePose = computePose('dome', activeTarget, reducedMotion)
  const cylinderPose = computePose('cylinder', activeTarget, reducedMotion)

  // 偷看态：石墨熊猫身体仍假装向左微倾回避，但面部与瞳孔斜向右侧密码框偷瞄
  const pandaPose: CharacterPose =
    mode === 'password-peek'
      ? (() => {
          const peek = computePose('panda', PEEK_TARGET, reducedMotion)
          return {
            skewDeg: reducedMotion ? 0 : 2.8,
            faceX: reducedMotion ? 2 : 4.2,
            faceY: peek.faceY * 0.6,
            pupilX: peek.pupilX,
            pupilY: peek.pupilY,
          }
        })()
      : computePose('panda', activeTarget, reducedMotion)

  const isLookingAway = mode === 'password-hidden' || mode === 'password-peek'
  const isPeeking = mode === 'password-peek'
  const isError = mode === 'error'
  const isUsername = mode === 'username'

  return (
    <div
      className={`login-squad${isError && !reducedMotion ? ' login-squad--shake' : ''}`}
      data-mode={mode}
    >
      <svg
        ref={svgRef}
        className="login-squad__svg"
        viewBox={`0 0 ${VIEWBOX_WIDTH} ${VIEWBOX_HEIGHT}`}
        role="img"
        aria-label={t('login.squadAria')}
      >
        {/* 地面投影与蓝图基准刻度线 */}
        <ellipse cx="222" cy="288" rx="182" ry="7" className="login-squad__shadow" />
        <line x1="30" y1="286" x2="430" y2="286" className="login-squad__baseline" />
        <line x1="42" y1="281" x2="42" y2="291" className="login-squad__tick" />
        <line x1="418" y1="281" x2="418" y2="291" className="login-squad__tick" />

        {/* ① 后排左：高挑靛蓝方柱 */}
        <g
          className="login-squad__actor"
          style={{
            transformOrigin: '165px 286px',
            transform: `skewX(${tallPose.skewDeg.toFixed(2)}deg)`,
          }}
        >
          <path
            d="M 114 286 L 114 58 A 16 16 0 0 1 130 42 L 200 42 A 16 16 0 0 1 216 58 L 216 286 Z"
            className="login-squad__body login-squad__body--indigo"
          />
          <line x1="128" y1="54" x2="128" y2="270" className="login-squad__highlight" />

          <g
            className="login-squad__face"
            style={{
              transform: `translate(${tallPose.faceX.toFixed(2)}px, ${tallPose.faceY.toFixed(2)}px)`,
            }}
          >
            {/* 双眼 */}
            <g
              className={`login-squad__eyes${blinking.tall ? ' is-blinking' : ''}`}
              style={{ transformOrigin: '165px 92px' }}
            >
              <circle cx="146" cy="92" r="9" className="login-squad__sclera" />
              <circle cx="184" cy="92" r="9" className="login-squad__sclera" />
              <g
                className="login-squad__pupils"
                style={{
                  transform: `translate(${tallPose.pupilX.toFixed(2)}px, ${tallPose.pupilY.toFixed(2)}px)`,
                }}
              >
                <circle cx="146" cy="92" r="4.3" className="login-squad__pupil" />
                <circle cx="144.6" cy="90.5" r="1.4" className="login-squad__glint" />
                <circle cx="184" cy="92" r="4.3" className="login-squad__pupil" />
                <circle cx="182.6" cy="90.5" r="1.4" className="login-squad__glint" />
              </g>
            </g>

            {/* 嘴型 */}
            {isError ? (
              <circle cx="165" cy="121" r="4.5" className="login-squad__mouth-light" />
            ) : isLookingAway ? (
              <path d="M 157 120 L 170 120" className="login-squad__mouth-light" />
            ) : isUsername ? (
              <path d="M 152 118 Q 165 130 178 118" className="login-squad__mouth-light" />
            ) : (
              <path d="M 155 119 Q 165 126 175 119" className="login-squad__mouth-light" />
            )}
          </g>
        </g>

        {/* ② 后排右：石墨几何熊猫胶囊（偷看担当） */}
        <g
          className="login-squad__actor"
          style={{
            transformOrigin: '271px 286px',
            transform: `skewX(${pandaPose.skewDeg.toFixed(2)}deg)`,
          }}
        >
          {/* 几何熊猫双耳 */}
          <rect x="227" y="68" width="22" height="22" rx="7" className="login-squad__body login-squad__body--charcoal" />
          <rect x="293" y="68" width="22" height="22" rx="7" className="login-squad__body login-squad__body--charcoal" />
          {/* 躯干 */}
          <path
            d="M 224 286 L 224 104 A 24 24 0 0 1 248 80 L 294 80 A 24 24 0 0 1 318 104 L 318 286 Z"
            className="login-squad__body login-squad__body--charcoal"
          />
          {/* 胸口几何铭牌暗纹 */}
          <rect x="252" y="182" width="38" height="14" rx="4" className="login-squad__chest-tag" />

          <g
            className="login-squad__face"
            style={{
              transform: `translate(${pandaPose.faceX.toFixed(2)}px, ${pandaPose.faceY.toFixed(2)}px)`,
            }}
          >
            {/* 眉毛：偷看时右眉挑起 */}
            <line
              x1="243"
              y1={isError ? '115' : '113'}
              x2="261"
              y2={isError ? '112' : isPeeking ? '115' : '113'}
              className="login-squad__brow-light"
            />
            <line
              x1="281"
              y1={isPeeking ? '109' : isError ? '112' : '113'}
              x2="299"
              y2={isPeeking ? '106' : isError ? '115' : '113'}
              className="login-squad__brow-light"
            />

            {/* 双眼 */}
            <g
              className={`login-squad__eyes${blinking.panda && !isPeeking ? ' is-blinking' : ''}`}
              style={{ transformOrigin: '271px 131px' }}
            >
              <circle cx="253" cy="131" r="9.8" className="login-squad__sclera" />
              <circle cx="289" cy="131" r="9.8" className="login-squad__sclera" />
              <g
                className="login-squad__pupils"
                style={{
                  transform: `translate(${pandaPose.pupilX.toFixed(2)}px, ${pandaPose.pupilY.toFixed(2)}px)`,
                }}
              >
                <circle cx="253" cy="131" r="4.7" className="login-squad__pupil" />
                <circle cx="251.4" cy="129.4" r="1.5" className="login-squad__glint" />
                <circle cx="289" cy="131" r="4.7" className="login-squad__pupil" />
                <circle cx="287.4" cy="129.4" r="1.5" className="login-squad__glint" />
              </g>
            </g>

            {/* 嘴型 */}
            {isError ? (
              <circle cx="271" cy="158" r="4" className="login-squad__mouth-light" />
            ) : isPeeking ? (
              <path d="M 263 157 Q 272 161 280 153" className="login-squad__mouth-light" />
            ) : isLookingAway ? (
              <circle cx="265" cy="157" r="2.8" className="login-squad__mouth-dot-light" />
            ) : isUsername ? (
              <path d="M 261 155 Q 271 164 281 155" className="login-squad__mouth-light" />
            ) : (
              <path d="M 263 156 Q 271 161 279 156" className="login-squad__mouth-light" />
            )}
          </g>
        </g>

        {/* ③ 前排左：暖珊圆顶（输密码时紧闭双眼「> <」） */}
        <g
          className="login-squad__actor"
          style={{
            transformOrigin: '134px 286px',
            transform: `skewX(${domePose.skewDeg.toFixed(2)}deg)`,
          }}
        >
          <path
            d="M 48 286 C 48 196 86 164 134 164 C 182 164 220 196 220 286 Z"
            className="login-squad__body login-squad__body--warm"
          />

          <g
            className="login-squad__face"
            style={{
              transform: `translate(${domePose.faceX.toFixed(2)}px, ${domePose.faceY.toFixed(2)}px)`,
            }}
          >
            <circle cx="96" cy="227" r="5.5" className="login-squad__blush" />
            <circle cx="172" cy="227" r="5.5" className="login-squad__blush" />

            {isLookingAway ? (
              <g className="login-squad__wink">
                <path d="M 106 208 L 117 214 L 106 220" className="login-squad__mouth-dark" />
                <path d="M 162 208 L 151 214 L 162 220" className="login-squad__mouth-dark" />
              </g>
            ) : (
              <g
                className={`login-squad__eyes${blinking.dome ? ' is-blinking' : ''}`}
                style={{ transformOrigin: '134px 214px' }}
              >
                <circle cx="113" cy="214" r="8" className="login-squad__sclera" />
                <circle cx="155" cy="214" r="8" className="login-squad__sclera" />
                <g
                  className="login-squad__pupils"
                  style={{
                    transform: `translate(${domePose.pupilX.toFixed(2)}px, ${domePose.pupilY.toFixed(2)}px)`,
                  }}
                >
                  <circle cx="113" cy="214" r="3.9" className="login-squad__pupil" />
                  <circle cx="111.7" cy="212.6" r="1.3" className="login-squad__glint" />
                  <circle cx="155" cy="214" r="3.9" className="login-squad__pupil" />
                  <circle cx="153.7" cy="212.6" r="1.3" className="login-squad__glint" />
                </g>
              </g>
            )}

            {isError ? (
              <path d="M 125 243 Q 134 235 143 243" className="login-squad__mouth-dark" />
            ) : isLookingAway ? (
              <path d="M 124 238 Q 129 243 134 238 Q 139 243 144 238" className="login-squad__mouth-dark" />
            ) : isUsername ? (
              <path d="M 120 235 Q 134 248 148 235" className="login-squad__mouth-dark" />
            ) : (
              <path d="M 123 236 Q 134 245 145 236" className="login-squad__mouth-dark" />
            )}
          </g>
        </g>

        {/* ④ 前排右：金琥珀圆柱（回避时吹口哨装无辜） */}
        <g
          className="login-squad__actor"
          style={{
            transformOrigin: '336px 286px',
            transform: `skewX(${cylinderPose.skewDeg.toFixed(2)}deg)`,
          }}
        >
          <path
            d="M 284 286 L 284 196 A 52 52 0 0 1 388 196 L 388 286 Z"
            className="login-squad__body login-squad__body--gold"
          />

          <g
            className="login-squad__face"
            style={{
              transform: `translate(${cylinderPose.faceX.toFixed(2)}px, ${cylinderPose.faceY.toFixed(2)}px)`,
            }}
          >
            <g
              className={`login-squad__eyes${blinking.cylinder ? ' is-blinking' : ''}`}
              style={{ transformOrigin: '336px 194px' }}
            >
              <circle cx="319" cy="194" r="7.4" className="login-squad__sclera" />
              <circle cx="353" cy="194" r="7.4" className="login-squad__sclera" />
              <g
                className="login-squad__pupils"
                style={{
                  transform: `translate(${cylinderPose.pupilX.toFixed(2)}px, ${cylinderPose.pupilY.toFixed(2)}px)`,
                }}
              >
                <circle cx="319" cy="194" r="3.6" className="login-squad__pupil" />
                <circle cx="317.8" cy="192.8" r="1.2" className="login-squad__glint" />
                <circle cx="353" cy="194" r="3.6" className="login-squad__pupil" />
                <circle cx="351.8" cy="192.8" r="1.2" className="login-squad__glint" />
              </g>
            </g>

            {isError ? (
              <circle cx="336" cy="219" r="3.8" className="login-squad__mouth-dark" />
            ) : isLookingAway ? (
              <>
                <circle cx="326" cy="218" r="3.3" className="login-squad__mouth-dot-dark" />
                <path d="M 308 208 Q 312 204 316 207" className="login-squad__whistle-note" />
              </>
            ) : isUsername ? (
              <path d="M 324 216 Q 336 225 349 216" className="login-squad__mouth-dark" />
            ) : (
              <line x1="323" y1="218" x2="352" y2="218" className="login-squad__mouth-dark" />
            )}
          </g>
        </g>
      </svg>
    </div>
  )
}
