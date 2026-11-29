import { buildPrelude, parseLiveOutput, stripMarkers } from './liveInput'
import { Runner, type OutputSink, type RunFailure, type RunOutcome, type RunRequest } from './Runner'

/**
 * C and C++ cannot run inside a browser tab without shipping a whole compiler, so this runner sends the
 * file to Wandbox (https://wandbox.org), a free public service that compiles and runs it with GCC and
 * returns the output. It needs a connection, and the source of the file being run leaves the device.
 */
const API = 'https://wandbox.org/api'
const LIST_WAIT_MS = 4000

interface WandboxCompiler {
  name: string
  language: string
  version?: string
}

interface WandboxResult {
  status?: string | number
  signal?: string
  compiler_error?: string
  program_output?: string
  program_error?: string
}

/** One list of compilers for the whole session. A failure is not cached, so the next run tries again. */
let compilerList: Promise<WandboxCompiler[] | null> | null = null

function loadCompilers(): Promise<WandboxCompiler[] | null> {
  compilerList ??= fetch(`${API}/list.json`)
    .then((r) => (r.ok ? (r.json() as Promise<WandboxCompiler[]>) : null))
    .catch(() => null)
    .then((list) => {
      if (!list) compilerList = null
      return list
    })
  return compilerList
}

/** Picks the newest GCC for a language. Falls back to the known name when the list is unavailable. */
function pickCompiler(list: WandboxCompiler[] | null, language: string, fallback: string): string {
  const own = (list ?? []).filter((c) => c.language === language)
  if (own.some((c) => c.name === fallback)) return fallback
  const head = own.find((c) => c.name.startsWith('gcc-head'))
  if (head) return head.name
  const gcc = own
    .filter((c) => c.name.startsWith('gcc-'))
    .sort((a, b) => (b.version ?? '').localeCompare(a.version ?? '', undefined, { numeric: true }))[0]
  return gcc?.name ?? fallback
}

export interface CompiledLanguage {
  id: string
  label: string
  /** Kalyxis language id this runner handles. */
  languageId: string
  /** Language name used by Wandbox in its compiler list. */
  wandboxLanguage: string
  /** Compiler used when the list cannot be loaded. */
  fallbackCompiler: string
  flags: readonly string[]
}

export class CompiledRunner extends Runner {
  readonly id: string
  readonly label: string
  readonly kind = 'console' as const
  readonly languages: readonly string[]
  override readonly live = true

  private controller: AbortController | null = null
  private readonly spec: CompiledLanguage

  constructor(spec: CompiledLanguage) {
    super()
    this.spec = spec
    this.id = spec.id
    this.label = spec.label
    this.languages = [spec.languageId]
  }

  override warmUp(): void {
    void loadCompilers()
  }

  async run(request: RunRequest, sink: OutputSink): Promise<RunOutcome> {
    this.cancel()
    const started = performance.now()
    const controller = new AbortController()
    this.controller = controller
    let timedOut = false
    const timer = window.setTimeout(() => {
      timedOut = true
      controller.abort()
    }, request.timeoutMs)
    const elapsed = () => Math.round(performance.now() - started)
    const fail = (failure: RunFailure, error: string): RunOutcome => ({ ms: elapsed(), failure, error })

    try {
      // The compiler list is a convenience: never let a slow or stopped lookup hold the run back.
      const list = await Promise.race([
        loadCompilers(),
        new Promise<null>((resolve) => {
          window.setTimeout(() => resolve(null), LIST_WAIT_MS)
          controller.signal.addEventListener('abort', () => resolve(null), { once: true })
        }),
      ])
      const compiler = pickCompiler(list, this.spec.wandboxLanguage, this.spec.fallbackCompiler)
      // Live mode serves input from the source itself, so the service sends no stdin of its own.
      const live = request.live && (this.spec.languageId === 'cpp' || this.spec.languageId === 'c') ? request.live : null
      const prelude = live ? buildPrelude(this.spec.languageId as 'c' | 'cpp', live.lines, live.closed) : ''
      const body = JSON.stringify({
        code: prelude + request.code,
        compiler,
        stdin: live ? '' : request.stdin,
        'compiler-option-raw': this.spec.flags.join('\n'),
        save: false,
      })
      const post = (contentType: string) =>
        fetch(`${API}/compile.json`, { method: 'POST', headers: { 'Content-Type': contentType }, body, signal: controller.signal })
      let response: Response
      try {
        response = await post('application/json')
      } catch (error) {
        if (controller.signal.aborted) throw error
        // A plain text body needs no CORS preflight, which some networks and content blockers break.
        response = await post('text/plain;charset=UTF-8')
      }
      if (!response.ok) return fail('load', `The online compiler answered with an error (${response.status}). Try again in a moment.`)
      const result = (await response.json()) as WandboxResult

      const compilerText = (result.compiler_error ?? '').trimEnd()
      const output = result.program_output ?? ''
      const errors = result.program_error ?? ''
      const status = Number(result.status ?? 0)
      const ran = output !== '' || errors !== ''

      // If the live input helper itself fails to build on some compiler, fall back to a plain run.
      if (live && status !== 0 && !ran && /\bkx_|KxBuf|KxInstall/.test(compilerText)) return await this.run({ ...request, live: undefined }, sink)

      if (compilerText) sink.write('stderr', `${stripMarkers(compilerText)}\n`)
      let needsInput = false
      if (live) {
        const parsed = parseLiveOutput(output, live.lines)
        needsInput = parsed.needsInput
        for (const part of parsed.parts) sink.write(part.kind, part.text)
      } else if (output) sink.write('stdout', stripMarkers(output))
      if (errors) sink.write('stderr', errors)

      if (needsInput && !result.signal) return { ms: elapsed(), needsInput: true }
      if (status !== 0 && !ran && compilerText) return { ms: elapsed(), failure: 'runtime', error: 'Compilation failed.' }
      if (result.signal) return { ms: elapsed(), failure: 'runtime', error: `The program was stopped: ${result.signal}.` }
      if (status !== 0) return { ms: elapsed(), failure: 'runtime', error: `The program exited with status ${status}.` }
      return { ms: elapsed() }
    } catch (error) {
      if (controller.signal.aborted) {
        return timedOut
          ? fail('timeout', `Stopped after ${Math.round(request.timeoutMs / 1000)} seconds. Check for a loop that never ends.`)
          : { ms: 0, failure: 'stopped' }
      }
      const message = error instanceof Error ? error.message : String(error)
      const offline = error instanceof TypeError || /Failed to fetch|NetworkError|Load failed/i.test(message)
      return fail('load', offline ? `${this.label} runs on an online compiler. Connect to the internet and run again.` : message)
    } finally {
      window.clearTimeout(timer)
      if (this.controller === controller) this.controller = null
    }
  }

  cancel(): void {
    this.controller?.abort()
  }
}

export const cppRunner = () =>
  new CompiledRunner({
    id: 'cpp',
    label: 'C++',
    languageId: 'cpp',
    wandboxLanguage: 'C++',
    fallbackCompiler: 'gcc-head',
    flags: ['-std=c++20', '-O2'],
  })

export const cRunner = () =>
  new CompiledRunner({
    id: 'c',
    label: 'C',
    languageId: 'c',
    wandboxLanguage: 'C',
    fallbackCompiler: 'gcc-head-c',
    flags: ['-std=c17', '-O2'],
  })
