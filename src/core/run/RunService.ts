import type { DocumentManager } from '../documents/DocumentManager'
import { WorkspaceSource } from '../documents/DocumentSource'
import type { SettingsService } from '../services/SettingsService'
import type { ToastService } from '../services/ToastService'
import { dirname, joinPath } from '../util/paths'
import { useAppStore, type ConsoleChunk, type RunStatus } from '../../store/useAppStore'
import type { OutputKind, OutputSink, Runner } from './Runner'
import type { RunnerRegistry } from './RunnerRegistry'

const FLUSH_MS = 40
const MAX_CHARS = 400_000

/** Lines already given in the Input tab, used first by a program that also reads input in the console. */
function presetLines(stdin: string): string[] {
  if (!stdin) return []
  const lines = stdin.replace(/\r\n/g, '\n').split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Collects streamed output and pushes it to the store a few times per second instead of per line. */
class ConsoleBuffer implements OutputSink {
  private chunks: ConsoleChunk[] = []
  private chars = 0
  private timer = 0

  reset(): void {
    window.clearTimeout(this.timer)
    this.timer = 0
    this.chunks = []
    this.chars = 0
    this.push()
  }

  write(kind: OutputKind, text: string): void {
    if (kind === 'clear') {
      this.chunks = []
      this.chars = 0
      this.schedule()
      return
    }
    if (!text || this.chars >= MAX_CHARS) return
    this.append(kind, text)
    this.schedule()
  }

  append(kind: 'stdout' | 'stderr' | 'info' | 'input', text: string): void {
    this.chars += text.length
    const last = this.chunks[this.chunks.length - 1]
    if (last && last.kind === kind) this.chunks[this.chunks.length - 1] = { kind, text: last.text + text }
    else this.chunks.push({ kind, text })
  }

  flush(): void {
    window.clearTimeout(this.timer)
    this.timer = 0
    this.push()
  }

  private schedule(): void {
    if (this.timer) return
    this.timer = window.setTimeout(() => {
      this.timer = 0
      this.push()
    }, FLUSH_MS)
  }

  private push(): void {
    const chunks = this.chunks.slice()
    useAppStore.setState((s) => ({ run: { ...s.run, chunks, chars: this.chars } }))
  }
}

interface Deps {
  documents: DocumentManager
  runners: RunnerRegistry
  settings: SettingsService
  toasts: ToastService
}

/** Runs the active document, streams output to the console and handles stop and timeouts. */
export class RunService {
  private readonly buffer = new ConsoleBuffer()
  private token = 0
  /** Lines typed so far for a program that reads input while it runs, and whether the person ended the input. */
  private live: { lines: string[]; closed: boolean } | null = null
  private readonly deps: Deps

  constructor(deps: Deps) {
    this.deps = deps
    for (const runner of deps.runners.runners) {
      runner.runtimeChanged.subscribe(() => this.syncRuntime())
    }
    deps.documents.edited.subscribe(() => this.syncRuntime())
  }

  canRun(): boolean {
    const session = this.deps.documents.active
    return !!session && this.deps.runners.forLanguage(session.languageId) !== null
  }

  /** Mirrors the state of the active file's runtime (for example "Python is loading") into the store. */
  syncRuntime(): void {
    const session = this.deps.documents.active
    const runner = session ? this.deps.runners.forLanguage(session.languageId) : null
    const runtime = runner?.runtime ?? 'ready'
    if (useAppStore.getState().run.runtime !== runtime) useAppStore.setState((s) => ({ run: { ...s.run, runtime } }))
  }

  /** Begins downloading the runtime for the active file so the first run starts quickly. */
  warmUp(): void {
    const session = this.deps.documents.active
    if (session) this.deps.runners.forLanguage(session.languageId)?.warmUp()
  }

  async run(): Promise<void> {
    const session = this.deps.documents.active
    if (!session) return
    const runner = this.deps.runners.forLanguage(session.languageId)
    if (!runner) {
      this.deps.toasts.show('Run works with Python, JavaScript, HTML, C and C++ files.')
      return
    }
    this.live = runner.live ? { lines: presetLines(session.stdin), closed: false } : null
    await this.execute(session, runner, false)
  }

  /** Sends a line typed in the console to the waiting program. It continues from the start with one more line. */
  async submitInput(text: string): Promise<void> {
    const session = this.deps.documents.active
    const run = useAppStore.getState().run
    if (!session || !this.live || run.status !== 'waiting') return
    const runner = this.deps.runners.forLanguage(session.languageId)
    if (!runner) return
    this.live.lines.push(text.replace(/\r?\n/g, ' '))
    this.buffer.append('input', `${text}\n`)
    this.buffer.flush()
    await this.execute(session, runner, true)
  }

  /** Ends the input, like Ctrl+D in a terminal. The program sees the end of its input and carries on. */
  async endInput(): Promise<void> {
    const session = this.deps.documents.active
    const run = useAppStore.getState().run
    if (!session || !this.live || run.status !== 'waiting') return
    const runner = this.deps.runners.forLanguage(session.languageId)
    if (!runner) return
    this.live.closed = true
    await this.execute(session, runner, true)
  }

  private async execute(session: NonNullable<DocumentManager['active']>, runner: Runner, continuing: boolean): Promise<void> {
    const token = ++this.token
    for (const r of this.deps.runners.runners) if (r !== runner) r.cancel()
    runner.cancel()
    const collected: { kind: OutputKind; text: string }[] = []
    // A continued run repeats the earlier output, so it is gathered first and swapped in once it arrives.
    const sink: OutputSink = continuing ? { write: (kind, text) => void collected.push({ kind, text }) } : this.buffer
    if (!continuing) this.buffer.reset()
    const ui = useAppStore.getState().ui
    useAppStore.setState((s) => ({
      run: { ...s.run, status: 'running', ms: null, error: null, runner: runner.label, live: !!this.live },
      ui: { ...ui, panelOpen: true, panelTab: runner.kind === 'preview' ? 'preview' : 'console' },
    }))
    this.syncRuntime()

    const source = session.source
    const outcome = await runner.run(
      {
        fileName: session.name,
        code: session.getText(),
        stdin: session.stdin,
        live: this.live ? { lines: [...this.live.lines], closed: this.live.closed } : undefined,
        timeoutMs: this.deps.settings.get().runTimeoutSec * 1000,
        readRelative:
          source instanceof WorkspaceSource
            ? async (rel) => {
                try {
                  const clean = rel.split(/[?#]/)[0]
                  return await source.provider.readText(joinPath(dirname(source.path), clean))
                } catch {
                  return null
                }
              }
            : undefined,
      },
      sink,
    )
    if (token !== this.token) return

    if (continuing && outcome.failure !== 'stopped') {
      this.buffer.reset()
      for (const part of collected) this.buffer.write(part.kind, part.text)
    }

    if (outcome.needsInput) {
      this.buffer.flush()
      useAppStore.setState((s) => ({ run: { ...s.run, status: 'waiting', ms: outcome.ms, error: null, live: true } }))
      this.syncRuntime()
      return
    }

    let status: RunStatus = 'done'
    if (outcome.failure === 'stopped') status = 'stopped'
    else if (outcome.error) status = 'error'
    if (outcome.error && outcome.failure !== 'stopped') {
      this.buffer.append('stderr', `${outcome.error}\n`)
      if (/EOF when reading a line/.test(outcome.error) && !session.stdin.trim()) {
        this.buffer.append('info', '\nThis program asks for input. Add values in the Input tab, one per line, then run again.\n')
      }
    }
    this.buffer.flush()
    this.live = null
    if (outcome.previewHtml !== undefined) {
      useAppStore.setState((s) => ({ preview: { html: outcome.previewHtml ?? null, key: s.preview.key + 1 } }))
    }
    useAppStore.setState((s) => ({ run: { ...s.run, status, ms: outcome.ms, error: outcome.error ?? null, live: false } }))
    this.syncRuntime()
  }

  stop(): void {
    const session = this.deps.documents.active
    const runner = session ? this.deps.runners.forLanguage(session.languageId) : null
    const status = useAppStore.getState().run.status
    if (status === 'waiting') {
      this.live = null
      this.token++
      this.buffer.flush()
      useAppStore.setState((s) => ({ run: { ...s.run, status: 'stopped', live: false } }))
      return
    }
    if (status !== 'running' && runner?.kind !== 'preview') return
    if (runner?.kind === 'preview') {
      runner.cancel()
      useAppStore.setState((s) => ({ preview: { html: null, key: s.preview.key + 1 }, run: { ...s.run, status: 'stopped' }, ui: { ...s.ui, previewFullscreen: false } }))
      return
    }
    for (const r of this.deps.runners.runners) r.cancel()
  }

  clear(): void {
    this.buffer.reset()
    useAppStore.setState((s) => ({ run: { ...s.run, status: s.run.status === 'running' || s.run.status === 'waiting' ? s.run.status : 'idle', ms: null, error: null } }))
  }

  /** Text of the console, for the copy button. */
  consoleText(): string {
    return useAppStore.getState().run.chunks.map((c) => c.text).join('')
  }
}
