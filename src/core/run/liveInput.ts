/**
 * Live input for C and C++.
 *
 * The online compiler runs a program once and returns everything it printed, so it cannot stop and wait for
 * the person to type. To make C and C++ feel like a real terminal, the program is built with a small
 * prelude that serves standard input from a list of lines embedded in the source, one line at a time.
 * Each time the program asks for a line, the prelude prints a marker so the console knows where that line
 * belongs in the output. When the program asks for a line that has not been typed yet, it prints another
 * marker and stops. The console then shows an input field, adds the typed line and runs the program again
 * from the start with one more line. A program that is deterministic repeats exactly the same output.
 */

const READ = 'R'
const WAIT = 'W'
const MARK_START = '\u001e'
const MARK_END = '\u001f'

export type LiveLanguage = 'c' | 'cpp'

/** Escapes text as the inside of a C string literal, byte by byte so that any character is safe. */
function cString(text: string): string {
  let out = ''
  for (const byte of new TextEncoder().encode(text)) {
    if (byte === 0x5c) out += '\\\\'
    else if (byte === 0x22) out += '\\"'
    else if (byte === 0x3f) out += '\\?'
    else if (byte >= 0x20 && byte < 0x7f) out += String.fromCharCode(byte)
    else out += `\\${byte.toString(8).padStart(3, '0')}`
  }
  return out
}

function lineTable(lines: readonly string[]): string {
  const rows = lines.map((line) => `  "${cString(`${line}\n`)}",`)
  return `static const char* const kx_lines[] = {\n${rows.join('\n')}\n  0 };\nstatic const unsigned kx_count = ${lines.length}u;`
}

const FETCH_HEAD = `static unsigned kx_next = 0;
static int kx_fetch(const char** out, unsigned* size) {
  fflush(stdout);
  if (kx_next < kx_count) {
    const char* marker = "\\x1e${READ}\\x1f";
    (void)!write(1, marker, 3);
    *out = kx_lines[kx_next];
    *size = (unsigned)strlen(kx_lines[kx_next]);
    kx_next++;
    return 1;
  }
  if (KX_CLOSED) return 0;
  {
    const char* marker = "\\x1e${WAIT}\\x1f";
    (void)!write(1, marker, 3);
  }
  _exit(0);
  return 0;
}`

function cppPrelude(lines: readonly string[], closed: boolean): string {
  return `#include <iostream>
#include <cstdio>
#include <cstring>
#include <string>
#include <algorithm>
#include <unistd.h>
#define KX_CLOSED ${closed ? 1 : 0}
${lineTable(lines)}
${FETCH_HEAD.replace('fflush(stdout);', 'std::cout.flush(); fflush(stdout);')}
struct KxBuf : std::streambuf {
  std::string cur;
  int_type underflow() override {
    if (gptr() < egptr()) return traits_type::to_int_type(*gptr());
    const char* text = 0;
    unsigned size = 0;
    if (!kx_fetch(&text, &size)) return traits_type::eof();
    cur.assign(text, size);
    setg(&cur[0], &cur[0], &cur[0] + cur.size());
    return traits_type::to_int_type(*gptr());
  }
};
static ssize_t kx_cookie_read(void*, char* buffer, size_t want) {
  static std::string cur;
  static size_t pos = 0;
  if (pos >= cur.size()) {
    const char* text = 0;
    unsigned size = 0;
    if (!kx_fetch(&text, &size)) return 0;
    cur.assign(text, size);
    pos = 0;
  }
  size_t take = std::min(want, cur.size() - pos);
  memcpy(buffer, cur.data() + pos, take);
  pos += take;
  return (ssize_t)take;
}
struct KxInstall {
  KxInstall() {
    static KxBuf buf;
    std::cin.rdbuf(&buf);
    cookie_io_functions_t io = { kx_cookie_read, 0, 0, 0 };
    FILE* file = fopencookie(0, "r", io);
    if (file) stdin = file;
  }
};
static KxInstall kx_install_object;
#define sync_with_stdio(x) sync_with_stdio(true)
#line 1
`
}

function cPrelude(lines: readonly string[], closed: boolean): string {
  return `#define _GNU_SOURCE 1
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#define KX_CLOSED ${closed ? 1 : 0}
${lineTable(lines)}
${FETCH_HEAD}
static ssize_t kx_cookie_read(void* cookie, char* buffer, size_t want) {
  static const char* cur = 0;
  static unsigned size = 0;
  static unsigned pos = 0;
  (void)cookie;
  if (!cur || pos >= size) {
    if (!kx_fetch(&cur, &size)) return 0;
    pos = 0;
  }
  {
    unsigned left = size - pos;
    unsigned take = want < left ? (unsigned)want : left;
    memcpy(buffer, cur + pos, take);
    pos += take;
    return (ssize_t)take;
  }
}
__attribute__((constructor)) static void kx_install(void) {
  cookie_io_functions_t io = { kx_cookie_read, 0, 0, 0 };
  FILE* file = fopencookie(0, "r", io);
  if (file) stdin = file;
}
#line 1
`
}

/** The text placed in front of the person's code. It ends with a line directive so that line numbers in compiler messages stay the same. */
export function buildPrelude(language: LiveLanguage, lines: readonly string[], closed: boolean): string {
  return language === 'cpp' ? cppPrelude(lines, closed) : cPrelude(lines, closed)
}

export interface LiveParse {
  /** True when the program asked for a line that has not been typed yet. */
  needsInput: boolean
  /** Output in order, with the typed lines echoed where the program read them. */
  parts: { kind: 'stdout' | 'input'; text: string }[]
}

/** Turns the raw program output, which contains markers, into console text with the typed lines shown in place. */
export function parseLiveOutput(raw: string, lines: readonly string[]): LiveParse {
  const parts: LiveParse['parts'] = []
  let needsInput = false
  let read = 0
  let at = 0
  const pattern = new RegExp(`${MARK_START}([${READ}${WAIT}])${MARK_END}`, 'g')
  for (let match = pattern.exec(raw); match; match = pattern.exec(raw)) {
    if (match.index > at) parts.push({ kind: 'stdout', text: raw.slice(at, match.index) })
    at = match.index + match[0].length
    if (match[1] === READ) {
      if (read < lines.length) parts.push({ kind: 'input', text: `${lines[read]}\n` })
      read++
    } else {
      needsInput = true
      break
    }
  }
  if (!needsInput && at < raw.length) parts.push({ kind: 'stdout', text: raw.slice(at) })
  return { needsInput, parts }
}

/** Removes any marker that could reach the console when the prelude was not used. */
export function stripMarkers(text: string): string {
  return text.replace(new RegExp(`${MARK_START}[${READ}${WAIT}]${MARK_END}`, 'g'), '')
}
