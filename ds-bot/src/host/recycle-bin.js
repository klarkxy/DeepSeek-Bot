// Recycle bin. Off unless config.recycleBin is true. While it is on, a Bot's
// delete does not unlink a file the Bot is allowed to change: the file moves
// into <home>/trash. The move runs in the host process, so it only accepts a
// path inside the Session's working folder or its extra folders. Anything
// outside stays put, and a delete whose paths cannot be read literally is
// refused instead of being handed to the real tool.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { access, copyFile, cp, link, lstat, mkdir, open, readdir, readlink, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { constants } from 'node:os'
import { promisify } from 'node:util'
import { expandHome, within } from './folders.js'
import { processTerminalInput } from './privacy.js'
import { sameRealEntry } from './safe-file.js'
import { unquote } from './text.js'

// Older DSH releases lack @deepseek-ai/dsh-fs-patch; patch parsing then falls
// back to the header scanner in splitPatchDeletes.
const { parsePatch } = await import('@deepseek-ai/dsh-fs-patch').catch(() => ({}))

const SHELL_TOOLS = new Set(['bash', 'pwsh', 'vault_shell', 'terminal_send', 'terminal_open'])
const SHELL_FIELDS = {
  bash: ['command', 'cmd', 'script'],
  pwsh: ['command', 'cmd', 'script'],
  vault_shell: ['command'],
  terminal_send: ['text', 'input', 'command', 'cmd'],
  terminal_open: ['command', 'cmd', 'script', 'args'],
}
const MAX_PENDING_TERMINALS = 256
const DELETE_VERBS = new Set(['rm', 'unlink', 'rmdir', 'del', 'erase', 'rd', 'remove-item', 'ri'])
const PS_VERBS = new Set(['remove-item', 'ri'])
const CMD_VERBS = new Set(['del', 'erase', 'rd'])
const NESTED_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ash', 'ksh', 'pwsh', 'powershell', 'cmd'])
const INTERPRETERS = new Set(['python', 'python2', 'python3', 'node', 'nodejs', 'perl', 'ruby', 'php', 'osascript', 'deno', 'bun'])
const JS_INTERPRETERS = new Set(['node', 'nodejs', 'deno', 'bun'])
const DELETE_SNIPPET = /\b(unlinkSync|rmSync|rmdirSync|removeSync|os\.remove|os\.unlink|os\.system|shutil\.rmtree|rmtree|fs\.rm|fs\.unlink|fs\.rmdir|(?:fs\.)?promises\.(?:rm|unlink|rmdir)|File\.Delete|Directory\.Delete|\.unlink\(|Remove-Item|unlink|rmdir)\b|\bimport\s*\{[^}]*\brm\b[^}]*\}\s*from\s*['"](?:node:)?fs(?:\/promises)?['"]|\b(?:const|let|var)\s*\{[^}]*\brm\b[^}]*\}\s*=\s*require\s*\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)|\bfrom\s+os\s+import\s+[^\n;]*\b(?:remove|unlink|rmdir)\b|\bfrom\s+shutil\s+import\s+[^\n;]*\brmtree\b/
// PowerShell .NET static calls spell the separator `::` on a File/Directory type
// literal (e.g. [System.IO.File]::Delete(...)), and instance calls invoke
// `.Delete()` on a variable or parenthesized expression (`$f.Delete()`, `(Get-Item x).Delete()`).
const PS_NET_STATIC_DELETE = /\b(?:File|Directory)\s*\]?\s*::\s*Delete\b/i
const PS_NET_VAR_DELETE = /^\$[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*\.Delete$/i
const PS_NET_CHAIN_DELETE = /^\.Delete$/i
// Known JavaScript RegExp .exec() calls on regex literals or `new RegExp(...)`
// read stdin without executing code or spawning processes.
const JS_REGEX_EXEC_RE = /\/(?:\\.|[^/\\\r\n])+\/[dgimsuvy]*\s*\.exec\s*\(|\bnew\s+RegExp\s*\([^()\r\n]*\)\s*\.exec\s*\(/g

function hasPowerShellNetDelete(tokens) {
  return tokens.some((token, index) => {
    if (token.singleQuoted === true && index > 0) return false
    if (PS_NET_STATIC_DELETE.test(token.text)) return true
    if (token.quoted) return false
    if (PS_NET_VAR_DELETE.test(token.text)) return true
    return index === 0 && PS_NET_CHAIN_DELETE.test(token.text)
  })
}

function interpreterExecutesStdin(name, scriptArgs) {
  if (JS_INTERPRETERS.has(name)) {
    const scrubbed = scriptArgs.replace(JS_REGEX_EXEC_RE, '.match(')
    return /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|eval)\s*\(|\bchild_process\b|\bnew\s+Function\s*\(/.test(scrubbed)
  }
  return /\b(?:exec|eval)\s*\(/.test(scriptArgs)
}
// Same prefixes parsePatch matches. The space after the colon is part of the
// prefix, so a hunk line that merely mentions the words does not qualify.
const PATCH_ADD = '*** Add File: '
const PATCH_DELETE = '*** Delete File: '
const PATCH_UPDATE = '*** Update File: '
// parsePatch trims with Unicode White_Space, not JavaScript \s.
const PATCH_WHITE = /\p{White_Space}/u
const MAX_SHELL_DEPTH = 4
const MAX_PARENT_DEPTH = 16
const CONTROL_PREFIXES = new Set(['if', 'while', 'until', 'then', 'do', 'else', 'elif', '!'])
const CONDITIONAL_WORDS = new Set(['if', 'then', 'else', 'elif', '!'])
const COMPOUND_SEPARATORS = new Set(['||', '&&', '|', '|&', '&'])
const COMPOUND_STARTERS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{', '}', 'time'])
const COMPOUND_BLOCK_KIND = { if: 'if', while: 'loop', until: 'loop', for: 'loop', case: 'case' }
const COMPOUND_CLOSE_KIND = { fi: 'if', done: 'loop', esac: 'case' }
const COMPOUND_INTRO_PREFIXES = new Set(['then', 'else', 'elif', 'do', '!', 'time'])
// Reserved words that still leave the next word in command position. `((` there
// is an arithmetic command, the same as at the start of a segment.
const ARITH_INTRO = new Set(['time', 'coproc'])
const LOOP_KEYWORDS = new Set(['for', 'while', 'until'])
const TERMINATORS = new Set(['done', 'fi', 'esac'])
const SHELL_WHITE = /[ \t\r\n]/
const SUDO_VALUE_OPTIONS = new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-R', '-r', '-t', '-T', '-U',
  '--user', '--group', '--close-from', '--chdir', '--host', '--prompt', '--chroot', '--role', '--type', '--command-timeout', '--other-user'])
const SUDO_FLAGS = new Set(['-A', '-b', '-E', '-H', '-k', '-n', '-P', '-S',
  '--askpass', '--background', '--preserve-env', '--set-home', '--reset-timestamp', '--non-interactive', '--preserve-groups', '--stdin'])

const commandName = text => String(text ?? '').split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|ps1|com)$/, '')
const refuse = reason => ({ action: 'refuse', reason })
const passthrough = () => ({ action: 'passthrough' })

export const recycleBinEnabled = config => config?.recycleBin === true
export const trashRootOf = home => join(home, 'trash')

function hasGlob(value) {
  return value.includes('*') || value.includes('?') || value.includes('[')
}

function takePath(paths, value, { posix = false, activeGlob } = {}) {
  if (typeof value !== 'string' || value.trim() === '' || value === '-') return 'a delete is missing a path'
  if (posix && /(?:^|\/)\.{1,2}\/*$/.test(value)) return 'cannot remove a path ending in . or ..'
  if (value.startsWith('~') && value !== '~' && !/^~[\\/]/.test(value)) return `cannot expand ${value}`
  if (activeGlob ?? hasGlob(value)) return 'wildcards are not moved; pass one explicit path at a time'
  if (/[$`]/.test(value)) return 'a delete path is not literal'
  paths.push(value)
  return undefined
}

function parseUnix(verb, rest) {
  let recursive = false
  let force = false
  const dirOnly = verb === 'rmdir'
  const unlinkOnly = verb === 'unlink'
  let ignoreNonEmpty = false
  let allowEmptyDir = false
  const paths = []
  let ended = false
  for (const token of rest) {
    const value = token.text
    if (!ended && value === '--') { ended = true; continue }
    if (!ended && value.startsWith('-') && value !== '-') {
      if (unlinkOnly) return refuse(`unsupported unlink option ${value}`)
      if (dirOnly && !['--verbose', '--ignore-fail-on-non-empty'].includes(value) && !/^-v+$/.test(value)) {
        return refuse(`unsupported rmdir option ${value}`)
      }
      if (value.startsWith('--')) {
        const flag = value.split('=')[0]
        if (flag === '--recursive') recursive = true
        else if (flag === '--force') force = true
        else if (value === '--dir' && verb === 'rm') allowEmptyDir = true
        else if (flag === '--interactive') return refuse(`unsupported interactive option ${flag}`)
        else if (flag === '--verbose' || flag === '--ignore-fail-on-non-empty') {
          if (flag === '--ignore-fail-on-non-empty') ignoreNonEmpty = true
        } else return refuse(`unsupported option ${flag}`)
        continue
      }
      if (/[iI]/.test(value.slice(1))) return refuse(`unsupported interactive option ${value}`)
      if (!/^[rRfFdv]+$/.test(value.slice(1))) return refuse(`unsupported option ${value}`)
      if (/[rR]/.test(value)) recursive = true
      if (value.includes('f')) force = true
      if (value.includes('d') && verb === 'rm') allowEmptyDir = true
      continue
    }
    if (value.startsWith('~') && !token.homePrefix) return refuse('a quoted or escaped home path is ambiguous')
    const problem = takePath(paths, value, { posix: true, activeGlob: token.activeGlob === true })
    if (problem) return refuse(problem)
  }
  if (unlinkOnly && paths.length > 1) return refuse('unlink accepts only one path')
  return {
    action: 'trash',
    ops: [{
      paths,
      recursive: unlinkOnly ? false : recursive,
      force,
      dirOnly,
      ...(ignoreNonEmpty ? { ignoreNonEmpty } : {}),
      ...(allowEmptyDir ? { allowEmptyDir } : {}),
    }],
  }
}

function parseCmd(verb, rest) {
  let recursive = false
  let force = false
  const paths = []
  for (const token of rest) {
    const value = token.text
    if (/^\/[a-z]$/i.test(value)) {
      const flag = value.slice(1).toLowerCase()
      if (flag === 's') recursive = true
      else if (flag === 'f' || flag === 'q') force = true
      else if (flag === 'p') return refuse('an interactive delete was not run')
      else if (flag !== 'a') return refuse(`unsupported option ${value}`)
      continue
    }
    const problem = takePath(paths, value)
    if (problem) return refuse(problem)
  }
  return { action: 'trash', ops: [{ paths, recursive, force, dirOnly: verb === 'rd' }] }
}

function parsePowerShell(rest) {
  let recursive = false
  let force = false
  const paths = []
  for (let i = 0; i < rest.length; i += 1) {
    const value = rest[i].text
    const lower = value.toLowerCase()
    if (lower === '-recurse' || lower === '-r' || lower === '-rec') { recursive = true; continue }
    if (lower === '-force' || lower === '-fo') { force = true; continue }
    if (lower === '-whatif' || lower === '-confirm' || lower === '-wi' || lower === '-cf') return refuse('an interactive delete was not run')
    if (lower === '-include' || lower === '-exclude' || lower === '-filter') return refuse('wildcards are not moved; pass one explicit path at a time')
    if (lower === '-path' || lower === '-literalpath' || lower === '-lp') {
      const next = rest[i + 1]
      if (next === undefined) return refuse('a delete is missing a path')
      i += 1
      const problem = takePath(paths, next.text)
      if (problem) return refuse(problem)
      continue
    }
    const named = /^-(?:path|literalpath):(.*)$/i.exec(value)
    if (named) {
      const problem = takePath(paths, named[1])
      if (problem) return refuse(problem)
      continue
    }
    // -Verbose/-Debug are switches. They do not take the next path as a value.
    if (lower === '-verbose' || lower === '-vb' || lower === '-debug' || lower === '-db') continue
    if (lower.startsWith('-')) {
      if (/^-(erroraction|ea|errorvariable|ev|warningaction|wa)$/i.test(lower)) {
        const next = rest[i + 1]
        if (next !== undefined && !next.text.startsWith('-')) i += 1
        continue
      }
      return refuse(`unsupported option ${value}`)
    }
    const problem = takePath(paths, value)
    if (problem) return refuse(problem)
  }
  return { action: 'trash', ops: [{ paths, recursive, force, dirOnly: false }] }
}

// Unquoted grouping is syntax. Quoted parentheses stay inside the token, so a
// name like "backup (2026)" is one path. `{` `}` split only at a word edge:
// `file{1}.txt` is still one path, while `{ rm x; }` is a group.
function wordEdge(char) {
  return char === undefined || /[ \t\r\n;|&(){}<>#"'\\]/.test(char)
}

function readHeredocDelimiter(command, start) {
  let end = start
  while (command[end] === ' ' || command[end] === '\t') end += 1
  const begin = end
  let delimiter = ''
  let quote
  let quoted = false
  for (; end < command.length; end += 1) {
    const char = command[end]
    if (quote === undefined && /[ \t\r\n;|&()<>]/.test(char)) break
    if (end === begin && char === '#') return undefined
    if (char === quote) { quote = undefined; continue }
    if (quote === undefined && (char === "'" || char === '"')) {
      quote = char
      quoted = true
      continue
    }
    if (quote === undefined && char === '$' && /['"]/.test(command[end + 1] ?? '')) {
      quote = command[++end] === "'" ? "$'" : '"'
      quoted = true
      continue
    }
    if (quote === "$'" && char === "'") { quote = undefined; continue }
    if (char === '\\' && quote === "$'") {
      const decoded = readAnsiEscape(command, end)
      if (decoded.unclosed || decoded.opaque) return undefined
      end = decoded.index
      delimiter += decoded.text
      continue
    }
    if (char === '\\' && (quote === undefined || (quote === '"' && /[$\x60"\\\n]/.test(command[end + 1] ?? '')))) {
      const next = command[++end]
      if (next === undefined) return undefined
      if (next !== '\n') { delimiter += next; quoted = true }
      continue
    }
    delimiter += char
  }
  if (end === begin || quote !== undefined) return undefined
  return { delimiter, quoted, end }
}

// POSIX/GNU Bash checks each raw physical line (after optional leading-tab
// stripping for <<-) against the delimiter BEFORE expanding backslash-newline
// continuations in an unquoted body. Merging `\`-newline here would swallow
// the closing delimiter and hide commands that follow it.
function readHeredocBody(command, start, { delimiter, stripTabs }) {
  let text = ''
  let end = start
  while (end < command.length) {
    const newline = command.indexOf('\n', end)
    const lineEnd = newline === -1 ? command.length : newline
    let line = command.slice(end, lineEnd).replace(/\r$/, '')
    end = newline === -1 ? command.length : newline + 1
    if (stripTabs) line = line.replace(/^\t+/, '')
    if (line === delimiter) return { text, end, open: false }
    text += line + '\n'
  }
  return { text, end, open: true }
}

// Collapse unescaped backslash-newline continuations in an unquoted heredoc
// body while keeping escaped pairs (`\\`, `\$`, `\``) intact so `\\` followed
// by a newline is not treated as a continuation and `$\\\n(cmd)` still expands.
function unfoldHeredocContinuations(text) {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\') {
      const next = text[i + 1]
      if (next === '\n') { i += 1; continue }
      if (next === '\r' && text[i + 2] === '\n') { i += 2; continue }
      if (next !== undefined) { out += '\\' + next; i += 1; continue }
    }
    out += text[i]
  }
  return out
}

// PowerShell here-strings: `@'` / `@"` followed only by optional horizontal
// whitespace and a newline, terminated by `'` / `"` + `@` at column 0 of a
// later line. Double-quoted `@"..."@` evaluates `$(...)` subexpressions and
// backtick escapes; single-quoted `@'...'@` is completely verbatim.
function readPowerShellHereString(text, start) {
  const quoteChar = text[start + 1]
  if (text[start] !== '@' || (quoteChar !== "'" && quoteChar !== '"')) return undefined
  let pos = start + 2
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) pos += 1
  if (text[pos] === '\r') {
    pos += text[pos + 1] === '\n' ? 2 : 1
  } else if (text[pos] === '\n') {
    pos += 1
  } else {
    return undefined
  }
  const commands = []
  let body = ''
  let opaque = false
  let whitespaceEscape = false
  if (quoteChar === "'") {
    while (pos < text.length) {
      if (text[pos] === "'" && text[pos + 1] === '@') {
        return {
          end: pos + 1,
          open: false,
          text: body.endsWith('\n') ? body.slice(0, -1) : body,
          commands,
          opaque,
          whitespaceEscape,
        }
      }
      const nl = text.indexOf('\n', pos)
      const cr = text.indexOf('\r', pos)
      let lineBreak = -1
      if (nl !== -1 && cr !== -1) lineBreak = Math.min(nl, cr)
      else lineBreak = nl !== -1 ? nl : cr
      if (lineBreak === -1) {
        body += text.slice(pos)
        return { end: text.length - 1, open: true, text: body, commands, opaque, whitespaceEscape }
      }
      body += text.slice(pos, lineBreak) + '\n'
      pos = text[lineBreak] === '\r' && text[lineBreak + 1] === '\n' ? lineBreak + 2 : lineBreak + 1
    }
    return { end: text.length - 1, open: true, text: body, commands, opaque, whitespaceEscape }
  }
  let atLineStart = true
  for (; pos < text.length; pos += 1) {
    if (atLineStart && text[pos] === '"' && text[pos + 1] === '@') {
      return {
        end: pos + 1,
        open: false,
        text: body.endsWith('\n') ? body.slice(0, -1) : body,
        commands,
        opaque,
        whitespaceEscape,
      }
    }
    atLineStart = false
    const ch = text[pos]
    if (ch === '\r') {
      if (text[pos + 1] === '\n') pos += 1
      body += '\n'
      atLineStart = true
      continue
    }
    if (ch === '\n') {
      body += '\n'
      atLineStart = true
      continue
    }
    if (ch === '`') {
      const next = text[pos + 1]
      if (next === undefined) {
        body += ch
        continue
      }
      if (next === '\r' || next === '\n') {
        if (next === '\r' && text[pos + 2] === '\n') pos += 2
        else pos += 1
        body += '\n'
        // An unescaped backtick immediately before a newline escapes that
        // newline in PowerShell @"..."@, so a column-0 `"@` on the next line
        // does not close the here-string (an even `` before \n is consumed in
        // the branch below so the newline itself sets atLineStart = true).
        continue
      }
      if (/[nrt]/.test(next)) whitespaceEscape = true
      else if (/[0abefuv]/.test(next)) opaque = true
      body += next
      pos += 1
      continue
    }
    if (ch === '$' && text[pos + 1] === '(') {
      const subEnd = substitutionEnd(text, pos, { windows: true, powershell: true })
      if (subEnd === -1 || subEnd <= pos) {
        body += text.slice(pos)
        return { end: text.length - 1, open: true, text: body, commands, opaque, whitespaceEscape }
      }
      commands.push(text.slice(pos + 2, subEnd))
      body += text.slice(pos, subEnd + 1)
      pos = subEnd
      continue
    }
    body += ch
  }
  return { end: text.length - 1, open: true, text: body, commands, opaque, whitespaceEscape }
}

// POSIX backtick substitution unescapes `\\`, `\``, `\$`, backslash-newline,
// and `\"` when the backticks sit inside double quotes.
function unescapeBacktick(inner, inDoubleQuote) {
  let out = ''
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] !== '\\') {
      out += inner[i]
      continue
    }
    const next = inner[i + 1]
    if (next === '\\' || next === '`' || next === '$' || (inDoubleQuote && next === '"')) {
      out += next
      i += 1
      continue
    }
    if (next === '\n') {
      i += 1
      continue
    }
    if (next === '\r') {
      i += inner[i + 2] === '\n' ? 2 : 1
      continue
    }
    out += '\\'
  }
  return out
}

function ansiSimple(char) {
  switch (char) {
    case 'a': return '\u0007'
    case 'b': return '\b'
    case 'e':
    case 'E': return '\u001b'
    case 'f': return '\f'
    case 'n': return '\n'
    case 'r': return '\r'
    case 't': return '\t'
    case 'v': return '\u000b'
    case '\\': return '\\'
    case "'": return "'"
    case '"': return '"'
    case '?': return '?'
    default: return undefined
  }
}

// $'...' becomes one single-quoted word. NUL and locale-dependent high bytes
// (\NNN / \xHH above 127) are not a definite literal, so the token is opaque.
function readAnsiEscape(text, index) {
  const next = text[index + 1]
  if (next === undefined) return { index, text: '', opaque: false, unclosed: true }
  const simple = ansiSimple(next)
  if (simple !== undefined) return { index: index + 1, text: simple, opaque: false, unclosed: false }
  if (next >= '0' && next <= '7') {
    let value = 0
    let end = index + 1
    let count = 0
    while (count < 3 && end < text.length && text[end] >= '0' && text[end] <= '7') {
      value = (value * 8) + (text.charCodeAt(end) - 48)
      end += 1
      count += 1
    }
    const byte = value & 0xff
    if (byte === 0 || byte > 127) return { index: end - 1, text: '', opaque: true, unclosed: false }
    return { index: end - 1, text: String.fromCharCode(byte), opaque: false, unclosed: false }
  }
  if (next === 'x' || next === 'u' || next === 'U') {
    const max = next === 'x' ? 2 : next === 'u' ? 4 : 8
    let end = index + 2
    let hex = ''
    while (hex.length < max && end < text.length && /[0-9a-fA-F]/.test(text[end])) {
      hex += text[end]
      end += 1
    }
    if (hex.length === 0) return { index: index + 1, text: `\\${next}`, opaque: false, unclosed: false }
    const value = Number.parseInt(hex, 16)
    if (next === 'x') {
      if (value === 0 || value > 127) return { index: end - 1, text: '', opaque: true, unclosed: false }
      return { index: end - 1, text: String.fromCharCode(value), opaque: false, unclosed: false }
    }
    if (value === 0 || value > 0x10FFFF || (value >= 0xD800 && value <= 0xDFFF)) {
      return { index: end - 1, text: '', opaque: true, unclosed: false }
    }
    return { index: end - 1, text: String.fromCodePoint(value), opaque: false, unclosed: false }
  }
  if (next === 'c' || next === 'C') {
    const ctrl = text[index + 2]
    // The closing quote is not the control operand. \c at the end of $'...' is a literal.
    if (ctrl === undefined || ctrl === "'") return { index: index + 1, text: `\\${next}`, opaque: false, unclosed: false }
    // \c\\ is control-backslash (0x1c). \c\<char> is that control plus the escaped
    // character; consuming the character keeps it from being read as a quote again.
    if (ctrl === '\\') {
      const escaped = text[index + 3]
      if (escaped === undefined) return { index, text: '', opaque: false, unclosed: true }
      if (escaped === '\\') return { index: index + 3, text: '\x1c', opaque: false, unclosed: false }
      return { index: index + 3, text: `\x1c${escaped}`, opaque: false, unclosed: false }
    }
    if (ctrl === '?') return { index: index + 2, text: '\u007f', opaque: false, unclosed: false }
    const code = ctrl.charCodeAt(0) & 0x1f
    if (code === 0) return { index: index + 2, text: '', opaque: true, unclosed: false }
    return { index: index + 2, text: String.fromCharCode(code), opaque: false, unclosed: false }
  }
  return { index: index + 1, text: `\\${next}`, opaque: false, unclosed: false }
}

// Arithmetic decodes $'...' and then expands the result. A decoded '$' or
// backtick can rebuild $(...), ${...}, or `...` that the source never spelled.
function noteAnsiEscape(text, index, into) {
  const decoded = readAnsiEscape(text, index)
  if (decoded.unclosed) return -1
  if (decoded.opaque || decoded.text.includes('$') || decoded.text.includes('`')) into.opaque = true
  return decoded.index
}

// bash treats `\` as an escape. pwsh and cmd do not: `\` is a path separator.
// pwsh escapes with a backtick outside single quotes, and `<# ... #>` ends at `#>`.
function scanCommand(command, tool = 'bash') {
  const powershell = tool === 'pwsh' || tool === 'powershell'
  const windows = powershell || tool === 'cmd'
  const segments = []
  const pendingHeredocs = []
  let current = { tokens: [], redirections: [] }
  let token = ''
  let quote = null
  let tokenQuoted = false
  let tokenQuoteAt
  let tokenSingleQuoted = true
  let tokenCommands = []
  let tokenOpen = false
  let tokenOpaque = false
  let tokenWhitespaceEscape = false
  let tokenArithmetic = false
  let tokenAssignment = false
  let tokenEscaped = false
  let tokenBraceText = ''
  let tokenProcess = false
  let escapedFrom = null
  let redirecting
  const resetToken = () => {
    token = ''
    tokenQuoted = false
    tokenQuoteAt = undefined
    tokenSingleQuoted = true
    tokenCommands = []
    tokenOpen = false
    tokenOpaque = false
    tokenWhitespaceEscape = false
    tokenArithmetic = false
    tokenAssignment = false
    tokenEscaped = false
    tokenBraceText = ''
    tokenProcess = false
  }
  const takeSubstitution = (start, inDoubleQuote) => {
    const end = substitutionEnd(command, start, { windows, powershell })
    tokenSingleQuoted = false
    if (end === -1 || end <= start) {
      tokenOpen = true
      token += command.slice(start)
      return command.length - 1
    }
    token += command.slice(start, end + 1)
    const tick = command[start] === '`'
    let inner = command.slice(start + (tick ? 1 : 2), end)
    if (tick) inner = unescapeBacktick(inner, inDoubleQuote)
    tokenCommands.push(inner)
    return end
  }
  const adopt = (span) => {
    tokenCommands.push(...(span.commands ?? []))
    if (span.open) tokenOpen = true
    if (span.opaque) tokenOpaque = true
  }
  // ${...} is scanned once, with the surrounding double-quote state. A second
  // scan of the sliced text would treat ' as a quote again and miss a delete.
  const takeParam = (start, inDoubleQuote) => {
    const span = scanParam(command, start, { windows, powershell, inDoubleQuote })
    tokenSingleQuoted = false
    if (span.end === -1 || span.end <= start) {
      tokenOpen = true
      token += command.slice(start)
      return command.length - 1
    }
    token += command.slice(start, span.end + 1)
    adopt(span)
    return span.end
  }
  // $(( is arithmetic only when a depth-zero )) closes it. Otherwise it is
  // $( (...) ... ): a command substitution whose script starts with a subshell.
  const takeArith = (start, inDoubleQuote) => {
    const span = arithSpan(command, start, { windows, powershell, inDoubleQuote })
    tokenSingleQuoted = false
    if (span.kind === 'sub') return takeSubstitution(start, inDoubleQuote)
    if (span.kind !== 'arith') {
      tokenOpen = true
      token += command.slice(start)
      return command.length - 1
    }
    token += command.slice(start, span.end + 1)
    adopt(span)
    return span.end
  }
  const pushToken = () => {
    if (token === '' && !tokenQuoted && !tokenOpen && !tokenOpaque) return
    const built = {
      text: token,
      quoted: tokenQuoted,
      substitution: (tool === 'cmd' && /%[^%]+%|![^!]+!/.test(token)) || tokenOpen || tokenOpaque || tokenWhitespaceEscape || tokenCommands.length > 0 || (!tokenSingleQuoted && /[$`]|\$\(|\$\{|\$\w/.test(token)),
      commands: tokenCommands,
      open: tokenOpen,
      opaque: tokenOpaque || tokenWhitespaceEscape,
    }
    if (tokenArithmetic) built.arithmetic = true
    if (tokenAssignment) built.assignment = true
    if (tokenWhitespaceEscape && !tokenOpaque && !tokenOpen && !tokenCommands.length && !/[$`]/.test(token)) built.literalWhitespace = true
    if (tokenEscaped) built.escaped = true
    if (tokenSingleQuoted) built.singleQuoted = true
    if (tokenQuoteAt !== undefined) built.quoteAt = tokenQuoteAt
    if (tokenProcess) built.process = true
    if (!windows && token.startsWith('~')) built.homePrefix = tokenBraceText.startsWith('~/') || (token === '~' && tokenBraceText === '~')
    if (hasGlob(tokenBraceText)) built.activeGlob = true
    if (!windows && /\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(tokenBraceText)) built.braceExpansion = true
    resetToken()
    if (redirecting) {
      current.redirections.push({ ...built, ...redirecting })
      redirecting = undefined
      return
    }
    current.tokens.push(built)
  }
  const groupStack = []
  let lastClosedGroup
  const propagateGroupRedirections = (start, end, redirections) => {
    const stdinRedirs = redirections.filter(r => r.fd === 0)
    if (stdinRedirs.length === 0) return
    for (let idx = start; idx < end; idx += 1) {
      const segment = segments[idx]
      // The group has just popped. A pipe inside it replaces its default input,
      // while redirects on a group receiving a pipe can override that pipe.
      if (segment.pipeDepth > groupStack.length) continue
      segment.groupInput = [...stdinRedirs, ...(segment.groupInput ?? [])]
    }
  }
  const popGroup = (expectedKind) => {
    if (groupStack.length === 0) return undefined
    if (expectedKind !== undefined && groupStack[groupStack.length - 1].kind !== expectedKind) return undefined
    return groupStack.pop()
  }
  const pushSegment = (separator) => {
    pushToken()
    const hasContent = current.tokens.length > 0 || current.redirections.length > 0
    current.separator = separator
    if (!windows) {
      let openerIdx = 0
      while (openerIdx < current.tokens.length) {
        const tok = current.tokens[openerIdx]
        if (tok.quoted || tok.escaped) break
        if (COMPOUND_INTRO_PREFIXES.has(tok.text)) { openerIdx += 1; continue }
        const blockKind = COMPOUND_BLOCK_KIND[tok.text]
        if (blockKind !== undefined) {
          groupStack.push({ kind: blockKind, piped: current.piped, pipeDepth: current.pipeDepth, start: segments.length })
        }
        break
      }
    }
    if (!windows && current.tokens.length === 0 && current.redirections.length > 0 && lastClosedGroup !== undefined) {
      propagateGroupRedirections(lastClosedGroup.start, lastClosedGroup.end, current.redirections)
    }
    if (hasContent) segments.push(current)
    let closedGroup
    if (!windows && current.tokens.length > 0) {
      const lastTok = current.tokens[current.tokens.length - 1]
      const closeKind = !lastTok.quoted && !lastTok.escaped ? COMPOUND_CLOSE_KIND[lastTok.text] : undefined
      if (closeKind !== undefined) {
        const popped = popGroup(closeKind)
        if (popped !== undefined) {
          closedGroup = { start: popped.start, end: segments.length }
          if (current.redirections.length > 0) {
            propagateGroupRedirections(popped.start, segments.length - 1, current.redirections)
          }
        }
      }
    }
    if (separator === '(' || separator === '{') {
      groupStack.push({ kind: separator, piped: !hasContent && current.piped, pipeDepth: current.pipeDepth, start: segments.length })
    }
    if (separator === ')' || separator === '}') {
      const popped = popGroup(separator === ')' ? '(' : '{')
      if (popped !== undefined) {
        closedGroup = { start: popped.start, end: segments.length }
      }
    }
    lastClosedGroup = closedGroup
    const pipeDepth = separator === '|' || separator === '|&' ? groupStack.length
      : !hasContent && current.piped && separator !== ')' && separator !== '}' ? current.pipeDepth
        : groupStack.findLast(entry => entry.piped)?.pipeDepth
    current = { tokens: [], redirections: [], piped: pipeDepth !== undefined, pipeDepth }
    redirecting = undefined
  }
  const skipBreak = (index) => {
    const next = command[index + 1]
    if (next === '\n') return index + 1
    if (next === '\r') return command[index + 2] === '\n' ? index + 2 : index + 1
    return undefined
  }
  const plainWord = (item) => item.substitution !== true && item.open !== true && item.opaque !== true && (item.commands?.length ?? 0) === 0
  const introducesCommand = (word) => CONTROL_PREFIXES.has(word) || ARITH_INTRO.has(word)
  // `((` is the arithmetic command only where a command word is legal, and
  // after `for` where it is the loop header. `echo ((` is still an argument.
  const arithmeticHere = () => {
    if (tokenQuoted || tokenOpen || tokenOpaque || tokenCommands.length > 0) return false
    const words = []
    for (const item of current.tokens) {
      if (!plainWord(item)) return false
      words.push(item.text)
    }
    if (token !== '') words.push(token)
    if (words.length === 0) return true
    const head = words.slice(0, -1)
    if (!head.every(introducesCommand)) return false
    const last = words[words.length - 1]
    return last === 'for' || introducesCommand(last)
  }
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]
    if (escapedFrom !== null) {
      token += char
      if (escapedFrom !== "'") tokenSingleQuoted = false
      quote = escapedFrom
      escapedFrom = null
      continue
    }
    if (quote !== null) {
      if (quote === "$'") {
        if (char === "'") { quote = null; tokenQuoted = true; continue }
        if (char !== '\\') { token += char; continue }
        const decoded = readAnsiEscape(command, i)
        if (decoded.unclosed) { tokenOpen = true; break }
        i = decoded.index
        if (decoded.opaque) tokenOpaque = true
        else token += decoded.text
        continue
      }
      if (char === quote) { quote = null; tokenQuoted = true; continue }
      if (powershell && char === '`' && quote !== "'") {
        const skipped = skipBreak(i)
        tokenSingleQuoted = false
        if (skipped !== undefined) { i = skipped; continue }
        if (/[nrt]/.test(command[i + 1] ?? '')) tokenWhitespaceEscape = true
        else if (/[0abefuv]/.test(command[i + 1] ?? '')) tokenOpaque = true
        escapedFrom = quote
        quote = null
        continue
      }
      // Inside bash double quotes only `$`, backtick, `"`, `\` and newline are escaped.
      if (!windows && quote === '"' && char === '\\') {
        const next = command[i + 1]
        const skipped = skipBreak(i)
        tokenSingleQuoted = false
        if (skipped !== undefined) { i = skipped; continue }
        if (next === '$' || next === '`' || next === '"' || next === '\\') {
          escapedFrom = quote
          quote = null
          continue
        }
        token += char
        continue
      }
      // $(...) and `...` keep their own quotes. An inner " must not close the
      // outer string, or the substitution is split and a delete inside it is missed.
      // ${...} is the same: a quote or ) inside the expansion belongs to it.
      if (!windows && quote === '"' && char === '$' && command[i + 1] === '{') {
        i = takeParam(i, true)
        continue
      }
      if (!windows && quote === '"' && char === '$' && command[i + 1] === '(' && command[i + 2] === '(') {
        i = takeArith(i, true)
        continue
      }
      if (quote === '"' && ((char === '$' && command[i + 1] === '(') || (!windows && char === '`'))) {
        i = takeSubstitution(i, true)
        continue
      }
      token += char
      if (quote === '"') tokenSingleQuoted = false
      continue
    }
    if (char === '\r' || char === '\n') {
      pushSegment()
      if (pendingHeredocs.length > 0 && (char === '\n' || command[i + 1] !== '\n')) {
        let start = i + 1
        for (const heredoc of pendingHeredocs.splice(0)) {
          const body = readHeredocBody(command, start, heredoc)
          Object.assign(heredoc, body)
          start = body.end
        }
        i = start - 1
      }
      continue
    }
    if (powershell && char === '<' && command[i + 1] === '#') {
      pushToken()
      i += 2
      while (i < command.length && !(command[i] === '#' && command[i + 1] === '>')) i += 1
      if (i < command.length && command[i] === '#' && command[i + 1] === '>') i += 1
      continue
    }
    if (tool !== 'cmd' && char === '#' && token === '' && !tokenQuoted) {
      while (i + 1 < command.length && command[i + 1] !== '\n' && command[i + 1] !== '\r') i += 1
      continue
    }
    if (!windows && char === '$' && command[i + 1] === "'") {
      quote = "$'"
      tokenQuoted = true
      tokenQuoteAt ??= token.length
      tokenBraceText += '\0'
      i += 1
      continue
    }
    // $"..." is a localized string. It quotes like "...", without a leading '$'.
    if (!windows && char === '$' && command[i + 1] === '"') {
      quote = '"'
      tokenQuoted = true
      tokenQuoteAt ??= token.length
      tokenSingleQuoted = false
      tokenBraceText += '\0'
      i += 1
      continue
    }
    if (powershell && char === '@' && (command[i + 1] === "'" || command[i + 1] === '"')
      && ((token === '' && !tokenQuoted) || /[=,[:+(]$/.test(token))) {
      const hereString = readPowerShellHereString(command, i)
      if (hereString !== undefined) {
        tokenQuoted = true
        tokenQuoteAt ??= token.length
        tokenBraceText += '\0'
        if (command[i + 1] === '"') tokenSingleQuoted = false
        token += hereString.text
        tokenCommands.push(...hereString.commands)
        if (hereString.open) tokenOpen = true
        if (hereString.opaque) tokenOpaque = true
        if (hereString.whitespaceEscape) tokenWhitespaceEscape = true
        i = hereString.end
        continue
      }
    }
    if (char === "'" && (tool === 'cmd' || (powershell && token !== '' && !tokenQuoted))) {
      token += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      tokenQuoted = true
      tokenQuoteAt ??= token.length
      tokenBraceText += '\0'
      if (char === '"') tokenSingleQuoted = false
      continue
    }
    if (powershell && char === '`') {
      const skipped = skipBreak(i)
      tokenSingleQuoted = false
      if (skipped !== undefined) { i = skipped; continue }
      if (/[nrt]/.test(command[i + 1] ?? '')) tokenWhitespaceEscape = true
      else if (/[0abefuv]/.test(command[i + 1] ?? '')) tokenOpaque = true
      tokenEscaped = true
      i += 1
      if (i < command.length) token += command[i]
      continue
    }
    if (!windows && char === '\\') {
      const skipped = skipBreak(i)
      tokenSingleQuoted = false
      if (skipped !== undefined) { i = skipped; continue }
      tokenEscaped = true
      tokenBraceText += '\0'
      i += 1
      if (i < command.length) token += command[i]
      continue
    }
    // Unquoted backticks are one substitution, spaces included. pwsh uses ` as an escape.
    if (!windows && char === '`') {
      i = takeSubstitution(i, false)
      continue
    }
    if ((!windows || powershell) && char === '$' && command[i + 1] === '(') {
      i = !windows && command[i + 2] === '(' ? takeArith(i, false) : takeSubstitution(i, false)
      continue
    }
    if (!windows && char === '$' && command[i + 1] === '{') {
      i = takeParam(i, false)
      continue
    }
    if ((windows ? /\s/ : SHELL_WHITE).test(char)) { pushToken(); continue }
    if (!windows && (char === '<' || char === '>') && command[i + 1] === '(') {
      const end = substitutionEnd(command, i, { windows, powershell })
      tokenProcess = true
      tokenSingleQuoted = false
      if (end === -1) {
        tokenOpen = true
        token += command.slice(i)
        break
      }
      tokenCommands.push(command.slice(i + 2, end))
      token += command.slice(i, end + 1)
      i = end
      continue
    }
    if (char === '>' || char === '<' || (!windows && command.startsWith('&>', i))) {
      const explicitFd = !redirecting && char !== '&' && !tokenEscaped && !tokenQuoted && /^\d+$/.test(token) ? Number(token) : undefined
      if (explicitFd !== undefined) resetToken()
      else pushToken()
      const fd = explicitFd ?? (char === '<' ? 0 : 1)
      redirecting = { fd }
      if (!windows && command.startsWith('<<', i)) {
        if (command[i + 2] === '<') {
          i += 2
          redirecting.herestring = true
        } else {
          const stripTabs = command[i + 2] === '-'
          const delimiter = readHeredocDelimiter(command, i + (stripTabs ? 3 : 2))
          const heredoc = { ...delimiter, stripTabs, open: true }
          current.redirections.push({ text: '', heredoc, fd })
          redirecting = undefined
          if (delimiter === undefined) break
          pendingHeredocs.push(heredoc)
          i = delimiter.end - 1
          continue
        }
      } else if (!windows) {
        const operator = /^(?:&>>|>&|<&|>\||<>|>>|&>)/.exec(command.slice(i, i + 3))?.[0]
        if (operator !== undefined) {
          redirecting.duplicate = operator === '<&' || operator === '>&'
          redirecting.stderr = operator.startsWith('&')
          i += operator.length - 1
        }
      }
      continue
    }
    if (!windows && char === '(' && command[i + 1] === '(' && arithmeticHere()) {
      if (token !== '') pushToken()
      const span = arithSpan(command, i - 1, { windows, powershell, inDoubleQuote: false })
      if (span.kind !== 'sub') {
        tokenSingleQuoted = false
        if (span.kind === 'arith') {
          token += command.slice(i, span.end + 1)
          adopt(span)
          tokenArithmetic = true
          i = span.end
        } else {
          tokenOpen = true
          token += command.slice(i)
          adopt(span)
          i = command.length - 1
        }
        pushToken()
        continue
      }
    }
    if (powershell && char === '&' && command[i + 1] !== '&'
      && current.tokens.length === 0 && token === '' && !tokenQuoted) {
      current.tokens.push({ text: '&', psCall: true })
      continue
    }
    if (char === '|' || char === '&') {
      const next = command[i + 1]
      const separator = char === next || (char === '|' && next === '&') ? char + command[++i] : char
      pushSegment(separator)
      continue
    }
    if (char === ';' || char === '(' || char === ')') { pushSegment(char); continue }
    // PowerShell script blocks do not require whitespace around `{` or `}`
    // (e.g. `& {Remove-Item foo.txt}`, `ForEach-Object {Remove-Item $_.FullName}`),
    // so split unquoted braces unconditionally except `${...}` braced variables.
    if ((char === '{' || char === '}')
      && (powershell ? !(char === '{' && token.endsWith('$')) : (token === '' && !tokenQuoted && wordEdge(command[i + 1])))) {
      pushSegment(char)
      continue
    }
    // a[sub]= and a[sub]+= evaluate sub as arithmetic. echo foo[bar does not.
    if (!windows && char === '[' && !tokenQuoted && tokenCommands.length === 0 && !tokenOpen && !tokenOpaque
      && /^[A-Za-z_][A-Za-z0-9_]*$/.test(token)) {
      const sub = skipSubscript(command, i, { windows, powershell, inDoubleQuote: false })
      if (sub.end !== -1) {
        const plus = command.startsWith('+=', sub.end)
        if (plus || command[sub.end] === '=') {
          const op = plus ? 2 : 1
          token += command.slice(i, sub.end + op)
          adopt(sub)
          tokenSingleQuoted = false
          tokenAssignment = true
          i = sub.end + op - 1
          continue
        }
      }
    }
    tokenSingleQuoted = false
    token += char
    tokenBraceText += char
  }
  if (quote !== null) tokenOpen = true
  pushSegment()
  return segments
}

// `NAME=`, `NAME+=`, and `a[sub]=` / `a[sub]+=` are prefixes, not the command.
function assignmentPrefix(token) {
  return token?.assignment === true || /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(token?.text ?? '')
}

const controlWord = token => !token.quoted && !token.escaped && CONTROL_PREFIXES.has(token.text)

function dynamicTimingWord(token) {
  return !token || token.braceExpansion || token.substitution || token.opaque || token.open || token.activeGlob
}

const hostSignals = new Set(Object.values(constants.signals))

function literalDuration(text) {
  return /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[smhd]?$/.test(text) && Number.isFinite(Number.parseFloat(text))
}

// Native time opens its report before launching the command. A host move
// cannot reproduce that precondition, even after a writable-file check.
function uncertainTiming(name, tokens, i, width) {
  const option = tokens[i].text
  if (name === 'time') return /^--output(?:=|$)|^-[apqv]*o/.test(option)
  const match = /^(?:--(signal|kill-after)(?:=|$)|-v*([sk]))(.*)$/.exec(option)
  if (!match) return false
  const value = width === 2 ? tokens[i + 1].text : match[3]
  if (match[1] === 'kill-after' || match[2] === 'k') return !literalDuration(value)
  if (/^\d+$/.test(value)) return !hostSignals.has(Number(value))
  return !Object.hasOwn(constants.signals, `SIG${value.toUpperCase().replace(/^SIG/, '')}`)
}

function timingOptionWidth(name, option) {
  const timeout = name === 'timeout'
  if (option.startsWith('--')) {
    const [flag, value] = option.split('=', 2)
    const switches = timeout ? ['--foreground', '--preserve-status', '--verbose'] : ['--append', '--portability', '--quiet', '--verbose']
    const values = timeout ? ['--kill-after', '--signal'] : ['--format', '--output']
    if (values.includes(flag)) return value === undefined ? 2 : 1
    return value === undefined && switches.includes(flag) ? 1 : 0
  }
  for (let j = 1; j < option.length; j += 1) {
    if ((timeout ? 'ks' : 'fo').includes(option[j])) return j + 1 === option.length ? 2 : 1
    if (!(timeout ? 'v' : 'apqv').includes(option[j])) return 0
  }
  return 1
}

function peel(tokens, tool) {
  let i = 0
  let sawExec = false
  while (i < tokens.length) {
    const text = tokens[i].text
    if (assignmentPrefix(tokens[i])) { i += 1; continue }
    const name = commandName(text)
    if (controlWord(tokens[i])) { i += 1; continue }
    if (name === 'sudo') {
      i += 1
      let chdir = false
      while (i < tokens.length && tokens[i].text.startsWith('-')) {
        const option = tokens[i].text
        if (option === '--') { i += 1; break }
        const long = option.startsWith('--')
        const flag = long ? option.split('=')[0] : option.slice(0, 2)
        const attached = long ? option.includes('=') : option.length > 2
        if (SUDO_VALUE_OPTIONS.has(flag)) {
          if (!attached && tokens[i + 1] === undefined) return { problem: `missing value for sudo option ${flag}` }
          chdir ||= flag === '-D' || flag === '--chdir' || flag === '-R' || flag === '--chroot'
          i += attached ? 1 : 2
        } else if (SUDO_FLAGS.has(option) || option.startsWith('--preserve-env=')
          || (!long && /^-[AbEHknPS]+$/.test(option))) {
          i += 1
        } else {
          return { problem: `unsupported sudo option ${flag}` }
        }
      }
      if (chdir) return { name: 'sudo', wrap: 'chdir', rest: tokens.slice(i), token: tokens[i] }
      continue
    }
    if (name === 'command' || name === 'builtin' || name === 'nohup' || name === 'exec') {
      const start = i
      if (name === 'exec') sawExec = true
      i += 1
      while (i < tokens.length && tokens[i].text.startsWith('-') && tokens[i].text !== '-') {
        const option = tokens[i].text
        if (option === '--') { i += 1; break }
        if (name === 'command' && /^-[pvV]*[vV][pvV]*$/.test(option)) {
          return { name, rest: tokens.slice(start + 1), token: tokens[start] }
        }
        i += name === 'exec' && /^-[cl]*a$/.test(option) ? 2 : 1
      }
      continue
    }
    if (name === 'nice' || name === 'time') {
      const bareTime = name === 'time' && text === 'time' && !tokens[i].quoted && !tokens[i].escaped
        && tokens.slice(0, i).every(controlWord)
      i += 1
      if (bareTime && ['sh', 'dash', 'ash', 'zsh', 'ksh'].includes(tool) && tokens[i]?.text.startsWith('-') && tokens[i].text !== '-p') {
        return { problem: 'time options depend on the shell; use an explicit executable path' }
      }
      if (bareTime && tool === 'bash') {
        if (tokens[i]?.text === '-p') i += 1
        if (tokens[i]?.text === '--') i += 1
        continue
      }
      let writesReport = false
      while (i < tokens.length && tokens[i].text.startsWith('-') && tokens[i].text !== '-') {
        const option = tokens[i].text
        if (option === '--') { i += 1; break }
        const width = name === 'nice' ? (/^(-n|--adjustment)$/.test(option) ? 2 : 1) : timingOptionWidth(name, option)
        if (!width || i + width > tokens.length) return { problem: 'unsupported or incomplete timing option' }
        if (name === 'time' && (dynamicTimingWord(tokens[i]) || (width === 2 && dynamicTimingWord(tokens[i + 1])))) {
          return { problem: 'a timing option can expand into multiple words' }
        }
        if (name === 'time') writesReport ||= uncertainTiming(name, tokens, i, width)
        i += width
      }
      if (writesReport) return { name, wrap: 'timing', rest: tokens.slice(i) }
      continue
    }
    if (name === 'timeout') {
      let uncertain = false
      i += 1
      while (i < tokens.length && tokens[i].text.startsWith('-') && tokens[i].text !== '-') {
        if (tokens[i].text === '--') { i += 1; break }
        const width = timingOptionWidth(name, tokens[i].text)
        if (!width || i + width > tokens.length) return { problem: 'unsupported or incomplete timeout option' }
        if (dynamicTimingWord(tokens[i]) || (width === 2 && dynamicTimingWord(tokens[i + 1]))) {
          return { problem: 'a timeout option can expand into multiple words' }
        }
        uncertain ||= uncertainTiming(name, tokens, i, width)
        i += width
      }
      if (dynamicTimingWord(tokens[i])) return { problem: 'a timeout duration is not literal' }
      uncertain ||= !literalDuration(tokens[i].text)
      i += 1
      const rest = tokens.slice(i)
      return { name, wrap: uncertain ? 'timing' : undefined, rest: rest[0]?.text === '--' ? rest.slice(1) : rest }
    }
    if (name === 'env') {
      i += 1
      let chdir = false
      let splitToken
      while (i < tokens.length) {
        const item = tokens[i].text
        if (item === '--') { i += 1; break }
        if (item === '-') { i += 1; continue }
        if (item.startsWith('-')) {
          let option
          let value
          if (item.startsWith('--')) {
            const at = item.indexOf('=')
            option = at < 0 ? item : item.slice(0, at)
            if (at >= 0) value = { ...tokens[i], text: item.slice(at + 1) }
            if (['--help', '--version'].includes(option) && value === undefined) return { name, rest: [] }
            if (['--ignore-environment', '--debug', '--null', '--list-signal-handling'].includes(option) && value === undefined) { i += 1; continue }
            if (['--default-signal', '--ignore-signal', '--block-signal'].includes(option)) { i += 1; continue }
            if (!['--chdir', '--split-string', '--unset', '--argv0'].includes(option)) return { problem: `unsupported env option ${option}` }
          } else {
            const cluster = /^-[iv0]*(?:([uCSa])([\s\S]*))?$/.exec(item)
            if (cluster === null) return { problem: `unsupported env option ${item}` }
            if (cluster[1] === undefined) { i += 1; continue }
            option = { C: '--chdir', S: '--split-string', u: '--unset', a: '--argv0' }[cluster[1]]
            if (cluster[2] !== '') value = { ...tokens[i], text: cluster[2] }
          }
          i += 1
          value ??= tokens[i++]
          if (value === undefined) return { problem: `missing argument for env option ${option}` }
          if (option === '--split-string') { splitToken = value; break }
          if (option === '--chdir') chdir = true
          continue
        }
        if (assignmentPrefix(tokens[i])) { i += 1; continue }
        break
      }
      // -C runs in another directory and -S re-parses a string. Either one hides
      // the path this module would resolve, so the caller refuses a delete there.
      if (splitToken !== undefined) return { name: 'env', wrap: 'split', splitToken, rest: tokens.slice(i) }
      if (chdir) return { name: 'env', wrap: 'chdir', rest: tokens.slice(i), token: tokens[i] }
      continue
    }
    return { name, rest: tokens.slice(i + 1), token: tokens[i] }
  }
  return { name: undefined, rest: [], token: undefined, ...(sawExec ? { execOnly: true } : {}) }
}

function joinedScript(parts) {
  return {
    text: parts.map(token => token.text).join(' '),
    open: parts.some(token => token.open === true),
    opaque: parts.some(token => token.opaque === true),
  }
}

const PORTABLE_OPTIONS = new Set(['allexport', 'errexit', 'ignoreeof', 'monitor', 'noclobber', 'noexec', 'noglob', 'nounset', 'verbose', 'vi', 'xtrace'])
const BASH_OPTIONS = new Set(['braceexpand', 'emacs', 'errtrace', 'functrace', 'hashall', 'histexpand', 'history', 'keyword', 'physical', 'pipefail', 'posix', 'privileged'])
const BASH_SHOPT = new Set(['extglob', 'globstar', 'nullglob', 'failglob', 'dotglob', 'nocaseglob', 'expand_aliases'])

function nestedScriptSource(name, rest, outerTool) {
  if (name === 'cmd') {
    const at = rest.findIndex(token => /^\/[ck]/i.test(token.text))
    if (at === -1) return { stdin: true }
    if (rest.slice(at).some(token => token.substitution || token.opaque || token.open)) {
      return { problem: 'cmd arguments must be literal' }
    }
    // PowerShell forwards wildcard arguments to cmd; Bash may expand them first.
    if ((outerTool === 'pwsh' || outerTool === 'powershell') && /^\/[ck]$/i.test(rest[at].text)
      && at === 0 && /^dir$/i.test(rest[at + 1]?.text ?? '') && rest.length === at + 3) {
      const pattern = rest[at + 2]
      if (pattern.activeGlob
        && /^[\w.*?[\]\\:/ -]+$/.test(pattern.text)) return {}
    }
    if (rest.slice(at).some(token => token.activeGlob || token.braceExpansion)) {
      return { problem: 'cmd arguments can expand before the command is parsed' }
    }
    const parts = rest.slice(at + 1)
    if (rest[at].text.length > 2) parts.unshift({ ...rest[at], text: rest[at].text.slice(2) })
    if (parts.length > 1 && parts.some(part => /\s/.test(part.text))) {
      // Inspect argv directly. Joining decoded arguments would split a quoted filename.
      if (/^type$/i.test(parts[0].text) && parts.every(part => !/[&|<>^%!"()\r\n]/.test(part.text))) return {}
      return { problem: 'cmd argument boundaries cannot be preserved' }
    }
    return { token: joinedScript(parts) }
  }
  if (name === 'pwsh' || name === 'powershell') {
    // Windows PowerShell and pwsh also accept a single-segment `/` switch prefix
    // (e.g. /c, /ec, /file, /NoProfile); multi-segment paths like /dev/stdin stay paths.
    const normalizePsFlag = raw => (raw.startsWith('/') && raw.length > 1 && !raw.includes('/', 1) ? `-${raw.slice(1)}` : raw)
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]
      const colon = token.text.indexOf(':')
      const rawFlag = (colon < 0 ? token.text : token.text.slice(0, colon)).toLowerCase()
      const flag = normalizePsFlag(rawFlag)
      if (flag === '-' || !flag.startsWith('-')) {
        if (flag === '-' || stdinScriptOperand(token) || token.process) {
          return { stdin: stdinScriptOperand(token), process: token.process }
        }
        // Windows PowerShell 5.1 executes positional arguments as -Command (and
        // runs a bare .ps1 path directly); pwsh 7+ defaults positional args to -File.
        if (name === 'powershell' && !/^\S+\.ps1$/i.test(token.text)) {
          return { token: joinedScript(rest.slice(i)) }
        }
        return { problem: 'an encoded command or script file could not be checked, so it was not run' }
      }
      if (flag === '-ec' || (flag !== '-' && ('-encodedcommand'.startsWith(flag) || '-file'.startsWith(flag)))) {
        return { problem: 'an encoded command or script file could not be checked, so it was not run' }
      }
      if (flag === '-cwa' || flag === '-commandwithargs') {
        if (colon >= 0 || !rest[i + 1] || rest[i + 1].text === '-') return { problem: 'missing literal PowerShell script' }
        return { token: rest[i + 1] }
      }
      if (flag === '-c' || (flag.startsWith('-com') && '-command'.startsWith(flag))) {
        const parts = rest.slice(i + 1)
        if (colon >= 0) parts.unshift({ ...token, text: token.text.slice(colon + 1) })
        if (parts.length === 1 && parts[0].text === '-') return { stdin: true }
        return { token: joinedScript(parts) }
      }
      if (/^-(?:ep|ex|executionpolicy|if|inputformat|of|outputformat|w|windowstyle|v|version|custompipename)$/.test(flag)) {
        if (colon < 0) {
          const nextToken = rest[++i]
          if (!nextToken || normalizePsFlag(nextToken.text.toLowerCase()).startsWith('-')) {
            return { problem: 'missing PowerShell option value' }
          }
        }
        continue
      }
      if (!/^-(?:nop|noprofile|noni|noninteractive|nologo|nol|noexit|noe|sta|mta|login)$/.test(flag) || colon >= 0) {
        return { problem: 'unknown or context-changing PowerShell option' }
      }
    }
    return { stdin: true }
  }
  let stdin = false
  let hasCommand = false
  let noexec = false
  let interactive = false
  let shortSeen = false
  const missing = { problem: 'a nested shell is missing its command operand' }
  const finish = source => (noexec ? { ...source, noexec: true, interactive } : source)
  const operand = token => finish(hasCommand ? (token === undefined ? missing : { token })
    : { stdin: stdin || stdinScriptOperand(token), process: token?.process })
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]
    const { text } = token
    if (text === '--' || text === '-' || text === '+') return operand(rest[i + 1])
    if (shortSeen && text.startsWith('--')) return { problem: 'a long option follows short shell flags' }
    if (text === '--command') { hasCommand = true; continue }
    if (text === '--rcfile' || text === '--init-file') {
      if (rest[++i] === undefined) return { problem: `missing value for nested shell option ${text}` }
      continue
    }
    if (text === '--help' || text === '--version') return finish({})
    if (/^--(?:debugger|dump-po-strings|dump-strings|login|noediting|noprofile|norc|posix|pretty-print|restricted|verbose)$/.test(text)) continue
    if (!text.startsWith('-') && !text.startsWith('+')) return operand(token)
    const attached = /^-[a-zA-Z]*?c([\s\S]+)$/.exec(text)
    if (attached !== null && token.quoteAt === text.length - attached[1].length) {
      const cluster = text.slice(1, text.length - attached[1].length)
      if (/[oOi]/.test(cluster)) return { problem: 'ambiguous attached shell command' }
      if (cluster.includes('n')) noexec = true
      return finish({ token: { ...token, text: attached[1] } })
    }
    const shortFlags = /^[+-]([abcefghiklmnoprstuvxBCEHOPT]+)$/.exec(text)
    if (shortFlags === null) {
      return { problem: `unsupported nested shell option ${text}` }
    }
    const flags = shortFlags[1]
    const enable = text.startsWith('-')
    shortSeen = true
    if (/^[+-][a-zA-Z]*?o(?:no[a-z]+|errexit|pipefail|vi|emacs)$/.test(text)) {
      return { problem: 'attached option names depend on the shell' }
    }
    for (const flag of flags) {
      if (flag === 'n') noexec = enable
      if (flag === 'i') interactive = true
      if (flag === 'c' && enable) hasCommand = true
      if (flag === 's' && enable) stdin = true
      if (flag !== 'o' && flag !== 'O') continue
      if (name === 'bash' && flags === 'o' && i === rest.length - 1 && !hasCommand) break
      const value = rest[++i]
      if (!value || /^[+-]/.test(value.text) || value.opaque || value.open || value.substitution) {
        return { problem: 'missing or ambiguous nested shell option value' }
      }
      const supported = flag === 'O' ? name === 'bash' && BASH_SHOPT.has(value.text)
        : PORTABLE_OPTIONS.has(value.text) || (name === 'bash' && BASH_OPTIONS.has(value.text))
      if (!supported) return { problem: 'unsupported nested shell option value' }
      if (flag === 'o' && value.text === 'noexec') noexec = enable
    }
  }
  return hasCommand ? finish(missing) : finish({ stdin: true })
}

function stdinScriptOperand(token) {
  return token === undefined || ['-', '/dev/stdin', '/dev/fd/0', '/proc/self/fd/0'].includes(token.text)
}

function interpreterScriptSource(name, rest) {
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]
    const { text } = token
    const operand = text === '--' || ((name === 'deno' || name === 'bun') && text === 'run') ? rest[i + 1] : token
    if (text === '--' || text === '-' || !text.startsWith('-')) {
      return { stdin: stdinScriptOperand(operand), process: operand?.process }
    }
    if (name.startsWith('python')) {
      if (text === '-W' || text === '-X') i += 1
      else if (/^-[a-zA-Z]*[cm]/.test(text) && !/^-[WX]/.test(text)) return {}
    } else if (/^(?:--eval(?:=|$)|--print(?:=|$)|-[eE])/.test(text)
      || ((name === 'node' || name === 'nodejs') && text.startsWith('-p'))
      || (name === 'php' && /^-[rf]/.test(text))) {
      return {}
    } else if (/^(?:--(?:input-type|require|import|loader|experimental-loader|conditions|env-file|env-file-if-exists|icu-data-dir|openssl-config|redirect-warnings|diagnostic-dir|inspect-port|debug-port|experimental-config-file|watch-path|test-name-pattern|test-skip-pattern|test-reporter|test-reporter-destination)|-[IMrC])$/.test(text)) {
      i += 1
    }
  }
  return { stdin: true }
}

function stdinRedirect({ redirections, piped, groupInput }, inheritedStdin) {
  const opaque = { opaqueInput: true }
  const input = piped ? opaque : inheritedStdin
  const initial = groupInput ? stdinRedirect({ redirections: groupInput }, input) : input
  if (!redirections?.length) return initial
  const sources = new Map()
  if (initial !== undefined) sources.set(0, initial)
  for (const redirect of redirections) {
    if (redirect.herestring || redirect.heredoc) sources.set(redirect.fd, redirect)
    else if (redirect.duplicate && /^\d+-?$/.test(redirect.text)) {
      const source = Number.parseInt(redirect.text, 10)
      const payload = sources.has(source) ? sources.get(source) : opaque
      if (redirect.text.endsWith('-')) sources.delete(source)
      sources.set(redirect.fd, payload)
    } else {
      sources.set(redirect.fd, redirect.duplicate && redirect.text === '-' ? undefined : opaque)
      if (redirect.stderr) sources.set(2, opaque)
    }
  }
  return sources.get(0)
}

// A nested script whose command word is only a command substitution is the
// substitution's output. That text is not the literal that was classified.
function literalCommandWords(script, tool) {
  for (const segment of scanCommand(script, tool)) {
    const tokens = segment.tokens ?? []
    if (tokens.length === 0 || isSyntaxMarker(tokens)) continue
    const command = peel(tokens, tool).token
    if (command === undefined || command.arithmetic === true) continue
    if (command.substitution === true || command.open === true || command.opaque === true || (command.commands?.length ?? 0) > 0) return false
  }
  return true
}

function shellStyle(tool, verb) {
  if (tool === 'pwsh' || tool === 'powershell' || PS_VERBS.has(verb)) return 'ps'
  if (tool === 'cmd' || CMD_VERBS.has(verb)) return 'cmd'
  return 'unix'
}

const PARAM_SPECIAL = new Set(['*', '@', '#', '?', '-', '$', '!', '0'])
const PARAM_SAFE_TWO = new Set([':-', ':=', ':?', ':+'])
const PARAM_SENSITIVE_TWO = new Set(['##', '%%', '//', '^^', ',,'])

function expansionCtx(ctx, inDoubleQuote) {
  return {
    windows: ctx?.windows === true,
    powershell: ctx?.powershell === true,
    inDoubleQuote: inDoubleQuote === true,
    expandInQuotes: ctx?.expandInQuotes === true,
  }
}

function pushSpan(into, span) {
  if (span.commands) into.commands.push(...span.commands)
  if (span.open) into.open = true
  if (span.opaque) into.opaque = true
}

function readCommandSubst(text, start, ctx) {
  const end = substitutionEnd(text, start, ctx)
  if (end === -1 || end <= start) return { end: -1, commands: [], open: true, opaque: false }
  const tick = text[start] === '`'
  let inner = text.slice(start + (tick ? 1 : 2), end)
  if (tick) inner = unescapeBacktick(inner, ctx.inDoubleQuote === true)
  return { end, commands: [inner], open: false, opaque: false }
}

// ${...}, $(...), $((...)), and backticks. Null when `start` is not one of those.
function absorbExpansion(text, start, ctx) {
  if (ctx.windows) return null
  const char = text[start]
  if (char === '`') return readCommandSubst(text, start, ctx)
  if (char !== '$') return null
  if (text[start + 1] === '{') return scanParam(text, start, ctx)
  if (text[start + 1] !== '(') return null
  if (text[start + 2] !== '(') return readCommandSubst(text, start, ctx)
  const span = arithSpan(text, start, ctx)
  if (span.kind === 'sub') return readCommandSubst(text, start, ctx)
  if (span.kind !== 'arith') return { end: -1, commands: span.commands ?? [], open: true, opaque: span.opaque === true }
  return { end: span.end, commands: span.commands, open: span.open, opaque: span.opaque }
}

function absorbInto(text, index, ctx, into) {
  const nested = absorbExpansion(text, index, ctx)
  if (!nested) return null
  pushSpan(into, nested)
  if (nested.end === -1 || nested.end <= index) return -1
  return nested.end
}

// $((expr)) closes on a doubled ) at parenthesis depth zero. A single ) there
// is $( (...) ... ), not arithmetic. `case` is an arithmetic name, not a shell case.
// Quotes in the expression follow double-quote rules: '...' and $'...' still expand.
function arithSpan(text, start, ctx) {
  const into = { commands: [], open: false, opaque: false }
  let depth = 0
  let quote = null
  const nestedCtx = (inDoubleQuote) => ({ ...expansionCtx(ctx, inDoubleQuote), expandInQuotes: true })
  for (let j = start + 3; j < text.length; j += 1) {
    const char = text[j]
    if (quote === "$'") {
      if (char === '\\') {
        const at = noteAnsiEscape(text, j, into)
        if (at === -1) return { kind: 'open', ...into, open: true }
        j = at
        continue
      }
      const at = absorbInto(text, j, nestedCtx(false), into)
      if (at === -1) return { kind: 'open', ...into, open: true }
      if (at !== null) { j = at; continue }
      if (char === "'") quote = null
      continue
    }
    if (quote === "'") {
      const at = absorbInto(text, j, nestedCtx(false), into)
      if (at === -1) return { kind: 'open', ...into, open: true }
      if (at !== null) { j = at; continue }
      if (char === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (char === '\\') {
        const next = text[j + 1]
        if (next === '$' || next === '`' || next === '"' || next === '\\' || next === '\n' || next === '\r') j += 1
        continue
      }
      const at = absorbInto(text, j, nestedCtx(true), into)
      if (at === -1) return { kind: 'open', ...into, open: true }
      if (at !== null) { j = at; continue }
      if (char === '"') quote = null
      continue
    }
    if (char === '\\') { j += 1; continue }
    if (char === '$' && text[j + 1] === "'") { quote = "$'"; j += 1; continue }
    const at = absorbInto(text, j, nestedCtx(false), into)
    if (at === -1) return { kind: 'open', ...into, open: true }
    if (at !== null) { j = at; continue }
    if (char === '"' || char === "'") { quote = char; continue }
    if (char === '(') { depth += 1; continue }
    if (char === ')') {
      if (depth > 0) { depth -= 1; continue }
      if (text[j + 1] === ')') return { kind: 'arith', end: j + 1, ...into }
      return { kind: 'sub' }
    }
  }
  return { kind: 'open', ...into, open: true }
}

function isParamNameChar(char) {
  return char !== undefined && /[A-Za-z0-9_]/.test(char)
}

// [subscript] is arithmetic. Quotes hide `]`, but $(...) still runs inside them,
// and $'...' is decoded before that expansion.
function skipSubscript(text, start, ctx) {
  const into = { commands: [], open: false, opaque: false }
  let quote = null
  let depth = 1
  const nested = (inDoubleQuote) => ({ ...expansionCtx(ctx, inDoubleQuote), expandInQuotes: true })
  for (let j = start + 1; j < text.length; j += 1) {
    const char = text[j]
    if (quote === "$'") {
      if (char === '\\') {
        const at = noteAnsiEscape(text, j, into)
        if (at === -1) return { end: -1, ...into, open: true }
        j = at
        continue
      }
      const at = absorbInto(text, j, nested(false), into)
      if (at === -1) return { end: -1, ...into, open: true }
      if (at !== null) { j = at; continue }
      if (char === "'") quote = null
      continue
    }
    if (quote === "'") {
      const at = absorbInto(text, j, nested(false), into)
      if (at === -1) return { end: -1, ...into, open: true }
      if (at !== null) { j = at; continue }
      if (char === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (char === '\\') {
        const next = text[j + 1]
        if (next === '$' || next === '`' || next === '"' || next === '\\' || next === '\n' || next === '\r') j += 1
        continue
      }
      const at = absorbInto(text, j, nested(true), into)
      if (at === -1) return { end: -1, ...into, open: true }
      if (at !== null) { j = at; continue }
      if (char === '"') quote = null
      continue
    }
    if (char === '\\') { j += 1; continue }
    if (char === '$' && text[j + 1] === "'") { quote = "$'"; j += 1; continue }
    if (char === '"' || char === "'") { quote = char; continue }
    const at = absorbInto(text, j, nested(ctx.inDoubleQuote === true), into)
    if (at === -1) return { end: -1, ...into, open: true }
    if (at !== null) { j = at; continue }
    if (char === '[') { depth += 1; continue }
    if (char === ']') {
      depth -= 1
      if (depth === 0) return { end: j + 1, ...into }
    }
  }
  return { end: -1, ...into, open: true }
}

// ${ cmd; } and ${|cmd;} (bash 5.3, ksh) are scripts. `}` closes only in command
// position, same as substitutionEnd: after a separator, a compound word, or
// fi/done/esac, and not inside a case pattern. `{` `}` groups nest only there,
// and a case pattern's `)` does not close a subshell.
function balancedBrace(text, start) {
  let paren = 0
  let quote = null
  let word = ''
  let wordComplex = false
  let commandStart = true
  const cases = []
  const braces = []
  const ctx = { windows: false, powershell: false }
  const topCase = () => cases[cases.length - 1]
  const finishWord = () => {
    if (word === '' && !wordComplex) return 0
    const value = { text: word, complex: wordComplex }
    word = ''
    wordComplex = false
    const top = topCase()
    if (!value.complex && value.text === 'case' && commandStart && (top === undefined || top.depth !== paren || top.phase === 'body')) {
      cases.push({ phase: 'subject', depth: paren, started: false })
      commandStart = false
      return 0
    }
    if (top !== undefined && top.depth === paren && top.phase === 'subject') {
      top.phase = 'need-in'
      commandStart = false
      return 0
    }
    if (top !== undefined && top.depth === paren && top.phase === 'need-in') {
      if (value.complex || value.text !== 'in') return -1
      top.phase = 'pattern'
      top.started = false
      commandStart = false
      return 0
    }
    if (top !== undefined && top.depth === paren && !value.complex && value.text === 'esac'
      && ((top.phase === 'pattern' && !top.started) || (top.phase === 'body' && commandStart))) {
      cases.pop()
      commandStart = true
      return 0
    }
    if (top !== undefined && top.depth === paren && top.phase === 'pattern') {
      top.started = true
      commandStart = false
      return 0
    }
    if (commandStart && !value.complex && COMPOUND_STARTERS.has(value.text)
      && (top === undefined || top.depth !== paren || top.phase === 'body')) {
      commandStart = true
      return 0
    }
    if (commandStart && !value.complex && TERMINATORS.has(value.text)
      && (top === undefined || top.depth !== paren || top.phase === 'body')) {
      commandStart = true
      return 0
    }
    commandStart = false
    return 0
  }
  const commandWord = () => commandStart && word === '' && !wordComplex
  // After `;;` commandStart is true, but the next word is a pattern: `{` and `}`
  // there are patterns (`{)`, `})`), not a group.
  const inPattern = () => {
    const top = topCase()
    return top !== undefined && top.depth === paren && top.phase === 'pattern'
  }
  let begin = start
  if (text[begin] === '|') begin += 1
  for (let i = begin; i < text.length; i += 1) {
    const char = text[i]
    if (quote === "$'") {
      if (char === '\\') { i += 1; continue }
      if (char === "'") quote = null
      continue
    }
    if (quote === "'") {
      if (char === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (char === '\\') {
        const next = text[i + 1]
        if (next === '$' || next === '`' || next === '"' || next === '\\' || next === '\n' || next === '\r') i += 1
        continue
      }
      if (char === '$' && text[i + 1] === '{') {
        const end = paramEnd(text, i, { ...ctx, inDoubleQuote: true })
        if (end === -1 || end <= i) return -1
        i = end
        continue
      }
      if (char === '$' && text[i + 1] === '(' && text[i + 2] === '(') {
        const span = arithSpan(text, i, { ...ctx, inDoubleQuote: true })
        if (span.kind === 'arith') { i = span.end; continue }
        if (span.kind !== 'sub') return -1
      }
      if ((char === '$' && text[i + 1] === '(') || char === '`') {
        const end = substitutionEnd(text, i, ctx)
        if (end === -1 || end <= i) return -1
        i = end
        continue
      }
      if (char === '"') quote = null
      continue
    }
    if (char === '\\') { wordComplex = true; i += 1; continue }
    if (char === '#' && word === '' && !wordComplex && wordEdge(text[i - 1])) {
      while (i + 1 < text.length && text[i + 1] !== '\n' && text[i + 1] !== '\r') i += 1
      continue
    }
    if (char === '$' && text[i + 1] === "'") { quote = "$'"; wordComplex = true; i += 1; continue }
    if (char === '$' && text[i + 1] === '"') { quote = '"'; wordComplex = true; i += 1; continue }
    if (char === '$' && text[i + 1] === '{') {
      const end = paramEnd(text, i, { ...ctx, inDoubleQuote: false })
      if (end === -1 || end <= i) return -1
      i = end
      wordComplex = true
      continue
    }
    if (char === '$' && text[i + 1] === '(' && text[i + 2] === '(') {
      const span = arithSpan(text, i, { ...ctx, inDoubleQuote: false })
      if (span.kind === 'arith') { i = span.end; wordComplex = true; continue }
      if (span.kind !== 'sub') return -1
    }
    if ((char === '$' && text[i + 1] === '(') || char === '`') {
      const end = substitutionEnd(text, i, ctx)
      if (end === -1 || end <= i) return -1
      i = end
      wordComplex = true
      continue
    }
    if (char === '"' || char === "'") { quote = char; wordComplex = true; continue }
    if (SHELL_WHITE.test(char)) {
      if (finishWord() === -1) return -1
      if (char === '\n' || char === '\r') {
        const top = topCase()
        if (top === undefined || top.phase === 'body' || top.depth !== paren) commandStart = true
      }
      continue
    }
    if (char === ';') {
      if (finishWord() === -1) return -1
      const top = topCase()
      if (top !== undefined && top.depth === paren && top.phase === 'body' && (text[i + 1] === ';' || text[i + 1] === '&')) {
        if (text[i + 1] === ';' && text[i + 2] === '&') i += 2
        else i += 1
        top.phase = 'pattern'
        top.started = false
        commandStart = true
        continue
      }
      commandStart = true
      continue
    }
    if (char === '|') {
      if (finishWord() === -1) return -1
      const top = topCase()
      if (top !== undefined && top.depth === paren && top.phase === 'pattern') continue
      if (text[i + 1] === '|') i += 1
      commandStart = true
      continue
    }
    if (char === '&') {
      if (finishWord() === -1) return -1
      if (text[i + 1] === '&') i += 1
      commandStart = true
      continue
    }
    if (char === '<' || char === '>') {
      if (finishWord() === -1) return -1
      continue
    }
    if (char === '(') {
      if (finishWord() === -1) return -1
      const top = topCase()
      if (top !== undefined && top.depth === paren && top.phase === 'pattern' && !top.started) {
        top.started = true
        continue
      }
      paren += 1
      commandStart = true
      continue
    }
    if (char === ')') {
      if (finishWord() === -1) return -1
      const top = topCase()
      if (top !== undefined && top.depth === paren && top.phase === 'pattern') {
        top.phase = 'body'
        top.started = false
        commandStart = true
        continue
      }
      if (paren > 0) paren -= 1
      commandStart = true
      continue
    }
    if (char === '{' && commandWord() && !inPattern() && wordEdge(text[i + 1])) {
      braces.push(paren)
      commandStart = true
      continue
    }
    if (char === '}' && commandWord() && wordEdge(text[i + 1])) {
      if (!inPattern() && braces.length > 0 && braces[braces.length - 1] === paren) {
        braces.pop()
        commandStart = true
        continue
      }
      if (braces.length === 0 && paren === 0 && cases.length === 0) return i
    }
    word += char
  }
  if (finishWord() === -1) return -1
  return -1
}

function paramHead(text, start, ctx) {
  const into = { commands: [], open: false, opaque: false }
  let i = start
  if ((text[i] === '#' || text[i] === '!') && (isParamNameChar(text[i + 1]) || PARAM_SPECIAL.has(text[i + 1]))) i += 1
  const nameAt = i
  if (text[i] >= '0' && text[i] <= '9') {
    while (text[i] >= '0' && text[i] <= '9') i += 1
  } else if (isParamNameChar(text[i])) {
    while (isParamNameChar(text[i])) i += 1
  } else if (PARAM_SPECIAL.has(text[i])) {
    i += 1
  }
  if (i === nameAt && (text[i] === '|' || SHELL_WHITE.test(text[i] ?? ''))) {
    const close = balancedBrace(text, i)
    if (close === -1) return { at: -1, kind: 'none', ...into, open: true }
    let script = text.slice(i, close)
    if (script.startsWith('|')) script = script.slice(1)
    into.commands.push(script)
    return { at: close, kind: 'none', ...into }
  }
  if (text[i] === '[') {
    const sub = skipSubscript(text, i, ctx)
    pushSpan(into, sub)
    if (sub.end === -1) return { at: -1, kind: 'none', ...into, open: true }
    i = sub.end
  }
  const two = text.slice(i, i + 2)
  if (PARAM_SAFE_TWO.has(two)) return { at: i + 2, kind: 'safe', ...into }
  if (PARAM_SENSITIVE_TWO.has(two)) return { at: i + 2, kind: 'sensitive', ...into }
  const one = text[i]
  if (one === '-' || one === '=' || one === '?' || one === '+') return { at: i + 1, kind: 'safe', ...into }
  if (one === ':') return { at: i + 1, kind: 'sensitive', arith: true, ...into }
  if (one === '#' || one === '%' || one === '/' || one === '^' || one === ',' || one === '@') {
    return { at: i + 1, kind: 'sensitive', ...into }
  }
  return { at: i, kind: 'none', ...into }
}

// Inside double quotes, ' is literal for ${parameter:-word} and the other
// default/alternate operators, so it neither hides $(...) nor the closing }.
// # % / and the other pattern operators quote ' differently in bash and POSIX
// sh; an unescaped ' fails closed. Substring :offset:length is arithmetic, so
// quotes there do not hide $(...). Those quotes still hide }.
function scanParam(text, start, ctx) {
  const into = { commands: [], open: false, opaque: false }
  if (text[start] !== '$' || text[start + 1] !== '{') return { end: -1, ...into, open: true }
  const head = paramHead(text, start + 2, ctx)
  pushSpan(into, head)
  if (head.at === -1) return { end: -1, ...into, open: true }
  const inDoubleQuote = ctx.inDoubleQuote === true
  const expandInQuotes = ctx.expandInQuotes === true || head.arith === true
  const literalSingle = inDoubleQuote && head.kind !== 'sensitive'
  const nested = (inDouble) => ({ ...expansionCtx(ctx, inDouble), expandInQuotes })
  let quote = null
  for (let i = head.at; i < text.length; i += 1) {
    const char = text[i]
    if (quote === "$'") {
      if (char === '\\') {
        if (expandInQuotes) {
          const at = noteAnsiEscape(text, i, into)
          if (at === -1) return { end: -1, ...into, open: true }
          i = at
          continue
        }
        i += 1
        continue
      }
      if (expandInQuotes) {
        const at = absorbInto(text, i, nested(false), into)
        if (at === -1) return { end: -1, ...into, open: true }
        if (at !== null) { i = at; continue }
      }
      if (char === "'") quote = null
      continue
    }
    if (quote === "'") {
      if (expandInQuotes) {
        const at = absorbInto(text, i, nested(false), into)
        if (at === -1) return { end: -1, ...into, open: true }
        if (at !== null) { i = at; continue }
      }
      if (char === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (!ctx.windows && char === '\\') { i += 1; continue }
      const at = absorbInto(text, i, nested(true), into)
      if (at === -1) return { end: -1, ...into, open: true }
      if (at !== null) { i = at; continue }
      if (char === '"') quote = null
      continue
    }
    if (!ctx.windows && char === '\\') {
      if (inDoubleQuote && head.kind === 'sensitive' && text[i + 1] === "'") into.opaque = true
      i += 1
      continue
    }
    if (!inDoubleQuote && !ctx.windows && char === '$' && text[i + 1] === "'") {
      quote = "$'"
      i += 1
      continue
    }
    if (char === '"') { quote = '"'; continue }
    if (char === "'") {
      if (literalSingle) continue
      if (inDoubleQuote && head.kind === 'sensitive') { into.opaque = true; continue }
      quote = "'"
      continue
    }
    const at = absorbInto(text, i, nested(inDoubleQuote), into)
    if (at === -1) return { end: -1, ...into, open: true }
    if (at !== null) { i = at; continue }
    if (char === '}') return { end: i, ...into }
  }
  return { end: -1, ...into, open: true }
}

// ${...} keeps its own quotes, escapes, and nested substitutions. A ) or " inside
// it must not close the surrounding $(...) or double quote. An unclosed ${ fails closed.
function paramEnd(text, start, ctx) {
  return scanParam(text, start, ctx ?? {}).end
}

// A `)` inside quotes, a comment, a case pattern, or behind an escape does not
// close `$(...)`. An unclosed case or PowerShell block comment fails closed.
function substitutionEnd(text, start, { windows, powershell }) {
  if (text[start] === '`') {
    for (let i = start + 1; i < text.length; i += 1) {
      if (!windows && text[i] === '\\') { i += 1; continue }
      if (text[i] === '`') return i
    }
    return -1
  }
  let depth = 1
  let quote = null
  let word = ''
  let wordComplex = false
  let commandStart = true
  const cases = []
  const pendingHeredocs = []
  const topCase = () => cases[cases.length - 1]
  const finishWord = () => {
    if (word === '' && !wordComplex) return 0
    const value = { text: word, complex: wordComplex }
    word = ''
    wordComplex = false
    if (windows) {
      commandStart = false
      return 0
    }
    const top = topCase()
    if (!value.complex && value.text === 'case' && commandStart && (top === undefined || top.depth !== depth || top.phase === 'body')) {
      cases.push({ phase: 'subject', depth, started: false })
      commandStart = false
      return 0
    }
    if (top !== undefined && top.depth === depth && top.phase === 'subject') {
      top.phase = 'need-in'
      commandStart = false
      return 0
    }
    if (top !== undefined && top.depth === depth && top.phase === 'need-in') {
      if (value.complex || value.text !== 'in') return -1
      top.phase = 'pattern'
      top.started = false
      commandStart = false
      return 0
    }
    if (top !== undefined && top.depth === depth && !value.complex && value.text === 'esac'
      && ((top.phase === 'pattern' && !top.started) || (top.phase === 'body' && commandStart))) {
      cases.pop()
      commandStart = true
      return 0
    }
    if (top !== undefined && top.depth === depth && top.phase === 'pattern') {
      top.started = true
      commandStart = false
      return 0
    }
    if (commandStart && !value.complex && COMPOUND_STARTERS.has(value.text)
      && (top === undefined || top.depth !== depth || top.phase === 'body')) {
      commandStart = true
      return 0
    }
    commandStart = false
    return 0
  }
  const closed = (index) => {
    if (cases.length > 0 || pendingHeredocs.length > 0) return -1
    return index
  }
  for (let i = start + 2; i < text.length && depth > 0; i += 1) {
    const char = text[i]
    if (quote === "$'") {
      if (char === '\\') { i += 1; continue }
      if (char === "'") quote = null
      continue
    }
    if (quote === "'") {
      if (char === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (powershell && char === '`') { i += 1; continue }
      if (!windows && char === '\\') {
        const next = text[i + 1]
        if (next === '$' || next === '`' || next === '"' || next === '\\' || next === '\n' || next === '\r') i += 1
        continue
      }
      // An inner substitution keeps its own quotes. Its " must not close this one.
      if (!windows && char === '$' && text[i + 1] === '{') {
        const end = paramEnd(text, i, { windows, powershell, inDoubleQuote: true })
        if (end === -1 || end <= i) return -1
        i = end
        continue
      }
      if (!windows && char === '$' && text[i + 1] === '(' && text[i + 2] === '(') {
        const span = arithSpan(text, i, { windows, powershell, inDoubleQuote: true })
        if (span.kind === 'arith') { i = span.end; continue }
        if (span.kind !== 'sub') return -1
      }
      if ((char === '$' && text[i + 1] === '(') || (!windows && char === '`')) {
        const end = substitutionEnd(text, i, { windows, powershell })
        if (end === -1) return -1
        i = end
        continue
      }
      if (char === '"') quote = null
      continue
    }
    if (powershell && char === '`') { wordComplex = true; i += 1; continue }
    if (!windows && char === '\\') { wordComplex = true; i += 1; continue }
    if (powershell && char === '<' && text[i + 1] === '#') {
      if (finishWord() === -1) return -1
      i += 2
      while (i < text.length && !(text[i] === '#' && text[i + 1] === '>')) i += 1
      if (i >= text.length) return -1
      i += 1
      continue
    }
    if (char === '#' && word === '' && !wordComplex && wordEdge(text[i - 1])) {
      while (i + 1 < text.length && text[i + 1] !== '\n' && text[i + 1] !== '\r') i += 1
      continue
    }
    if (!windows && char === '$' && text[i + 1] === "'") {
      quote = "$'"
      wordComplex = true
      i += 1
      continue
    }
    if (!windows && char === '$' && text[i + 1] === '{') {
      const end = paramEnd(text, i, { windows, powershell, inDoubleQuote: false })
      if (end === -1 || end <= i) return -1
      i = end
      wordComplex = true
      continue
    }
    if (!windows && char === '$' && text[i + 1] === '(' && text[i + 2] === '(') {
      const span = arithSpan(text, i, { windows, powershell, inDoubleQuote: false })
      if (span.kind === 'arith') { i = span.end; wordComplex = true; continue }
      if (span.kind !== 'sub') return -1
    }
    if ((char === '$' && text[i + 1] === '(') || (!windows && char === '`')) {
      const end = substitutionEnd(text, i, { windows, powershell })
      if (end === -1) return -1
      i = end
      wordComplex = true
      continue
    }
    if (powershell && char === '@' && (text[i + 1] === "'" || text[i + 1] === '"')
      && ((word === '' && !wordComplex) || /[=,[:+(]$/.test(word))) {
      const hereString = readPowerShellHereString(text, i)
      if (hereString !== undefined) {
        if (hereString.open) return -1
        wordComplex = true
        i = hereString.end
        continue
      }
    }
    if (char === "'" && powershell && word !== '' && !wordComplex) {
      word += char
      continue
    }
    if (char === '"' || char === "'") { quote = char; wordComplex = true; continue }
    if ((windows ? /\s/ : SHELL_WHITE).test(char)) {
      if (finishWord() === -1) return -1
      if (char === '\n' || char === '\r') {
        const top = topCase()
        if (top === undefined || top.phase === 'body' || top.depth !== depth) commandStart = true
        if (pendingHeredocs.length > 0 && (char === '\n' || text[i + 1] !== '\n')) {
          let bodyStart = i + 1
          for (const heredoc of pendingHeredocs.splice(0)) {
            const body = readHeredocBody(text, bodyStart, heredoc)
            if (body.open) return -1
            bodyStart = body.end
          }
          i = bodyStart - 1
        }
      }
      continue
    }
    if (char === ';') {
      if (finishWord() === -1) return -1
      const top = topCase()
      if (!windows && top !== undefined && top.depth === depth && top.phase === 'body' && (text[i + 1] === ';' || text[i + 1] === '&')) {
        if (text[i + 1] === ';' && text[i + 2] === '&') i += 2
        else i += 1
        top.phase = 'pattern'
        top.started = false
        commandStart = true
        continue
      }
      commandStart = true
      continue
    }
    if (char === '|') {
      if (finishWord() === -1) return -1
      const top = topCase()
      if (!windows && top !== undefined && top.depth === depth && top.phase === 'pattern') continue
      if (text[i + 1] === '|') i += 1
      commandStart = true
      continue
    }
    if (char === '&') {
      if (finishWord() === -1) return -1
      if (text[i + 1] === '&') i += 1
      commandStart = true
      continue
    }
    if (char === '<' || char === '>') {
      if (finishWord() === -1) return -1
      if (!windows && text.startsWith('<<', i)) {
        if (text[i + 2] === '<') i += 2
        else {
          const stripTabs = text[i + 2] === '-'
          const delimiter = readHeredocDelimiter(text, i + (stripTabs ? 3 : 2))
          if (delimiter === undefined) return -1
          pendingHeredocs.push({ ...delimiter, stripTabs })
          i = delimiter.end - 1
        }
      }
      continue
    }
    if (char === '(') {
      if (!windows && text[i + 1] === '(' && commandStart && word === '' && !wordComplex) {
        const span = arithSpan(text, i - 1, { windows, powershell, inDoubleQuote: false })
        if (span.kind === 'arith') { i = span.end; commandStart = false; continue }
        if (span.kind !== 'sub') return -1
      }
      if (finishWord() === -1) return -1
      const top = topCase()
      if (!windows && top !== undefined && top.depth === depth && top.phase === 'pattern' && !top.started) {
        top.started = true
        continue
      }
      depth += 1
      commandStart = true
      continue
    }
    if (char === ')') {
      if (finishWord() === -1) return -1
      const top = topCase()
      if (!windows && top !== undefined && top.depth === depth && top.phase === 'pattern') {
        top.phase = 'body'
        top.started = false
        commandStart = true
        continue
      }
      depth -= 1
      commandStart = true
      if (depth === 0) return closed(i)
      continue
    }
    word += char
  }
  if (finishWord() === -1) return -1
  return -1
}

// Substitutions are recorded while scanCommand still has quote state.
// Re-scanning the dequoted token text would pair quotes that were never together.
function segmentParts(segment) {
  return [...(segment?.tokens ?? []), ...(segment?.redirections ?? [])]
}

function refuseHeredocExpansion(heredoc, tool, depth) {
  if (heredoc.open) return refuse('a here-document was not closed, so it was not run')
  if (heredoc.quoted) return undefined
  const expanded = unfoldHeredocContinuations(heredoc.text)
  const into = { commands: [], open: false, opaque: false, substitution: true }
  for (let i = 0; i < expanded.length; i += 1) {
    if (expanded[i] === '\\' && /[\\$`]/.test(expanded[i + 1] ?? '')) { i += 1; continue }
    const end = absorbInto(expanded, i, { windows: false, inDoubleQuote: true }, into)
    if (end === -1) break
    if (end !== null) i = end
  }
  return refuseSubstitutions([into], tool, depth)
}

function refuseSubstitutions(tokens, tool, depth) {
  for (const token of tokens ?? []) {
    if (token.heredoc) {
      const hidden = refuseHeredocExpansion(token.heredoc, tool, depth)
      if (hidden !== undefined) return hidden
      continue
    }
    if (token.opaque === true) return refuse('a quoted string could not be read literally, so it was not run')
    if (token.substitution !== true) continue
    if (token.open === true) return refuse('a command substitution was not closed, so it was not run')
    for (const sub of token.commands ?? []) {
      const inner = classifyCommand(sub, { tool }, depth + 1)
      if (inner.action !== 'passthrough') return refuse('a command substitution contains a delete, so it was not run')
    }
  }
  return undefined
}

function passthroughOrSubstitution(segment, tool, depth) {
  return refuseSubstitutions(segmentParts(segment), tool, depth) ?? passthrough()
}

const XARGS_VALUE_FLAGS = new Set(['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s',
  '--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-chars', '--process-slot-var'])
const XARGS_SWITCHES = new Set(['-0', '-o', '-p', '-r', '-t', '-x',
  '--null', '--open-tty', '--interactive', '--no-run-if-empty', '--verbose', '--exit', '--show-limits', '--help', '--version'])

function xargsCommandStart(rest) {
  let i = 0
  while (i < rest.length) {
    const option = rest[i].text
    if (option === '--') return i + 1
    if (!option.startsWith('-') || option === '-') break
    if (option.startsWith('--')) {
      const [flag, ...value] = option.split('=')
      if (XARGS_VALUE_FLAGS.has(flag)) i += value.length > 0 ? 1 : 2
      else if (XARGS_SWITCHES.has(option) || /^--(?:eof|replace|max-lines)(?:=.*)?$/.test(option)) i += 1
      else return -1
      continue
    }
    for (let j = 1; j < option.length; j += 1) {
      const flag = `-${option[j]}`
      if (XARGS_SWITCHES.has(flag)) continue
      if (XARGS_VALUE_FLAGS.has(flag)) { if (j === option.length - 1) i += 1; break }
      if (/^-[eil]$/.test(flag)) break
      return -1
    }
    i += 1
  }
  return i
}

function indirectCommandIsUnsafe(tokens, tool, depth) {
  if (tokens.length === 0) return false
  const peeled = peel(tokens, tool)
  const decision = classifySegment({ tokens }, tool, depth + 1)
  return decision.action !== 'passthrough' || peeled.token !== tokens[0]
    || peeled.name === 'git' || NESTED_SHELLS.has(peeled.name) || INTERPRETERS.has(peeled.name)
}

function classifySegment(segment, tool, depth, inheritedStdin) {
  const tokens = segment.tokens ?? []
  if (tokens.length === 0) return passthroughOrSubstitution(segment, tool, depth)
  if (depth > MAX_SHELL_DEPTH) return refuse('a nested delete was too deep to check, so it was not run')
  if (tokens[0]?.psCall === true) {
    if (tokens.length === 1) {
      if (segment.separator === '{') return passthroughOrSubstitution(segment, tool, depth)
      return refuse('a PowerShell dynamic call expression could not be checked')
    }
    const target = tokens[1]
    if (target.substitution || target.opaque || target.open || (!target.singleQuoted && target.text.includes('$'))) {
      return refuse('a PowerShell dynamic call target could not be checked')
    }
    return classifySegment({ ...segment, tokens: tokens.slice(1) }, tool, depth + 1, inheritedStdin)
  }
  const peeled = peel(tokens, tool)
  if (tool === 'cmd' && /^(?:del|erase|rd|rmdir)\//i.test(peeled.token?.text ?? '')) return refuse('attached cmd delete switches are ambiguous')
  if (peeled.problem) return refuse(peeled.problem)
  if ((tool === 'pwsh' || tool === 'powershell')
    && hasPowerShellNetDelete(tokens)) {
    return refuse('a .NET file or directory deletion was not run')
  }
  if (peeled.wrap === 'split') {
    const split = scanCommand(peeled.splitToken.text, tool)
    if (peeled.splitToken.substitution || /[\\$]/.test(peeled.splitToken.text)
      || split.length > 1 || split.some(part => part.redirections.length > 0)
      || classifySegment({ ...segment, tokens: [{ text: 'env' }, ...(split[0]?.tokens ?? []), ...peeled.rest] }, tool, depth + 1, inheritedStdin).action !== 'passthrough') {
      return refuse('env -S around a delete or an opaque command was not run')
    }
    return passthroughOrSubstitution(segment, tool, depth)
  }
  if (peeled.wrap === 'chdir' || peeled.wrap === 'timing') {
    const inner = classifySegment({ ...segment, tokens: peeled.rest }, tool, depth + 1, inheritedStdin)
    if (inner.action !== 'passthrough') return refuse(peeled.wrap === 'timing'
      ? `${peeled.name} setup could not be guaranteed before a delete`
      : `${peeled.name} changing directories around a delete was not run`)
    return passthroughOrSubstitution(segment, tool, depth)
  }
  if ((segment.redirections ?? []).length > 0 && DELETE_VERBS.has(peeled.name)) {
    return refuse('a delete that also redirects was not run')
  }
  const { name, rest } = peeled
  if (name === undefined) return passthroughOrSubstitution(segment, tool, depth)
  if (peeled.token?.substitution === true && peeled.token.arithmetic !== true) {
    return refuseSubstitutions(segmentParts(segment), tool, depth)
      ?? refuse('a command name is not literal, so it was not run')
  }
  if (name === 'timeout') {
    const inner = classifySegment({ ...segment, tokens: rest }, tool, depth + 1, inheritedStdin)
    return refuseSubstitutions(segmentParts(segment), tool, depth) ?? inner
  }
  if (name === 'coproc') return refuse('an asynchronous coprocess was not run')
  if (name === 'xargs') {
    const start = xargsCommandStart(rest)
    if (start === -1 || indirectCommandIsUnsafe(rest.slice(start), tool, depth)) {
      return refuse('an xargs command could not be verified as a non-delete, so it was not run')
    }
    return passthroughOrSubstitution(segment, tool, depth)
  }
  if (name === 'find') {
    const texts = rest.map(token => token.text)
    if (texts.includes('-delete')) return refuse('find -delete was not run')
    for (let i = 0; i < texts.length; i += 1) {
      if (texts[i] === '-exec' || texts[i] === '-execdir' || texts[i] === '-ok' || texts[i] === '-okdir') {
        let end = i + 1
        while (end < rest.length && texts[end] !== ';' && !(texts[end] === '+' && texts[end - 1] === '{}')) end += 1
        const command = rest.slice(i + 1, end)
        if (indirectCommandIsUnsafe(command, tool, depth)) {
          return refuse('a find -exec command could not be verified as a non-delete, so it was not run')
        }
        i = end
      }
    }
    return passthroughOrSubstitution(segment, tool, depth)
  }
  if (name === 'git') {
    let j = 0
    const texts = rest.map(token => token.text)
    while (j < texts.length && texts[j].startsWith('-')) {
      j += ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix'].includes(texts[j]) ? 2 : 1
    }
    if (texts[j] === 'clean') return refuse('git clean was not run')
    const end = texts.indexOf('--', j + 1)
    if (texts[j] === 'rm' && !texts.slice(j + 1, end < 0 ? undefined : end).includes('--cached')) return refuse('git rm was not run; git rm --cached leaves the file in place')
    return passthroughOrSubstitution(segment, tool, depth)
  }
  if (name === 'shred' || name === 'srm' || name === 'wipe') return refuse('a secure delete was not run')
  if (name === 'trap' && (rest.length === 0 || (rest.length === 1 && ['-p', '-l'].includes(rest[0].text)))) {
    return passthroughOrSubstitution(segment, tool, depth)
  }
  if (['trap', 'alias', 'source', '.', 'eval', 'invoke-expression', 'iex'].includes(name)) {
    return refuse('a command that changes or reinterprets shell input could not be checked')
  }
  const stdin = (INTERPRETERS.has(name) || NESTED_SHELLS.has(name)) ? stdinRedirect(segment, inheritedStdin) : undefined
  if (INTERPRETERS.has(name)) {
    const source = interpreterScriptSource(name, rest)
    if (source.process || (source.stdin && stdin?.opaqueInput)) return refuse('interpreter code from a pipe or file could not be checked, so it was not run')
    const code = source.stdin ? stdin?.heredoc?.text ?? (stdin?.herestring ? stdin.text : '') : ''
    const scriptArgs = rest.map(token => token.text).join('\n')
    const blob = [name, scriptArgs, code].join('\n')
    if (DELETE_SNIPPET.test(blob)) return refuse('an interpreter command that deletes files was not run')
    if (stdin && interpreterExecutesStdin(name, scriptArgs)) {
      return refuse('an interpreter command that may execute input from standard input could not be checked, so it was not run')
    }
    return passthroughOrSubstitution(segment, tool, depth)
  }
  if (NESTED_SHELLS.has(name)) {
    const nestedTool = name === 'pwsh' || name === 'powershell' ? 'pwsh' : name === 'cmd' ? 'cmd' : name
    const source = nestedScriptSource(name, rest, tool)
    if (source.problem) return refuse(source.problem)
    if (source.process || (source.stdin && stdin?.opaqueInput)) return refuse('nested shell code from a pipe or file could not be checked, so it was not run')
    const hidden = refuseSubstitutions(segmentParts(segment), tool, depth)
    if (hidden) return hidden
    const syntaxOnly = inner => {
      if (!source.noexec || inner.action !== 'trash') return inner
      return !source.interactive && (name === 'bash' || name === 'dash')
        ? passthrough() : refuse('this shell may execute deletes in syntax-check mode')
    }
    if (source.stdin && stdin?.heredoc) {
      const heredoc = classifyCommand(stdin.heredoc.text, { tool: nestedTool }, depth + 1)
      if (syntaxOnly(heredoc).action !== 'passthrough') {
        return refuse('a nested shell here-document contains a delete or is not literal, so it was not run')
      }
    }
    const scriptToken = source.token ?? (source.stdin && stdin?.herestring ? stdin : undefined)
    if (scriptToken?.text === undefined) return passthrough()
    if (scriptToken.opaque === true) return refuse('a quoted string could not be read literally, so it was not run')
    if (scriptToken.open === true) return refuse('a command substitution was not closed, so it was not run')
    const nestedInheritedStdin = source.token !== undefined ? stdin : undefined
    const inner = syntaxOnly(classifyCommand(scriptToken.text, { tool: nestedTool, inheritedStdin: nestedInheritedStdin }, depth + 1))
    if (inner.action !== 'passthrough') {
      if (source.stdin && stdin !== undefined && stdin === inheritedStdin && inner.action === 'trash') {
        return refuse('a nested shell command reading inherited standard input contains a delete, so it was not run')
      }
      return inner
    }
    if (!literalCommandWords(scriptToken.text, nestedTool)) {
      return refuse('a nested shell script is not literal, so it was not run')
    }
    return passthrough()
  }
  if (tokens.some(token => token.substitution) && DELETE_VERBS.has(name)) {
    return refuse('a delete command uses substitution, so its paths are not literal')
  }
  const hidden = refuseSubstitutions(segmentParts(segment), tool, depth)
  if (hidden !== undefined) return hidden
  if (peeled.token?.braceExpansion) return refuse('brace expansions are not moved; pass one explicit path at a time')
  if (!DELETE_VERBS.has(name)) return passthrough()
  const style = shellStyle(tool, name)
  if (style === 'ps') return parsePowerShell(rest)
  if (style === 'cmd') return parseCmd(name, rest)
  if (rest.some(token => token.braceExpansion)) return refuse('brace expansions are not moved; pass one explicit path at a time')
  return parseUnix(name, rest)
}

function isSyntaxMarker(tokens) {
  if (tokens.length === 0) return true
  return tokens.every((token) => {
    const text = token.text
    if (/^[(){}]+$/.test(text)) return true
    const name = commandName(text)
    return !token.quoted && !token.escaped && text === name && (CONTROL_PREFIXES.has(name) || TERMINATORS.has(name))
  })
}

// A loop is refused only when some segment inside it actually deletes, or when
// the command word itself is expanded (`do "$cmd"`). A read such as
// `for f in a.txt; do echo "$f"; done` stays on the real shell.
function refuseLoop(segments, tool, depth, inheritedStdin) {
  let depthLoop = 0
  let activeStdin = inheritedStdin
  for (const segment of segments) {
    const tokens = segment.tokens ?? []
    if (tokens.length === 0) continue
    const peeled = peel(tokens, tool)
    if (peeled.execOnly === true && (segment.redirections ?? []).some(r => r.fd === 0)) {
      const execRedir = stdinRedirect(segment)
      activeStdin = execRedir === undefined ? undefined : { opaqueInput: true }
    }
    const first = commandName(tokens[0].text)
    const opens = LOOP_KEYWORDS.has(first)
    if (opens) depthLoop += 1
    if (depthLoop > 0) {
      const decision = classifySegment(segment, tool, depth, activeStdin)
      if (decision.action === 'trash' || decision.action === 'refuse') {
        return refuse('a delete inside a loop was not run; run the delete as one explicit path at a time')
      }
      const command = peeled.token
      // `(( ... ))` is arithmetic, not a command name. Substitutions inside it
      // were already refused by classifySegment.
      if (command !== undefined && command.arithmetic !== true && command.substitution === true) {
        return refuse('a loop command is not a literal name, so it was not run')
      }
    }
    if (depthLoop > 0 && commandName(peeled.name) === 'done') depthLoop -= 1
  }
  return undefined
}

// What a shell command would delete. `passthrough` keeps the real tool.
// `trash` is only explicit paths. `refuse` is a delete this module will not run.
export function classifyCommand(command, { tool = 'bash', inheritedStdin } = {}, depth = 0) {
  if (tool === 'cmd' && command?.includes('^')) return refuse('cmd caret escapes cannot be checked literally')
  if (tool === 'cmd' && /%[^%]+%|![^!]+!/.test(command)) return refuse('cmd variable expansion cannot be checked literally')
  if (depth > MAX_SHELL_DEPTH) return refuse('a nested delete was too deep to check, so it was not run')
  if (typeof command !== 'string' || command.trim() === '') return passthrough()
  const segments = scanCommand(command, tool)
  if (segments.length === 0) return passthrough()
  // Only direct output consumes these escapes as data. Keep script and path operands opaque.
  if (depth === 0 && (tool === 'pwsh' || tool === 'powershell') && segments.length === 1) {
    const { tokens = [], redirections, piped, separator } = segments[0]
    const [verb, data] = tokens
    if (tokens.length === 2 && !piped && !COMPOUND_SEPARATORS.has(separator) && !redirections?.length && !verb.quoted && !verb.escaped && !verb.substitution
      && /^write-(?:output|host)$/i.test(verb.text) && data.literalWhitespace) {
      data.opaque = false
      data.substitution = false
    }
  }
  const loop = refuseLoop(segments, tool, depth, inheritedStdin)
  if (loop !== undefined) return loop
  const ops = []
  let other = false
  let compound = false
  let activeStdin = inheritedStdin
  for (const segment of segments) {
    const tokens = segment.tokens ?? []
    const first = tokens[0]
    compound ||= COMPOUND_SEPARATORS.has(segment.separator) || (first && !first.quoted && !first.escaped && CONDITIONAL_WORDS.has(first.text))
    if (isSyntaxMarker(tokens) && (segment.redirections ?? []).length === 0) continue
    const peeled = tokens.length > 0 ? peel(tokens, tool) : undefined
    if (peeled?.execOnly === true && (segment.redirections ?? []).some(r => r.fd === 0)) {
      const execRedir = stdinRedirect(segment)
      activeStdin = execRedir === undefined ? undefined : { opaqueInput: true }
    }
    const decision = classifySegment(segment, tool, depth, activeStdin)
    if (decision.action === 'refuse') return decision
    if (decision.action === 'trash') ops.push(...decision.ops)
    else other = true
  }
  if (ops.length === 0) return passthrough()
  if (other) return refuse('a delete is mixed with other commands; run the delete on its own so it can go to the recycle bin')
  if (compound) return refuse('a delete in a conditional or compound command was not run; run the delete on its own')
  return { action: 'trash', ops }
}

function trimPatchEnd(value) {
  let end = value.length
  while (end > 0 && PATCH_WHITE.test(value.charAt(end - 1))) end -= 1
  return value.slice(0, end)
}

function trimPatch(value) {
  let start = 0
  while (start < value.length && PATCH_WHITE.test(value.charAt(start))) start += 1
  return trimPatchEnd(value.slice(start))
}

// Delete File sections of an apply_patch body, and the patch with those
// sections removed. parsePatch allows an indented header only at a block
// boundary: inside an Update File it keeps the leading whitespace (a context
// line starts with a space), and an Add File body is only the `+` lines. A
// `*** Delete File:` matched outside those bodies is removed. `stripped` is how
// many such lines were removed; the caller refuses the patch when that count
// disagrees with `deletes`, so a delete line is never handed to apply_patch.
export function splitPatchDeletes(input, operations) {
  const lines = String(input ?? '').split(/\r?\n/)
  const textDeletes = []
  const kept = []
  let stripped = 0
  let sawOther = false
  let op
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const header = op === 'update' && index !== lines.length - 1 ? trimPatchEnd(line) : trimPatch(line)
    if (header.startsWith(PATCH_ADD)) {
      op = 'add'
      sawOther = true
      kept.push(line)
      continue
    }
    if (header.startsWith(PATCH_DELETE)) {
      op = 'delete'
      stripped += 1
      const path = unquote(header.slice(PATCH_DELETE.length))
      if (path !== '') textDeletes.push(path)
      continue
    }
    if (header.startsWith(PATCH_UPDATE)) {
      op = 'update'
      sawOther = true
      kept.push(line)
      continue
    }
    if (op === 'add' && line.startsWith('+')) {
      kept.push(line)
      continue
    }
    if (op === 'update') {
      kept.push(line)
      continue
    }
    kept.push(line)
  }
  const parsed = Array.isArray(operations)
    ? operations.filter(item => item?.kind === 'delete').map(item => item.path).filter(path => typeof path === 'string' && path !== '')
    : undefined
  const hasOtherOps = Array.isArray(operations)
    ? operations.some(item => item?.kind !== 'delete')
    : sawOther
  return { deletes: parsed ?? textDeletes, input: kept.join('\n'), hasOtherOps, stripped }
}

// A text fallback is only for a whole patch. Anything else is apply_patch's
// syntax error: a missing End Patch must not move files into the trash.
function patchEnvelopeOk(input) {
  const text = trimPatch(String(input ?? ''))
  const lines = text.split(/\r?\n/)
  if (lines.length < 3) return false
  if (trimPatch(lines[0]) !== '*** Begin Patch') return false
  if (trimPatch(lines[lines.length - 1]) !== '*** End Patch') return false
  let hasOp = false
  let op
  for (let i = 1; i < lines.length - 1; i += 1) {
    const line = lines[i]
    const header = op === 'update' ? trimPatchEnd(line) : trimPatch(line)
    if (header.startsWith(PATCH_ADD)) { op = 'add'; hasOp = true; continue }
    if (header.startsWith(PATCH_DELETE)) {
      if (unquote(header.slice(PATCH_DELETE.length)) === '') return false
      op = 'delete'
      hasOp = true
      continue
    }
    if (header.startsWith(PATCH_UPDATE)) { op = 'update'; hasOp = true; continue }
    if (op === 'add') {
      if (line.startsWith('+') || trimPatch(line) === '') continue
      return false
    }
    if (op === 'update') continue
    if (trimPatch(line) !== '') return false
  }
  return hasOp
}

// parsePatch when available: a patch it rejects is handed to apply_patch
// unchanged, which reports the syntax error instead of a partial trash move.
// Tests pass `parser` so the missing-parser path can run where parsePatch exists.
export function parsePatchOperations(input, parser = parsePatch) {
  if (typeof parser !== 'function') return patchEnvelopeOk(input) ? undefined : null
  try {
    return parser(input)
  } catch {
    return null
  }
}

function quoteShellArg(value, tool) {
  const text = String(value)
  if (tool === 'pwsh' || tool === 'powershell') {
    if (text.includes("'") && !/["$`]/.test(text)) return `"${text}"`
    return `'${text.replace(/'/g, "''")}'`
  }
  return `'${text.replace(/'/g, "'\\''")}'`
}

function commandText(name, args, tool = 'bash') {
  const fields = SHELL_FIELDS[name]
  if (fields === undefined || args === null || typeof args !== 'object') return undefined
  if (name === 'terminal_open') {
    let base
    for (const field of ['command', 'cmd', 'script']) {
      const value = args[field]
      if (typeof value === 'string' && value.trim() !== '') { base = value; break }
    }
    const rawArgs = args.args
    if (Array.isArray(rawArgs) && rawArgs.length > 0) {
      const quotedArgs = rawArgs.map(item => quoteShellArg(item, tool)).join(' ')
      const prog = base !== undefined
        ? (/\s/.test(base) ? quoteShellArg(base, tool) : base)
        : tool
      return `${prog} ${quotedArgs}`
    }
    if (typeof rawArgs === 'string' && rawArgs.trim() !== '') {
      return base !== undefined ? `${base} ${rawArgs}` : `${tool} ${rawArgs}`
    }
    return base
  }
  for (const field of fields) {
    const value = args[field]
    if (name === 'terminal_send' && typeof value === 'string' && value !== '') return value
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

function sessionIds(exec) {
  return [exec?.agent?.id, exec?.agent?.session?.id].filter(id => typeof id === 'string')
}

function ownsBot(rt, id) {
  return typeof id === 'string' && id !== '' && (rt.isBotSession?.(id) === true || rt.taskOwners?.has(id) === true)
}

async function sessionHeader(rt, sessionId) {
  if (typeof rt.readSessionHeader === 'function') {
    const header = await rt.readSessionHeader(sessionId).catch(() => undefined)
    if (header !== undefined && header !== null) return header
  }
  if (typeof rt.resolveAgent === 'function') {
    const agent = await rt.resolveAgent(sessionId).catch(() => undefined)
    const header = agent?.session?.header
    if (header !== undefined && header !== null) return header
  }
  return undefined
}

// The Bot a call speaks for. A subagent is not on the roster; walk origin
// subagent parents, with a cycle and depth cap, until the owning Bot session.
async function rootBotSessionId(rt, exec) {
  const session = exec?.agent?.session
  let id = session?.id ?? exec?.agent?.id
  let header = session?.header
  const seen = new Set()
  for (let depth = 0; depth < MAX_PARENT_DEPTH; depth += 1) {
    if (typeof id !== 'string' || id === '' || seen.has(id)) return undefined
    seen.add(id)
    if (ownsBot(rt, id)) return id
    if (depth === 0 && ownsBot(rt, exec?.agent?.id) && exec.agent.id !== id) return exec.agent.id
    if (header === undefined) header = await sessionHeader(rt, id)
    if (header?.origin !== 'subagent') return undefined
    const parent = header.parentSession
    if (typeof parent !== 'string' || parent === '') return undefined
    id = parent
    header = undefined
  }
  return undefined
}

async function isBotExec(rt, exec) {
  return (await rootBotSessionId(rt, exec)) !== undefined
}

// A Windows path that starts with `\` or `/` is absolute on the current drive
// or UNC share. `path.parse` reports that as a root of `\` / `/` and drops the
// drive in `base`, so the `..` walk would look on the host drive instead.
export function rootedDeleteEntry(root, base) {
  if (!root) return base
  if (root !== '\\' && root !== '/') return root
  const text = String(base ?? '')
  const drive = /^[A-Za-z]:[\\/]/.exec(text)
  if (drive) return drive[0]
  const unc = /^\\\\[^\\/]+[\\/][^\\/]+/.exec(text)
  if (unc) return /[\\/]$/.test(unc[0]) ? unc[0] : `${unc[0]}\\`
  return root
}

// Joining here would erase .. before resolveDeletePath can check symlink parents.
function expandDeleteHome(path) {
  return /^~[\\/]/.test(path) ? expandHome('~') + sep + path.slice(2) : expandHome(path)
}

async function resolveDeletePath(base, path) {
  const separator = sep === '\\' ? /[\\/]/ : '/'
  const parts = path.split(separator)
  if (!parts.includes('..')) return resolve(base, path)

  const { root } = parse(path)
  if (root && !isAbsolute(path)) throw new Error('use a full path instead of a drive-relative path containing ..')
  let entry = rootedDeleteEntry(root, base)
  for (const part of (root ? path.slice(root.length).split(separator) : parts)) {
    if (part === '..') {
      const parent = dirname(entry)
      const physical = await realpath(entry)
      if (!(await lstat(physical)).isDirectory() || dirname(physical) !== await realpath(parent)) {
        throw new Error('a path with .. crosses a symbolic link or is not a directory; use its explicit path')
      }
      entry = parent
    } else if (part && part !== '.') {
      entry = join(entry, part)
    }
  }
  return entry
}

// Where a relative delete resolves. The live folder the host tracks for the
// Session (rt.sessionFolder follows working_directory changes) outranks the
// static cwd written when the Session was created; the header is only the
// fallback. Native shell tools (`bash`, `pwsh`, `vault_shell`) accept `workdir`,
// matching `approvals.js` and `privacy.js`; `terminal_open` accepts `cwd`. A
// persistent terminal runs its own shell with its own current directory, which
// the host cannot observe, so terminal_send refuses relative delete paths instead
// of guessing.
async function cwdOf(rt, exec) {
  const session = exec.agent?.session
  const id = session?.id ?? exec.agent?.id
  const folder = rt.sessionFolder?.(session ?? { id })
  const headerCwd = typeof session?.header?.cwd === 'string' && session.header.cwd !== '' ? session.header.cwd : undefined
  const base = (typeof folder === 'string' && folder !== '' ? folder : undefined) ?? headerCwd
  if (!SHELL_TOOLS.has(exec?.name)) return base && resolveDeletePath('.', base)
  const args = exec.arguments ?? {}
  const raw = exec.name === 'terminal_open'
    ? (typeof args.cwd === 'string' && args.cwd !== '' ? args.cwd : undefined)
    : (typeof args.workdir === 'string' && args.workdir !== '' ? args.workdir : undefined)
  if (raw === undefined) return base && resolveDeletePath('.', base)
  const expanded = expandDeleteHome(raw)
  if (isAbsolute(expanded)) return resolveDeletePath('.', expanded)
  return base ? resolveDeletePath(await resolveDeletePath('.', base), expanded) : undefined
}

// Trusted delete roots. A local agent's own folder wins over the sandbox
// workspace: DSH creates that Session in the shared team directory, so
// workspaceRoot and header.cwd are not the Bot's folder. Otherwise the sandbox
// workspace, then the cwd the session was created with. A stale header cwd is
// not a root of its own, and a tool workdir only resolves relative paths.
async function rootsFor(rt, exec) {
  const session = exec.agent?.session ?? { id: exec.agent?.id }
  const id = session.id ?? exec.agent?.id
  const ownerId = (await rootBotSessionId(rt, exec)) ?? id
  const liveOwner = rt.pastOwners?.has(ownerId) !== true && !Object.hasOwn(rt.state?.switching ?? {}, ownerId)
  const extras = liveOwner ? rt.extraDirsOfSession?.(ownerId) : undefined
  const extraList = Array.isArray(extras) ? extras : []
  let workspaceRoot
  try {
    workspaceRoot = rt.ctx?.get?.('sandboxPolicy')?.resolve?.({ session: exec.agent?.session })?.workspaceRoot
  } catch {
    workspaceRoot = undefined
  }
  const folder = rt.sessionFolder?.(session)
  const headerCwd = typeof session?.header?.cwd === 'string' && session.header.cwd !== '' ? session.header.cwd : undefined
  const primaryPath = rt.isLocalAgentSession?.(ownerId) === true
    ? folder
    : typeof workspaceRoot === 'string' && workspaceRoot !== ''
      ? workspaceRoot
      : headerCwd ?? folder
  const candidates = [primaryPath, ...extraList]
  const roots = []
  let primary
  for (const path of candidates) {
    if (typeof path !== 'string' || path === '') continue
    const real = await realpath(path).catch(() => undefined)
    if (real === undefined) continue
    if (path === primaryPath) primary = real
    if (roots.includes(real)) continue
    roots.push(real)
  }
  return { roots, primary }
}

const LINUX_GENERIC_O_PATH_ARCHES = new Set(['x64', 'arm64', 'ia32', 'arm', 'riscv64', 'ppc64', 's390x'])
const DIR_NO_FOLLOW = fsConstants.O_NOFOLLOW ?? 0
const DIR_ONLY = fsConstants.O_DIRECTORY ?? 0
const PIN_DIR_READ_FLAGS = fsConstants.O_RDONLY | DIR_ONLY | DIR_NO_FOLLOW
const PIN_DIR_ACCESS = fsConstants.O_PATH
  ?? fsConstants.O_SEARCH
  ?? (process.platform === 'linux' && LINUX_GENERIC_O_PATH_ARCHES.has(process.arch) ? 0o10000000 : undefined)
const PIN_DIR_FLAGS = (PIN_DIR_ACCESS ?? fsConstants.O_RDONLY) | DIR_ONLY | DIR_NO_FOLLOW

async function openPinnedDir(path) {
  try {
    return await open(path, PIN_DIR_FLAGS)
  } catch (error) {
    if (PIN_DIR_FLAGS !== PIN_DIR_READ_FLAGS && (error?.code === 'EINVAL' || error?.code === 'ENOTSUP')) {
      return open(path, PIN_DIR_READ_FLAGS)
    }
    throw error
  }
}

function matchingRoot(entry, roots) {
  const path = resolve(entry)
  let best
  for (const root of roots) {
    const candidate = resolve(root)
    if (path === candidate || !within(path, candidate)) continue
    if (best === undefined || candidate.length > best.length) best = candidate
  }
  return best
}

function insideRoot(entry, roots) {
  return matchingRoot(entry, roots) !== undefined
}

function resultOf(text, { error = false, exitCode = error ? 1 : 0, tool, moved, cwd, timeoutMs = 0 } = {}) {
  const content = [{ type: 'text', text: error ? `Error: ${text}` : text }]
  const base = error ? { isError: true, error: { message: text }, content } : { isError: false, content }
  if (tool === 'vault_shell') return { ...base, value: text }
  if (tool === 'apply_patch') {
    const paths = (moved ?? []).filter(item => item.to !== undefined).map(item => item.from)
    return {
      ...base,
      value: {
        phase: 'commit',
        cancelled: error,
        affectedPaths: error ? [] : paths,
        operations: error
          ? []
          : paths.map((path, index) => ({ index, kind: 'delete', path, patchLine: 0, status: 'completed' })),
      },
    }
  }
  if (tool === 'terminal_send' || tool === 'terminal_open' || error) return base
  return {
    ...base,
    value: {
      kind: 'foreground', cwd, exitCode, signal: null, timedOut: false, aborted: false, timeoutMs,
      stdout: { text, truncated: false }, stderr: { text: '', truncated: false },
    },
  }
}

function sameInode(a, b) {
  return typeof a?.dev === 'number' && typeof b?.dev === 'number'
    && typeof a?.ino === 'number' && typeof b?.ino === 'number'
    && a.ino !== 0 && b.ino !== 0
    && a.dev === b.dev && a.ino === b.ino
}

async function isWindowsReparsePoint(path, info, platform) {
  if (platform !== 'win32') return false
  if (info?.isSymbolicLink?.() === true) return true
  return readlink(path).then(() => true, () => false)
}

function raceError(from, detail = 'a parent directory changed or became a symbolic link') {
  return new Error(`cannot move ${from}: ${detail}`)
}

async function closeHandles(handles) {
  for (let i = handles.length - 1; i >= 0; i -= 1) {
    await handles[i].close().catch(() => {})
  }
}

async function assertEntryAllowed(path, realTrash, rt, from) {
  if (insideRoot(path, [realTrash]) || resolve(path) === resolve(realTrash)) {
    throw raceError(from, 'the target moved into the recycle bin')
  }
  if (await rt?.guarded?.(path)) {
    throw raceError(from, 'the target moved into a protected location')
  }
}

async function createTrashDir({ trashRoot, now, tool, sessionId, from, leafName }) {
  const stamp = now.toISOString().replace(/[:.]/g, '')
  const dir = join(trashRoot, `${stamp}-${randomBytes(3).toString('hex')}`)
  const dest = join(dir, 'payload', leafName)
  // Trash entries carry deleted private files, so the directory is not
  // group/other-readable on platforms that honor POSIX modes.
  await mkdir(join(dir, 'payload'), { recursive: true, mode: 0o700 })
  await writeFile(join(dir, 'entry.json'), `${JSON.stringify({
    from,
    to: dest,
    at: now.toISOString(),
    tool,
    ...(sessionId === undefined ? {} : { sessionId }),
  }, null, 2)}\n`)
  return { dir, dest }
}

async function moveIntoTrash(source, dest, dir, { isDir, before }) {
  try {
    await rename(source, dest)
    return 'rename'
  } catch (error) {
    if (error?.code !== 'EXDEV') {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    try {
      await cp(source, dest, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true })
    } catch (copyError) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw copyError
    }
    // A cross-device copy may take long enough for a newer save to replace
    // the original. Preserve both versions whenever identity is uncertain.
    const unchanged = async () => {
      const now = await lstat(source).catch(() => undefined)
      return sameInode(before, now) && before.size === now.size && before.mtimeMs === now.mtimeMs && before.ctimeMs === now.ctimeMs
    }
    if (!await unchanged()) throw new Error(`source changed during copy; preserved recycle bin copy at ${dest}`)
    try {
      await rm(source, { recursive: isDir })
      return 'copy'
    } catch (removeError) {
      // Single-file/symlink unlinks are atomic; if the source is still intact,
      // remove the orphaned trash copy. For directories (where recursive rm may
      // have already unlinked children) or a vanished source, preserve the trash
      // copy and report its path so no data is lost.
      const intactSingle = !isDir && await unchanged()
      if (intactSingle) {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
        throw removeError
      }
      const detail = removeError instanceof Error ? removeError.message : String(removeError)
      // Do not expose removeError.code (e.g. ENOENT) at top level, or `rm -f`
      // in commitTargets would treat it as a missing source and hide the
      // preserved recycle bin copy path.
      throw new Error(`${detail}; preserved recycle bin copy at ${dest}`, { cause: removeError })
    }
  }
}

async function assertLeafModeMatches(info, target, from) {
  if (info?.isDirectory?.() === true && info?.isSymbolicLink?.() !== true) {
    if (!target.recursive && !target.dirOnly && !target.allowEmptyDir) {
      throw new Error(`cannot remove ${from}: Is a directory`)
    }
  } else if (target.dirOnly && !target.recursive) {
    throw new Error(`cannot remove ${from}: Not a directory`)
  }
}

async function placeLinux(target, context, { rootPath, dirSegments, leafName, realTrash, from }) {
  const { rt, platform } = context
  if (process.platform === 'linux' && (DIR_NO_FOLLOW === 0 || DIR_ONLY === 0)) {
    throw raceError(from, 'safe directory pinning is unavailable')
  }
  const pinned = []
  const chainStats = []
  const chainKernelPaths = []
  try {
    let rootHandle
    try {
      rootHandle = await openPinnedDir(rootPath)
    } catch (error) {
      if (error?.code === 'ENOENT') throw error
      throw raceError(from)
    }
    pinned.push(rootHandle)
    const rootInfo = await rootHandle.stat()
    if (!rootInfo.isDirectory()) throw raceError(from)
    const canonicalRoot = await readlink(`/proc/self/fd/${rootHandle.fd}`).catch(() => undefined)
    if (canonicalRoot === undefined || canonicalRoot.endsWith(' (deleted)')
      || !(canonicalRoot === rootPath || await sameRealEntry(rootPath, canonicalRoot, { platform }))) {
      throw raceError(from)
    }
    chainStats.push(rootInfo)
    chainKernelPaths.push(canonicalRoot)
    let parentHandle = rootHandle
    for (let index = 0; index < dirSegments.length; index += 1) {
      const segment = dirSegments[index]
      let handle
      try {
        handle = await openPinnedDir(`/proc/self/fd/${parentHandle.fd}/${segment}`)
      } catch (error) {
        if (error?.code === 'ENOENT') throw error
        throw raceError(from)
      }
      pinned.push(handle)
      const info = await handle.stat()
      if (!info.isDirectory()) throw raceError(from)
      const openedPath = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => undefined)
      if (openedPath === undefined || openedPath.endsWith(' (deleted)')
        || openedPath === canonicalRoot || !within(openedPath, canonicalRoot)) {
        throw raceError(from)
      }
      await assertEntryAllowed(openedPath, realTrash, rt, from)
      chainStats.push(info)
      chainKernelPaths.push(openedPath)
      parentHandle = handle
    }
    const parentKernelPath = await readlink(`/proc/self/fd/${parentHandle.fd}`).catch(() => undefined)
    const parentInside = dirSegments.length === 0
      ? parentKernelPath === canonicalRoot
      : parentKernelPath !== undefined && parentKernelPath !== canonicalRoot && within(parentKernelPath, canonicalRoot)
    if (!parentInside || parentKernelPath.endsWith(' (deleted)')) throw raceError(from)
    await assertEntryAllowed(join(parentKernelPath, leafName), realTrash, rt, from)
    const pinnedSource = `/proc/self/fd/${parentHandle.fd}/${leafName}`
    const leafInfo = await lstat(pinnedSource)
    await assertLeafModeMatches(leafInfo, target, from)
    const isDir = leafInfo?.isDirectory?.() === true && leafInfo?.isSymbolicLink?.() !== true
    const { dir, dest } = await createTrashDir({ ...context, from, leafName })
    const mode = await moveIntoTrash(pinnedSource, dest, dir, { isDir, before: leafInfo })
    // Re-check every pinned ancestor after the move: an unlinked/renamed parent
    // or a swapped on-disk path means the payload must stay in trash, never
    // written back through the swapped directory or silently reported moved.
    let parentDrifted = false
    for (let i = 0; i < pinned.length; i += 1) {
      const itemPath = i === 0 ? rootPath : join(rootPath, ...dirSegments.slice(0, i))
      const nowInfo = await lstat(itemPath).catch(() => undefined)
      if (!nowInfo?.isDirectory?.() || nowInfo.isSymbolicLink?.() === true) { parentDrifted = true; break }
      const handleStat = await pinned[i].stat().catch(() => undefined)
      if (!handleStat || (chainStats[i].ino !== 0 && !sameInode(handleStat, chainStats[i]))) { parentDrifted = true; break }
      const fdPath = await readlink(`/proc/self/fd/${pinned[i].fd}`).catch(() => undefined)
      if (fdPath === undefined || fdPath.endsWith(' (deleted)') || fdPath !== chainKernelPaths[i]) { parentDrifted = true; break }
      const disk = await realpath(itemPath).catch(() => undefined)
      if (disk === undefined || !await sameRealEntry(itemPath, disk, { platform })) { parentDrifted = true; break }
      if (i === 0 ? disk !== canonicalRoot && !(await sameRealEntry(disk, canonicalRoot, { platform }))
        : disk === canonicalRoot || !within(disk, canonicalRoot)) { parentDrifted = true; break }
    }
    let leafChanged = false
    if (!parentDrifted && mode === 'rename' && leafInfo.ino !== 0) {
      const destStat = await lstat(dest).catch(() => undefined)
      if (!destStat || !sameInode(destStat, leafInfo)) leafChanged = true
    }
    if (parentDrifted) {
      throw raceError(from, `a parent directory or target changed during the move; preserved payload at ${dest}`)
    }
    if (leafChanged) {
      // Parent chain stayed intact while the leaf itself was atomically replaced
      // (e.g. an editor save); restore through the verified parent with no-clobber
      // semantics, or keep the recovery copy in trash if safe restoration fails.
      const restored = await restoreFile({ entry: join(rootPath, ...dirSegments, leafName), to: dest, root: rootPath }, context)
      if (restored) throw raceError(from, 'the target changed during the move and was restored')
      throw raceError(from, `a parent directory or target changed during the move; preserved payload at ${dest}`)
    }
    return dest
  } finally {
    await closeHandles(pinned)
  }
}

async function placePinnedChain(target, context, { rootPath, entryPath, dirSegments, leafName, realTrash, from }) {
  const { rt, platform } = context
  const posixPin = platform !== 'win32'
  const pinned = []
  const chain = []
  try {
    let at = rootPath
    let rootDisk
    for (let index = -1; index < dirSegments.length; index += 1) {
      if (index >= 0) at = join(at, dirSegments[index])
      let info
      if (posixPin) {
        let handle
        try {
          handle = await openPinnedDir(at)
        } catch (error) {
          if (error?.code === 'ENOENT') throw error
          throw raceError(from)
        }
        pinned.push(handle)
        info = await handle.stat()
      } else {
        info = await lstat(at)
      }
      if (!info.isDirectory() || info.isSymbolicLink?.() === true || await isWindowsReparsePoint(at, info, platform)) {
        throw raceError(from)
      }
      const disk = await realpath(at).catch(() => undefined)
      if (disk === undefined || !await sameRealEntry(at, disk, { platform })) throw raceError(from)
      if (index === -1) {
        rootDisk = disk
      } else {
        if (disk === rootDisk || !within(disk, rootDisk)) throw raceError(from)
        await assertEntryAllowed(disk, realTrash, rt, from)
      }
      chain.push({ path: at, stat: info })
    }
    await assertEntryAllowed(entryPath, realTrash, rt, from)
    const beforeLeaf = await lstat(entryPath)
    await assertLeafModeMatches(beforeLeaf, target, from)
    const isDir = beforeLeaf?.isDirectory?.() === true && beforeLeaf?.isSymbolicLink?.() !== true
    const { dir, dest } = await createTrashDir({ ...context, from, leafName })
    const mode = await moveIntoTrash(entryPath, dest, dir, { isDir, before: beforeLeaf })
    let parentDrifted = false
    for (let i = 0; i < chain.length; i += 1) {
      const item = chain[i]
      const nowInfo = await lstat(item.path).catch(() => undefined)
      if (!nowInfo?.isDirectory?.() || nowInfo.isSymbolicLink?.() === true || await isWindowsReparsePoint(item.path, nowInfo, platform)) {
        parentDrifted = true
        break
      }
      if (item.stat.ino !== 0 && !sameInode(nowInfo, item.stat)) { parentDrifted = true; break }
      if (posixPin) {
        const handleStat = await pinned[i].stat().catch(() => undefined)
        if (!handleStat || (item.stat.ino !== 0 && !sameInode(handleStat, item.stat))) { parentDrifted = true; break }
      }
      const disk = await realpath(item.path).catch(() => undefined)
      if (disk === undefined || !await sameRealEntry(item.path, disk, { platform })) { parentDrifted = true; break }
    }
    let leafChanged = false
    if (!parentDrifted && mode === 'rename' && beforeLeaf.ino !== 0) {
      const destStat = await lstat(dest).catch(() => undefined)
      if (!destStat || !sameInode(destStat, beforeLeaf)) leafChanged = true
    }
    if (parentDrifted) {
      // Never rename back through an unverified/swapped parent or delete the
      // only copy in trash; preserve the payload and surface its location.
      throw raceError(from, `a parent directory or target changed during the move; preserved payload at ${dest}`)
    }
    if (leafChanged) {
      // Parent chain stayed intact while the leaf itself was atomically replaced
      // (e.g. an editor save); restore through the verified parent with no-clobber
      // semantics, or keep the recovery copy in trash if safe restoration fails.
      const restored = await restoreFile({ entry: entryPath, to: dest, root: rootPath }, context)
      if (restored) throw raceError(from, 'the target changed during the move and was restored')
      throw raceError(from, `a parent directory or target changed during the move; preserved payload at ${dest}`)
    }
    return dest
  } finally {
    await closeHandles(pinned)
  }
}

async function place(target, context) {
  const absPath = target.entry
  const from = target.from ?? absPath
  const platform = context.platform ?? process.platform
  const rootPath = resolve(target.root)
  const entryPath = resolve(absPath)
  if (entryPath === rootPath || !within(entryPath, rootPath)) {
    throw raceError(from, 'the target is outside the working folder')
  }
  const rel = relative(rootPath, entryPath)
  const segments = rel.split(sep === '\\' ? /[\\/]+/ : /\/+/).filter(Boolean)
  if (segments.length === 0 || isAbsolute(rel) || segments.some(s => s === '.' || s === '..')) {
    throw raceError(from)
  }
  const dirSegments = segments.slice(0, -1)
  const leafName = segments.at(-1)
  const realTrash = target.realTrash ?? await realpath(context.trashRoot).catch(() => resolve(context.trashRoot))
  if (platform === 'linux') {
    return placeLinux(target, { ...context, platform }, { rootPath, dirSegments, leafName, realTrash, from })
  }
  return placePinnedChain(target, { ...context, platform }, { rootPath, entryPath, dirSegments, leafName, realTrash, from })
}

async function validatePath(token, op, { cwd, roots, trashRoot, rt }) {
  const absPath = await resolveDeletePath(cwd, expandDeleteHome(token))
  let parentReal
  const missingParents = []
  const followedLinks = new Set()
  for (let parent = dirname(absPath); ;) {
    try {
      parentReal = await realpath(parent)
      break
    } catch (error) {
      if (error?.code !== 'ENOENT' || dirname(parent) === parent) throw error
      const info = await lstat(parent).catch(statError => {
        if (statError?.code !== 'ENOENT') throw statError
      })
      if (info?.isSymbolicLink()) {
        if (followedLinks.has(parent)) throw new Error(`cannot resolve the parent of ${token}`)
        followedLinks.add(parent)
        const linkTarget = await readlink(parent)
        // A dangling target with `..` fails in the kernel at the first missing
        // component; collapsing it lexically could move a different file.
        if (linkTarget.split(/[\\/]+/).includes('..')) throw new Error(`cannot resolve the parent of ${token}`)
        parent = resolve(dirname(parent), linkTarget)
        continue
      }
      missingParents.unshift(basename(parent))
      parent = dirname(parent)
    }
  }
  const entry = join(parentReal, ...missingParents, basename(absPath))
  // trashRoot is join(home, 'trash'); home itself may be a symlink.
  const realTrash = await realpath(trashRoot).catch(() => resolve(trashRoot))
  if (insideRoot(entry, [realTrash]) || resolve(entry) === resolve(realTrash)) {
    throw new Error(`${token} is already in the recycle bin`)
  }
  const root = matchingRoot(entry, roots)
  if (root === undefined) throw new Error(`${token} is outside the working folders, so it was not moved`)
  if (await rt?.guarded?.(entry)) throw new Error(`${token} is in a protected location, so it was not moved`)
  if (missingParents.length > 0) {
    if (op.force) return { missing: true, from: absPath, force: true }
    throw new Error(`cannot remove ${token}: No such file or directory`)
  }
  let info
  try {
    info = await lstat(entry)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (op.force) return { missing: true, from: absPath, force: true }
      throw new Error(`cannot remove ${token}: No such file or directory`)
    }
    throw error
  }
  if (info.isDirectory() && !info.isSymbolicLink()) {
    if (!op.recursive && !op.dirOnly && !op.allowEmptyDir) throw new Error(`cannot remove ${token}: Is a directory`)
    if ((op.dirOnly || op.allowEmptyDir) && !op.recursive) {
      const names = await readdir(entry)
      if (names.length > 0) {
        if (op.dirOnly && op.ignoreNonEmpty) return { skipped: true, from: absPath, force: op.force === true }
        throw new Error(`cannot remove ${token}: Directory not empty`)
      }
    }
  } else if (op.dirOnly && !op.recursive) {
    throw new Error(`cannot remove ${token}: Not a directory`)
  }
  return {
    from: absPath,
    entry,
    root,
    realTrash,
    force: op.force === true,
    recursive: op.recursive === true,
    dirOnly: op.dirOnly === true,
    allowEmptyDir: op.allowEmptyDir === true,
  }
}

// Everything validatePath accepts, for approval and pre-commit inspection.
export async function validateOps(ops, context) {
  const targets = []
  for (const op of ops) {
    if (op.paths.length === 0) throw new Error('a delete is missing a path')
    for (const token of op.paths) targets.push(await validatePath(token, op, context))
  }
  return targets
}

function movedAncestor(from, placed) {
  const path = resolve(from)
  return placed.some(dir => path !== dir && within(path, dir))
}

// On POSIX, no-clobber rollback uses link() or COPYFILE_EXCL copyFile().
// Under Linux fs.protected_hardlinks=1, link() fails with EPERM on files owned
// by another user, and copyFile() fails with EACCES when the file is unreadable
// (likewise on cross-device moves of any unreadable file). Verify rollbackability
// before moving any entry in a multi-target apply_patch batch so rollback cannot
// strand files in trash.
async function assertBatchRollbackable(targets, context) {
  const platform = context.platform ?? process.platform
  if (platform === 'win32') return
  const realTargets = targets.filter(target => target.missing !== true && target.skipped !== true && target.to === undefined)
  if (realTargets.length <= 1) return
  const euid = typeof process.geteuid === 'function' ? process.geteuid() : undefined
  const trashStat = context.trashRoot !== undefined
    ? await lstat(context.trashRoot).catch(() => lstat(dirname(context.trashRoot)).catch(() => undefined))
    : undefined
  const trashDev = typeof trashStat?.dev === 'number' ? trashStat.dev : undefined
  const checked = new Set()
  for (const target of realTargets) {
    if (checked.has(target.entry)) continue
    checked.add(target.entry)
    const info = await lstat(target.entry).catch(() => undefined)
    if (!info?.isFile?.()) continue
    const foreignOwned = typeof euid === 'number' && typeof info.uid === 'number' && info.uid !== euid
    const crossDevice = trashDev !== undefined && typeof info.dev === 'number' && info.dev !== trashDev
    if (!foreignOwned && !crossDevice) continue
    const readable = await access(target.entry, fsConstants.R_OK).then(() => true, () => false)
    if (!readable) {
      throw new Error(`cannot safely roll back ${target.from}: file is not readable and cannot be hard-linked back, so nothing was moved`)
    }
  }
}

async function commitTargets(targets, context) {
  if (context.tool === 'apply_patch') await assertBatchRollbackable(targets, context)
  const moved = []
  const placed = []
  for (const target of targets) {
    if (target.missing === true || target.skipped === true || target.to !== undefined) {
      moved.push(target)
      continue
    }
    try {
      const to = await place(target, context)
      moved.push({ ...target, to })
      placed.push(target.entry)
    } catch (error) {
      // Validation saw the path, then an earlier place in this batch removed it:
      // `rm -f dup dup`, or `rm -rf parent parent/child` after parent is gone.
      if (error?.code === 'ENOENT' && (target.force === true || movedAncestor(target.entry, placed))) {
        moved.push({ ...target, missing: true })
        continue
      }
      if (context.tool === 'apply_patch') {
        try {
          await rollbackMoved(moved, context)
        } catch (rollbackError) {
          const detail = error instanceof Error ? error.message : String(error)
          const kept = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
          throw new Error(`${detail}; ${kept}`, { cause: error })
        }
      }
      throw error
    }
  }
  return moved
}

function reportMoved(moved) {
  const lines = moved.filter(item => item.to !== undefined).map(item => `- ${item.from} → ${item.to}`)
  if (lines.length === 0) return 'Nothing was removed. The recycle bin is on; missing paths were left as the delete command would leave them.'
  return ['Moved to the recycle bin:', ...lines].join('\n')
}

const LINK_FALLBACK_CODES = new Set(['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS', 'EMLINK'])
const execFileAsync = promisify(execFile)

// Distinguish an NTFS directory junction (<JUNCTION>) from a regular Windows
// symlink (<SYMLINK>/<SYMLINKD>) using non-admin Windows primitives so both live
// and dangling junctions roll back with explicit type 'junction' without elevation
// and without ever converting a regular symlink into a junction.
async function windowsLinkType(src, linkTarget) {
  try {
    const { stdout } = await execFileAsync('cmd.exe', ['/u', '/d', '/v:off', '/c', 'dir /a:l "%__DSBOT_DIR%"'], {
      encoding: 'buffer',
      windowsHide: true,
      windowsVerbatimArguments: true,
      timeout: 3000,
      env: { ...process.env, __DSBOT_DIR: dirname(src) },
    })
    const text = stdout.toString('utf16le')
    const leafPrefix = `${basename(src).toLowerCase()} [`
    for (const line of text.split(/\r?\n/)) {
      const match = /<(JUNCTION|SYMLINKD|SYMLINK)>\s+(.*)\s*$/i.exec(line)
      if (match === null) continue
      const rest = match[2].trimEnd()
      if (rest.toLowerCase().startsWith(leafPrefix) && rest.endsWith(']')) {
        return match[1].toUpperCase() === 'JUNCTION' ? 'junction' : undefined
      }
    }
  } catch {
    // Fall through to PowerShell Get-Item when cmd.exe is unavailable.
  }
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '[Console]::Out.Write((Get-Item -LiteralPath $env:__DSBOT_SRC -Force).LinkType)'],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
        env: { ...process.env, __DSBOT_SRC: src },
      },
    )
    const kind = stdout.trim().toLowerCase()
    if (kind === 'junction') return 'junction'
    if (kind === 'symboliclink') return undefined
  } catch {
    // Fall through to directory stat check when both shells are unavailable.
  }
  if (isAbsolute(linkTarget)) {
    const targetInfo = await stat(src).catch(() => undefined)
    if (targetInfo?.isDirectory?.() === true) return 'junction-fallback'
  }
  return undefined
}

// Place a trash entry back at dst with kernel-enforced no-clobber semantics so
// a concurrent save arriving after the absence check can never be overwritten.
// Returns false (leaving src intact in trash) whenever atomic no-clobber fails.
async function restoreEntryNoClobber(src, dst, platform = process.platform) {
  const info = await lstat(src).catch(() => undefined)
  if (info === undefined) return false
  if (info.isSymbolicLink()) {
    const linkTarget = await readlink(src).catch(() => undefined)
    if (linkTarget === undefined) return false
    const linkType = platform === 'win32' ? await windowsLinkType(src, linkTarget) : undefined
    try {
      if (linkType === 'junction') {
        await symlink(linkTarget, dst, 'junction')
      } else {
        try {
          await symlink(linkTarget, dst)
        } catch (error) {
          if (linkType === 'junction-fallback' && error?.code === 'EPERM') {
            await symlink(linkTarget, dst, 'junction')
          } else {
            throw error
          }
        }
      }
    } catch {
      return false
    }
    try {
      await unlink(src)
    } catch {
      return false
    }
    return true
  }
  if (info.isFile()) {
    try {
      await link(src, dst)
    } catch (error) {
      if (!LINK_FALLBACK_CODES.has(error?.code)) return false
      try {
        await copyFile(src, dst, fsConstants.COPYFILE_EXCL)
      } catch {
        return false
      }
    }
    try {
      await unlink(src)
    } catch {
      return false
    }
    return true
  }
  // Directories and special files lack a portable atomic no-clobber restore in
  // node:fs (multi-step mkdir + child copy would race against a symlink swap on
  // dst, split contents on partial failure, and drop mode/setgid/ownership).
  // Fail closed and leave the entire payload intact in trash.
  return false
}

// Restore one trash payload only into its original, verified parent directory
// chain. Never mkdir through or rename into a parent that was replaced by a
// symlink/junction; when verification fails the trash payload stays untouched.
async function restoreFile(item, context) {
  const { rt, platform = process.platform } = context
  const posixPin = platform !== 'win32'
  const realTrash = context.trashRoot !== undefined
    ? await realpath(context.trashRoot).catch(() => resolve(context.trashRoot))
    : undefined
  const from = resolve(item.entry)
  const rawTo = resolve(item.to)
  // Resolve only the payload's containing directory (never following a symlink
  // payload itself) so rollback works when the configured Bot home is symlinked.
  const toParentReal = await realpath(dirname(rawTo)).catch(() => undefined)
  const to = toParentReal === undefined ? undefined : join(toParentReal, basename(rawTo))
  if (realTrash === undefined || to === undefined || !within(to, realTrash)) return false
  const rootPath = resolve(item.root)
  const parentPath = dirname(from)
  const relParent = relative(rootPath, parentPath)
  if (isAbsolute(relParent) || relParent === '..' || relParent.startsWith(`..${sep}`)) return false
  const dirSegments = relParent === '' ? [] : relParent.split(sep).filter(Boolean)
  if (dirSegments.some(segment => segment === '.' || segment === '..')) return false
  const pinned = []
  try {
    const rootReal = await realpath(rootPath).catch(() => undefined)
    if (rootReal === undefined) return false
    let at = rootPath
    for (let index = -1; index < dirSegments.length; index += 1) {
      if (index >= 0) at = join(at, dirSegments[index])
      let info
      if (posixPin) {
        let handle
        try {
          handle = await openPinnedDir(at)
        } catch {
          return false
        }
        pinned.push(handle)
        info = await handle.stat().catch(() => undefined)
        if (platform === 'linux') {
          const fdPath = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => undefined)
          if (fdPath === undefined || fdPath.endsWith(' (deleted)')) return false
        }
      } else {
        info = await lstat(at).catch(() => undefined)
      }
      if (!info?.isDirectory?.() || info.isSymbolicLink?.() === true
        || await isWindowsReparsePoint(at, info, platform)) return false
      const disk = await realpath(at).catch(() => undefined)
      if (disk === undefined || !await sameRealEntry(at, disk, { platform })) return false
      if (index === -1) {
        if (disk !== rootReal && !(await sameRealEntry(disk, rootReal, { platform }))) return false
      } else if (disk === rootReal || !within(disk, rootReal)) {
        return false
      }
      if (index >= 0) {
        try { await assertEntryAllowed(disk, realTrash, rt, from) } catch { return false }
      }
    }
    const leafName = basename(from)
    const parentHandle = posixPin ? pinned.at(-1) : undefined
    const targetPath = platform === 'linux' && parentHandle !== undefined
      ? `/proc/self/fd/${parentHandle.fd}/${leafName}`
      : from
    // Fast-path absence check through the verified target path, followed by
    // atomic no-clobber placement so concurrent saves can never be overwritten.
    const existing = await lstat(targetPath).catch(error => error?.code === 'ENOENT' ? undefined : null)
    if (existing !== undefined) return false
    if (!(await restoreEntryNoClobber(to, targetPath, platform))) return false
    const trashDir = dirname(dirname(to))
    if (resolve(dirname(trashDir)) === resolve(realTrash)) {
      await rm(trashDir, { recursive: true, force: true }).catch(() => {})
    }
    return true
  } finally {
    await closeHandles(pinned)
  }
}

// Reverse order: a child moved before its parent has to land back inside the
// restored parent. Each place() call uses its own trash/<stamp>-<id> directory.
async function rollbackMoved(moved, context) {
  const placed = moved.filter(item => typeof item.to === 'string')
  const preserved = []
  for (let i = placed.length - 1; i >= 0; i -= 1) {
    const item = placed[i]
    if (!(await restoreFile(item, context))) preserved.push(item.to)
  }
  if (preserved.length > 0) {
    throw new Error(`some files could not be restored safely; preserved recycle bin payloads at ${preserved.join(', ')}`)
  }
}

// Read-only windows of the host: a Session in read-only sandbox mode, the
// read-only span of a scheduled check, or a host that does not hold state.lock.
// Do not delegate a blocked delete. A native tool may accept an escalation.
function writableNow(rt, exec) {
  if (rt.readOnly?.() !== undefined) return false
  if (rt.inScheduledCheck?.() === true) return false
  try {
    const session = exec?.agent?.session
    const mode = rt.ctx?.get?.('sandboxPolicy')?.resolve?.(session === undefined ? {} : { session })?.mode
    if (mode === 'read-only') return false
  } catch {
    return false
  }
  return true
}

function realDelete(target) {
  return target.entry !== undefined && target.missing !== true && target.skipped !== true
}

// A shell delete into an extra folder asks the user, the same approval the
// real shell tool would raise for writing outside the workspace. Targets in
// the primary root (or already missing) are covered by the existing boundary.
// A missing primary root is not a pass: every real target asks.
function outsidePrimary(targets, primaryRoot) {
  if (primaryRoot === undefined) return targets.filter(realDelete)
  const root = resolve(primaryRoot)
  return targets.filter((target) => {
    // Canonical real paths on both sides: a symlinked workspace would read as
    // outside itself otherwise.
    if (!realDelete(target)) return false
    const path = resolve(target.entry)
    return !within(path, root) || path === root
  })
}

async function askApproval(rt, exec, targets, primaryRoot, cwd) {
  const approval = rt.ctx?.get?.('approval')
  const agent = exec.agent
  const list = outsidePrimary(targets, primaryRoot).map(target => target.from)
  const reason = `Delete ${list.length === 1 ? list[0] : `${list.length} paths`} outside the working folder into the recycle bin?`
  if (approval === undefined || agent?.session === undefined) {
    throw new Error(`${reason.slice(0, -1)}, and there is no way to ask for approval, so it was not run.`)
  }
  const request = {
    agent,
    toolName: exec.name,
    ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
    reason,
    displayReason: { en: reason, zh: `把工作文件夹外的 ${list.length === 1 ? list[0] : `${list.length} 个路径`} 删除并移入回收站吗？` },
    ...(exec.signal ? { signal: exec.signal } : {}),
  }
  const evidence = {
    kind: 'recycle-bin-delete',
    ...(typeof cwd === 'string' && cwd !== '' ? { cwd } : {}),
    paths: list,
    arguments: exec.arguments,
  }
  // Full access otherwise pins this on a local approval card. The same option
  // is what a shell delete outside the workspace uses when the recycle bin is off.
  const outcome = await (rt.requestActionApproval ?? (item => approval.request(item)))(request, evidence, { allowFullAccess: true })
  if (outcome === 'allowed-once') return
  throw new Error(outcome === 'rejected'
    ? 'The delete was not allowed, so nothing was moved.'
    : outcome === 'cancelled'
      ? 'The approval was cancelled, so nothing was moved.'
      : 'The delete needs approval, and no one could answer, so nothing was moved.')
}

async function commitDelete(rt, exec, ops, trashRoot, platform = process.platform) {
  const getContext = async () => {
    const cwd = await cwdOf(rt, exec)
    const { roots, primary } = await rootsFor(rt, exec)
    if (typeof cwd !== 'string' || cwd === '' || roots.length === 0) throw new Error('This delete has no working folder.')
    return { rt, cwd, roots, primary, trashRoot, tool: exec.name, sessionId: sessionIds(exec)[0], now: new Date(), platform }
  }
  let context = await getContext()
  let targets = await validateOps(ops, context)
  const approved = new Set(outsidePrimary(targets, context.primary).map(target => target.entry))
  if (approved.size > 0) {
    await askApproval(rt, exec, targets, context.primary, context.cwd)
    if (!writableNow(rt, exec)) throw new Error('The session is no longer writable, so nothing was moved.')
    context = await getContext()
    const latest = await validateOps(ops, context)
    if (latest.some((target, i) => target.entry !== targets[i].entry || target.from !== targets[i].from
      || target.missing !== targets[i].missing || target.skipped !== targets[i].skipped)
      || outsidePrimary(latest, context.primary).some(target => !approved.has(target.entry))) {
      throw new Error('The delete targets changed after approval, so nothing was moved.')
    }
    targets = latest
  }
  if (!writableNow(rt, exec)) throw new Error('The session is no longer writable, so nothing was moved.')
  const moved = await commitTargets(targets, context)
  return resultOf(reportMoved(moved), {
    tool: exec.name,
    moved,
    cwd: context.cwd,
    // Host-only moves have no executor deadline unless one was requested.
    timeoutMs: exec.arguments?.timeoutMs,
  })
}

// Absolute, or a literal ~/ path: anything else in a terminal depends on the
// terminal's own current directory, which the host cannot observe.
export function literalAbsolute(token, platform) {
  const path = expandHome(token)
  if (platform !== 'win32') return isAbsolute(path)
  return /^[a-z]:[\\/]/i.test(path) || /^[\\/]{2}(?![?.][\\/])[^\\/]+[\\/][^\\/]+[\\/]/.test(path)
}

const RECYCLE_BIN_PROMPT = [
  '## Recycle bin',
  'Deleting a file moves it into the recycle bin. It leaves its original path.',
  'Delete an explicit path with rm, rmdir, unlink, del, Remove-Item, or an apply_patch Delete File line, inside your working folder.',
  'Wildcards, find -delete, git clean, git rm, and a delete mixed with other commands are refused. Do not delete the working folder itself.',
].join('\n')

// PromptSection.text is synchronous. A direct subagent already carries its parent
// id; deeper parents are resolved on the execute path, which is what moves the file.
function promptFor(rt, context) {
  if (!recycleBinEnabled(rt.config)) return ''
  const agent = context?.agent
  if (ownsBot(rt, agent?.session?.id) || ownsBot(rt, agent?.id)) return RECYCLE_BIN_PROMPT
  const header = agent?.session?.header
  if (header?.origin === 'subagent' && ownsBot(rt, header.parentSession)) return RECYCLE_BIN_PROMPT
  return ''
}

export function install(rt, { platform = process.platform } = {}) {
  const { ctx } = rt
  const trashRoot = () => trashRootOf(rt.home)
  const pendingTerminals = new Map()
  const terminalLocks = new Map()
  ctx.on('agent/disposed', ({ agent }) => {
    for (const [key, entry] of pendingTerminals) {
      if (entry.owner === agent) pendingTerminals.delete(key)
    }
  })
  const reclaimTerminals = () => {
    const terminals = ctx.get?.('terminals')
    if (!terminals?.list) return
    // DSH lists all PTYs for the exact owner. Keep live prefixes and any
    // reservations whose send is still in flight, even under capacity pressure.
    const snapshots = new Map()
    for (const [key, { owner, id }] of pendingTerminals) {
      if (!owner || terminalLocks.has(key)) continue
      if (!snapshots.has(owner)) snapshots.set(owner, terminals.list(owner))
      const sessions = snapshots.get(owner)
      if (Array.isArray(sessions) && !sessions.some(s => s.sessionId === id && s.status?.kind !== 'exited')) {
        pendingTerminals.delete(key)
      }
    }
  }
  const withTerminalLock = async (key, signal, fn) => {
    const prev = terminalLocks.get(key)
    let release
    const current = new Promise((resolveLock) => { release = resolveLock })
    const tail = prev ? prev.then(() => current, () => current) : current
    terminalLocks.set(key, tail)
    tail.then(() => {
      if (terminalLocks.get(key) === tail) terminalLocks.delete(key)
    })
    try {
      if (prev) {
        if (signal?.aborted) throw signal.reason ?? new Error('Aborted')
        if (signal) {
          await new Promise((resolveWait, rejectWait) => {
            const onAbort = () => rejectWait(signal.reason ?? new Error('Aborted'))
            signal.addEventListener('abort', onAbort, { once: true })
            prev.then(
              () => { signal.removeEventListener('abort', onAbort); resolveWait() },
              () => { signal.removeEventListener('abort', onAbort); resolveWait() },
            )
          })
        } else {
          await prev
        }
      }
      if (signal?.aborted) throw signal.reason ?? new Error('Aborted')
      return await fn()
    } finally {
      release()
    }
  }

  ctx.on('tools/execute', async function recycleBinExecute(exec, next) {
    const name = exec?.name
    if (!recycleBinEnabled(rt.config) || !(await isBotExec(rt, exec))) return next()
    const terminalId = exec.arguments?.sessionId ?? exec.arguments?.session_id
    const fail = text => resultOf(text, { error: true, tool: name })
    const terminalKey = typeof terminalId === 'string' && terminalId !== ''
      ? `${sessionIds(exec)[0] ?? ''}\0${terminalId}`
      : undefined
    const runExecution = async () => {
      if (name === 'terminal_close' || (name === 'terminal_signal' && exec.arguments?.signal === 'SIGINT')) {
        const result = await next()
        if (!result?.isError && terminalKey !== undefined) pendingTerminals.delete(terminalKey)
        return result
      }
      try {
        if (name === 'apply_patch') {
          const input = exec.arguments?.input
          if (typeof input !== 'string' || input === '') return next()
          const operations = parsePatchOperations(input)
          // A patch the real parser cannot read is apply_patch's error to give.
          if (operations === null) return next()
          const split = splitPatchDeletes(input, operations ?? undefined)
          if (split.stripped !== split.deletes.length) {
            return fail('The recycle bin is on, so this delete was not run. The patch deletes could not be separated from the other changes, so nothing was changed.')
          }
          if (split.deletes.length === 0) return next()
          if (split.hasOtherOps) {
            return fail('The recycle bin is on, so this patch was not run. Put Delete File sections in a separate patch.')
          }
          if (!writableNow(rt, exec)) return fail('The session is not writable, so the delete was not run.')
          return await commitDelete(rt, exec, [{ paths: split.deletes, recursive: false, force: false, dirOnly: false }], trashRoot(), platform)
        }
        if (!SHELL_TOOLS.has(name)) return next()
        // vault_shell and the terminal tools run PowerShell on Windows. An
        // explicit bash tool stays bash.
        const tool = name === 'pwsh' || (name !== 'bash' && platform === 'win32') ? 'pwsh' : 'bash'
        const incoming = commandText(name, exec.arguments, tool)
        const pending = name === 'terminal_send' && terminalKey !== undefined ? (pendingTerminals.get(terminalKey)?.text ?? '') : ''
        if (incoming === undefined && pending === '') return next()
        const submit = exec.arguments?.submit !== false
        const terminalInput = name === 'terminal_send' ? processTerminalInput(pending, incoming ?? '', submit) : undefined
        if (terminalInput?.overflow) return fail('The terminal input is too long to verify, so it was not sent.')
        const command = terminalInput?.checkText ?? incoming
        const decision = classifyCommand(command, { tool })
        if (decision.action === 'passthrough') {
          if (terminalInput?.nextPendingInput && terminalKey === undefined) {
            return fail('A terminal session ID is required to verify partial input, so it was not sent.')
          }
          // Reserve before yielding. Evicting a live prefix could turn the next
          // harmless-looking suffix into a delete in the terminal.
          if (!terminalInput || terminalKey === undefined) return next()
          let entry = pendingTerminals.get(terminalKey)
          if (!entry && terminalInput.nextPendingInput) {
            if (pendingTerminals.size >= MAX_PENDING_TERMINALS) reclaimTerminals()
            if (pendingTerminals.size >= MAX_PENDING_TERMINALS) {
              return fail('Too many terminals have pending input. Clear or close one before sending more partial input.')
            }
            entry = { owner: exec.agent, id: terminalId, text: '' }
            pendingTerminals.set(terminalKey, entry)
          }
          try {
            const result = await next()
            if (entry && !result?.isError) entry.text = terminalInput.nextPendingInput
            return result
          } finally {
            if (entry?.text === '') pendingTerminals.delete(terminalKey)
          }
        }
        if (decision.action === 'refuse') {
          return fail(`The recycle bin is on, so this delete was not run. ${decision.reason}.`)
        }
        if (name === 'terminal_open') {
          return fail('The recycle bin is on, so this delete was not run. Opening a terminal cannot carry a delete command, because it would not create a terminal session. Run the delete with bash, pwsh, or apply_patch.')
        }
        if (name === 'terminal_send') {
          if (!submit || pending !== '' || terminalInput.nextPendingInput !== '') {
            return fail('The recycle bin is on, so this delete was not run. Clear pending terminal input and use bash, pwsh, or apply_patch.')
          }
          const relative = decision.ops.some(op => op.paths.some(token => !literalAbsolute(token, platform)))
          if (relative) {
            return fail('The terminal current directory is unknown. Use bash, pwsh, or apply_patch instead.')
          }
          return fail('A terminal delete cannot return a live viewport. Use bash, pwsh, or apply_patch instead.')
        }
        if (!writableNow(rt, exec)) return fail('The session is not writable, so the delete was not run.')
        return await commitDelete(rt, exec, decision.ops, trashRoot(), platform)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return resultOf(`The recycle bin is on, so this delete was not run. ${message}`, {
          error: true,
          tool: name,
        })
      }
    }
    if ((name === 'terminal_send' || name === 'terminal_close' || name === 'terminal_signal') && terminalKey !== undefined) {
      return withTerminalLock(terminalKey, exec.signal, runExecution)
    }
    return runExecution()
  })

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'bot-recycle-bin',
    order: 10316,
    interpolate: false,
    text: context => promptFor(rt, context),
  }), 'ds-bot: recycle bin section')
}
