import { Emitter } from '../util/Emitter'
import { Platform } from '../util/platform'
import { useAppStore } from '../../store/useAppStore'

const KEYBOARD_THRESHOLD = 120

/**
 * Tracks the visual viewport so the layout always fits the visible area, which shrinks when the
 * on screen keyboard opens on iOS and Android. It publishes --vv-h and --vv-top on the root element.
 */
export class ViewportService {
  readonly keyboardChanged = new Emitter<boolean>()
  private frame = 0

  start(): void {
    const schedule = () => {
      cancelAnimationFrame(this.frame)
      this.frame = requestAnimationFrame(() => this.update())
    }
    window.addEventListener('resize', schedule)
    window.addEventListener('orientationchange', schedule)
    window.visualViewport?.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('scroll', schedule)
    window.matchMedia('(min-width: 900px)').addEventListener('change', schedule)
    this.update()
  }

  private update(): void {
    const vv = window.visualViewport
    const vvHeight = vv?.height ?? window.innerHeight
    const root = document.documentElement
    const keyboardOpen = Platform.isTouch && window.innerHeight - vvHeight > KEYBOARD_THRESHOLD
    // iOS home-screen apps can report a viewport that is shorter than the screen (it leaves out the
    // status bar strip), which left a dead band under the status bar. With no keyboard open, use the
    // full screen height instead.
    let height = vvHeight
    let top = vv?.offsetTop ?? 0
    if (root.classList.contains('ios-standalone') && !keyboardOpen) {
      const portrait = window.innerWidth < window.innerHeight
      const full = portrait ? Math.max(screen.width, screen.height) : Math.min(screen.width, screen.height)
      if (full > height && full - height < 120) height = full
      top = 0
    }
    root.style.setProperty('--vv-h', `${Math.round(height)}px`)
    root.style.setProperty('--vv-top', `${Math.round(top)}px`)
    const wide = window.matchMedia('(min-width: 900px)').matches
    const ui = useAppStore.getState().ui
    if (ui.keyboardOpen !== keyboardOpen || ui.wide !== wide) {
      useAppStore.getState().patchUi({ keyboardOpen, wide, sidebarOpen: ui.wide !== wide ? wide : ui.sidebarOpen })
      if (ui.keyboardOpen !== keyboardOpen) this.keyboardChanged.emit(keyboardOpen)
    }
    // iOS scrolls the page to reveal the caret. The layout is pinned to the visual viewport, so undo that.
    if (keyboardOpen && (window.scrollY !== 0 || window.scrollX !== 0)) window.scrollTo(0, 0)
  }
}
