/**
 * 全站几何卡通微交互角色组件族（与登录页 `LoginCharacterSquad` 同世界观）
 *
 * 包含四处轻量微设计：
 * 1. `ChatWelcomeSquad`：进站聊天首页（`/`）互动迎宾小队，视线随鼠标 2.5D 跟随，悬停「新对话」时开心响应；
 * 2. `EmptyStateMascot`：全站列表空状态 / 404 / 提示页的迷你几何伙伴（纯 CSS 眨眼与东张西望，零定时器开销）；
 * 3. `RailBrandMascot`：左侧常驻会话栏顶部的品牌微表情徽标（流式生成或悬停时灵动眨眼/张望）；
 * 4. `ThinkingMascot`：对话流 `ThinkingBlock` 思考态迷你几何头像（流式推演时眼神左右思索，完成后平静收起）。
 *
 * 所有配色均取自 `tokens.css` 语义令牌，自动适配暖纸、浅雾松绿、暗色三套主题，并遵循 `prefers-reduced-motion`。
 */

import { memo, useEffect, useRef, useState } from 'react'

import { useT } from '../app/i18n.js'

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

// ───────────────────────────── 1. 聊天首页互动迎宾小队 ─────────────────────────────

export interface ChatWelcomeSquadProps {
  /** 鼠标悬停或键盘聚焦在「新对话」按钮上时全员开心前倾 */
  excited?: boolean
}

const WELCOME_W = 280
const WELCOME_H = 142

export function ChatWelcomeSquad({ excited = false }: ChatWelcomeSquadProps) {
  const { t } = useT()
  const svgRef = useRef<SVGSVGElement | null>(null)
  const [pointer, setPointer] = useState<{ x: number; y: number }>({ x: 140, y: 110 })
  const [reducedMotion, setReducedMotion] = useState(false)
  const [blinkIndex, setBlinkIndex] = useState<number>(-1)

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const sync = () => setReducedMotion(media.matches)
    sync()
    media.addEventListener('change', sync)
    return () => media.removeEventListener('change', sync)
  }, [])

  useEffect(() => {
    if (reducedMotion) return
    let rafId: number | null = null
    let latestX = 0
    let latestY = 0

    const flush = () => {
      rafId = null
      const svg = svgRef.current
      if (svg === null) return
      const rect = svg.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      setPointer({
        x: ((latestX - rect.left) / rect.width) * WELCOME_W,
        y: ((latestY - rect.top) / rect.height) * WELCOME_H,
      })
    }

    const onMove = (event: PointerEvent) => {
      latestX = event.clientX
      latestY = event.clientY
      if (rafId === null) rafId = window.requestAnimationFrame(flush)
    }

    window.addEventListener('pointermove', onMove, { passive: true })
    return () => {
      window.removeEventListener('pointermove', onMove)
      if (rafId !== null) window.cancelAnimationFrame(rafId)
    }
  }, [reducedMotion])

  useEffect(() => {
    if (reducedMotion) return
    let t1: number | undefined
    let t2: number | undefined
    const loop = () => {
      t1 = window.setTimeout(() => {
        setBlinkIndex(Math.floor(Math.random() * 3))
        t2 = window.setTimeout(() => {
          setBlinkIndex(-1)
          loop()
        }, 140)
      }, 2600 + Math.random() * 2400)
    }
    loop()
    return () => {
      if (t1 !== undefined) window.clearTimeout(t1)
      if (t2 !== undefined) window.clearTimeout(t2)
    }
  }, [reducedMotion])

  const target = excited ? { x: 140, y: 195 } : pointer

  const gazeFor = (cx: number, cy: number, maxPupil: number, maxFace: number) => {
    const dx = target.x - cx
    const dy = target.y - cy
    const dist = Math.hypot(dx, dy)
    const ux = dist < 1 ? 0 : dx / dist
    const uy = dist < 1 ? 0 : dy / dist
    const k = Math.min(1, dist / 120)
    const skew = reducedMotion ? 0 : clamp((-dx / 280) * 4.2, -4.2, 4.2)
    return {
      skew,
      fx: (reducedMotion ? 0.35 : 1) * ux * maxFace * k,
      fy: (reducedMotion ? 0.35 : 1) * uy * (maxFace * 0.55) * k,
      px: ux * maxPupil * k,
      py: uy * maxPupil * k,
    }
  }

  const left = gazeFor(82, 66, 2.7, 5)
  const panda = gazeFor(144, 58, 3.1, 5.5)
  const dome = gazeFor(200, 92, 2.5, 5)

  return (
    <div className={`welcome-squad${excited ? ' is-excited' : ''}`}>
      <svg
        ref={svgRef}
        className="welcome-squad__svg"
        viewBox={`0 0 ${WELCOME_W} ${WELCOME_H}`}
        role="img"
        aria-label={t('mascot.welcomeAria')}
      >
        <ellipse cx="142" cy="128" rx="108" ry="5" className="login-squad__shadow" />
        <line x1="24" y1="126" x2="256" y2="126" className="login-squad__baseline" />
        <line x1="34" y1="122" x2="34" y2="130" className="login-squad__tick" />
        <line x1="246" y1="122" x2="246" y2="130" className="login-squad__tick" />

        {/* 左：靛蓝小方柱 */}
        <g
          className="login-squad__actor"
          style={{
            transformOrigin: '82px 126px',
            transform: `skewX(${left.skew.toFixed(2)}deg)`,
          }}
        >
          <path
            d="M 52 126 L 52 44 A 11 11 0 0 1 63 33 L 101 33 A 11 11 0 0 1 112 44 L 112 126 Z"
            className="login-squad__body login-squad__body--indigo"
          />
          <g
            className="login-squad__face"
            style={{ transform: `translate(${left.fx.toFixed(2)}px, ${left.fy.toFixed(2)}px)` }}
          >
            <g
              className={`login-squad__eyes${blinkIndex === 0 ? ' is-blinking' : ''}`}
              style={{ transformOrigin: '82px 62px' }}
            >
              <circle cx="71" cy="62" r="5.6" className="login-squad__sclera" />
              <circle cx="93" cy="62" r="5.6" className="login-squad__sclera" />
              <g
                className="login-squad__pupils"
                style={{ transform: `translate(${left.px.toFixed(2)}px, ${left.py.toFixed(2)}px)` }}
              >
                <circle cx="71" cy="62" r="2.7" className="login-squad__pupil" />
                <circle cx="93" cy="62" r="2.7" className="login-squad__pupil" />
              </g>
            </g>
            <path
              d={excited ? 'M 74 78 Q 82 86 90 78' : 'M 76 79 Q 82 83 88 79'}
              className="login-squad__mouth-light"
            />
          </g>
        </g>

        {/* 中：石墨几何熊猫 */}
        <g
          className="login-squad__actor"
          style={{
            transformOrigin: '144px 126px',
            transform: `skewX(${panda.skew.toFixed(2)}deg)`,
          }}
        >
          <rect x="113" y="16" width="15" height="15" rx="5" className="login-squad__body login-squad__body--charcoal" />
          <rect x="160" y="16" width="15" height="15" rx="5" className="login-squad__body login-squad__body--charcoal" />
          <path
            d="M 111 126 L 111 40 A 16 16 0 0 1 127 24 L 161 24 A 16 16 0 0 1 177 40 L 177 126 Z"
            className="login-squad__body login-squad__body--charcoal"
          />
          <g
            className="login-squad__face"
            style={{ transform: `translate(${panda.fx.toFixed(2)}px, ${panda.fy.toFixed(2)}px)` }}
          >
            <g
              className={`login-squad__eyes${blinkIndex === 1 ? ' is-blinking' : ''}`}
              style={{ transformOrigin: '144px 56px' }}
            >
              <circle cx="132" cy="56" r="6.4" className="login-squad__sclera" />
              <circle cx="156" cy="56" r="6.4" className="login-squad__sclera" />
              <g
                className="login-squad__pupils"
                style={{ transform: `translate(${panda.px.toFixed(2)}px, ${panda.py.toFixed(2)}px)` }}
              >
                <circle cx="132" cy="56" r="3" className="login-squad__pupil" />
                <circle cx="131" cy="54.8" r="1" className="login-squad__glint" />
                <circle cx="156" cy="56" r="3" className="login-squad__pupil" />
                <circle cx="155" cy="54.8" r="1" className="login-squad__glint" />
              </g>
            </g>
            <path
              d={excited ? 'M 136 74 Q 144 83 152 74' : 'M 138 75 Q 144 79 150 75'}
              className="login-squad__mouth-light"
            />
          </g>
        </g>

        {/* 右前：暖珊圆顶 */}
        <g
          className="login-squad__actor"
          style={{
            transformOrigin: '198px 126px',
            transform: `skewX(${dome.skew.toFixed(2)}deg)`,
          }}
        >
          <path
            d="M 156 126 C 156 80 174 64 198 64 C 222 64 240 80 240 126 Z"
            className="login-squad__body login-squad__body--warm"
          />
          <g
            className="login-squad__face"
            style={{ transform: `translate(${dome.fx.toFixed(2)}px, ${dome.fy.toFixed(2)}px)` }}
          >
            <circle cx="177" cy="98" r="3.6" className="login-squad__blush" />
            <circle cx="219" cy="98" r="3.6" className="login-squad__blush" />
            <g
              className={`login-squad__eyes${blinkIndex === 2 ? ' is-blinking' : ''}`}
              style={{ transformOrigin: '198px 91px' }}
            >
              <circle cx="186" cy="91" r="5.2" className="login-squad__sclera" />
              <circle cx="210" cy="91" r="5.2" className="login-squad__sclera" />
              <g
                className="login-squad__pupils"
                style={{ transform: `translate(${dome.px.toFixed(2)}px, ${dome.py.toFixed(2)}px)` }}
              >
                <circle cx="186" cy="91" r="2.5" className="login-squad__pupil" />
                <circle cx="210" cy="91" r="2.5" className="login-squad__pupil" />
              </g>
            </g>
            <path
              d={excited ? 'M 190 105 Q 198 113 206 105' : 'M 192 106 Q 198 110 204 106'}
              className="login-squad__mouth-dark"
            />
          </g>
        </g>
      </svg>
    </div>
  )
}

// ───────────────────────────── 2. 全站空态 / 提示页迷你几何伙伴 ─────────────────────────────

export interface EmptyStateMascotProps {
  mood?: 'curious' | 'searching' | 'alert'
}

export const EmptyStateMascot = memo(function EmptyStateMascot({
  mood = 'curious',
}: EmptyStateMascotProps) {
  return (
    <div className={`mini-mascot mini-mascot--${mood}`} aria-hidden="true">
      <svg className="mini-mascot__svg" viewBox="0 0 128 76">
        <ellipse cx="64" cy="69" rx="46" ry="3.5" className="login-squad__shadow" />
        <line x1="14" y1="68" x2="114" y2="68" className="login-squad__baseline" />

        {/* 后：迷你几何熊猫 */}
        <g className="mini-mascot__panda">
          <rect x="33" y="12" width="11" height="11" rx="3.5" className="login-squad__body login-squad__body--charcoal" />
          <rect x="68" y="12" width="11" height="11" rx="3.5" className="login-squad__body login-squad__body--charcoal" />
          <path
            d="M 31 68 L 31 29 A 12 12 0 0 1 43 17 L 69 17 A 12 12 0 0 1 81 29 L 81 68 Z"
            className="login-squad__body login-squad__body--charcoal"
          />
          <g className="mini-mascot__eyes">
            <circle cx="47" cy="37" r="4.8" className="login-squad__sclera" />
            <circle cx="65" cy="37" r="4.8" className="login-squad__sclera" />
            <g className="mini-mascot__pupils">
              <circle cx="47" cy="37" r="2.2" className="login-squad__pupil" />
              <circle cx="65" cy="37" r="2.2" className="login-squad__pupil" />
            </g>
          </g>
          {mood === 'alert' ? (
            <circle cx="56" cy="50" r="2.4" className="login-squad__mouth-light" />
          ) : (
            <path d="M 51 49 Q 56 53 61 49" className="login-squad__mouth-light" />
          )}
        </g>

        {/* 前：迷你金琥珀圆顶 */}
        <g className="mini-mascot__buddy">
          <path
            d="M 68 68 C 68 44 77 36 90 36 C 103 36 112 44 112 68 Z"
            className="login-squad__body login-squad__body--gold"
          />
          <g className="mini-mascot__eyes">
            <circle cx="83" cy="51" r="3.8" className="login-squad__sclera" />
            <circle cx="97" cy="51" r="3.8" className="login-squad__sclera" />
            <g className="mini-mascot__pupils">
              <circle cx="83" cy="51" r="1.8" className="login-squad__pupil" />
              <circle cx="97" cy="51" r="1.8" className="login-squad__pupil" />
            </g>
          </g>
          <path d="M 86 60 Q 90 63 94 60" className="login-squad__mouth-dark" />
        </g>

        {/* 状态小符号：searching 带问号刻度，alert 带感叹刻度 */}
        {mood === 'searching' ? (
          <text x="95" y="24" className="mini-mascot__glyph">
            ?
          </text>
        ) : mood === 'alert' ? (
          <text x="96" y="24" className="mini-mascot__glyph mini-mascot__glyph--alert">
            !
          </text>
        ) : null}
      </svg>
    </div>
  )
})

// ───────────────────────────── 3. 左侧栏品牌微表情徽标 ─────────────────────────────

export interface RailBrandMascotProps {
  /** 当前是否有任一会话正在流式生成 */
  active?: boolean
}

export const RailBrandMascot = memo(function RailBrandMascot({
  active = false,
}: RailBrandMascotProps) {
  return (
    <span className={`convrail__mark convrail__mark--mascot${active ? ' is-active' : ''}`} aria-hidden="true">
      <svg viewBox="0 0 28 28" className="convrail__mark-svg">
        <rect x="3" y="2" width="6" height="6" rx="2" className="convrail__mark-ear" />
        <rect x="19" y="2" width="6" height="6" rx="2" className="convrail__mark-ear" />
        <rect x="2" y="5" width="24" height="21" rx="5" className="convrail__mark-face" />
        <g className="convrail__mark-eyes">
          <circle cx="9.8" cy="14.5" r="3" className="convrail__mark-sclera" />
          <circle cx="18.2" cy="14.5" r="3" className="convrail__mark-sclera" />
          <g className="convrail__mark-pupils">
            <circle cx="10.3" cy="14.5" r="1.45" className="convrail__mark-pupil" />
            <circle cx="18.7" cy="14.5" r="1.45" className="convrail__mark-pupil" />
          </g>
        </g>
        <path d="M 11.5 20.5 Q 14 22.4 16.5 20.5" className="convrail__mark-smile" />
      </svg>
    </span>
  )
})

// ───────────────────────────── 4. 对话思考块微表情图标 ─────────────────────────────

export interface ThinkingMascotProps {
  streaming: boolean
}

export const ThinkingMascot = memo(function ThinkingMascot({ streaming }: ThinkingMascotProps) {
  return (
    <span className={`think__mascot${streaming ? ' is-streaming' : ''}`} aria-hidden="true">
      <svg viewBox="0 0 22 22" className="think__mascot-svg">
        <rect x="2.5" y="2" width="4.5" height="4.5" rx="1.5" className="login-squad__body login-squad__body--charcoal" />
        <rect x="15" y="2" width="4.5" height="4.5" rx="1.5" className="login-squad__body login-squad__body--charcoal" />
        <rect x="2" y="4" width="18" height="16" rx="4.5" className="login-squad__body login-squad__body--charcoal" />
        <circle cx="8" cy="11.5" r="2.6" className="login-squad__sclera" />
        <circle cx="14" cy="11.5" r="2.6" className="login-squad__sclera" />
        <g className="think__mascot-pupils">
          <circle cx="8" cy="11.5" r="1.25" className="login-squad__pupil" />
          <circle cx="14" cy="11.5" r="1.25" className="login-squad__pupil" />
        </g>
      </svg>
    </span>
  )
})
