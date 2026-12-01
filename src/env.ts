/**
 * env.ts — a project's own `.env`, read ONLY to resolve the `${VAR:-default}`
 * expressions a manifest declares for its ports (and the URLs that carry them).
 *
 * Two rules keep it safe:
 *  - only the project's `.env` file counts. The environment of the process that
 *    runs rundev never does: an OpenCode launched with `PORT=3000` must not leak
 *    into every project.
 *  - nothing here is stored. The registry keeps the port that was actually used,
 *    never the variable or any other value of the file.
 */

import fs from "node:fs"
import path from "node:path"

/**
 * `KEY=value` lines that are not commented out. Quotes are removed, an unquoted
 * value loses its ` # comment`, a repeated key keeps the last value (as dotenv
 * and docker compose do). The `# ANDROID` / `# IOS` sections of a Flutter `.env`
 * are comments, so what a person commented out never counts.
 */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line)
    if (!m) continue
    let value = m[2]
    const quote = value[0]
    if (quote === '"' || quote === "'") {
      const end = value.indexOf(quote, 1)
      value = end > 0 ? value.slice(1, end) : value.slice(1)
    } else {
      const comment = value.search(/\s#/)
      if (comment >= 0) value = value.slice(0, comment)
      value = value.trim()
    }
    out[m[1]] = value
  }
  return out
}

export function dotenvPath(dir: string): string {
  return path.join(dir, ".env")
}

/** The `.env` of a directory; `{}` when there is none (or it cannot be read). */
export function readDotenv(dir: string): Record<string, string> {
  try {
    return parseDotenv(fs.readFileSync(dotenvPath(dir), "utf8"))
  } catch {
    return {}
  }
}

const EXPR = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])([^}]*))?\}/g

/** Does the text carry a `${VAR}` / `${VAR:-default}` expression? */
export function hasExpr(text: unknown): boolean {
  return typeof text === "string" && /\$\{[A-Za-z_][A-Za-z0-9_]*(?::?[-?+][^}]*)?\}/.test(text)
}

/** The variable names an expression reads, in order. */
export function exprVars(text: string): string[] {
  return [...text.matchAll(EXPR)].map((m) => m[1])
}

export interface Expanded {
  value: string
  /** Variables that have no value in the `.env` and no default (the text is left as written). */
  unresolved: string[]
}

/**
 * Expands `${VAR}`, `${VAR:-d}` (default when unset or empty) and `${VAR-d}`
 * (default when unset) against `vars`. `${VAR:?msg}` and a bare `${VAR}` need a
 * value; anything fancier (`:+`) is reported as unresolved instead of guessed.
 */
export function expand(text: string, vars: Record<string, string>): Expanded {
  const unresolved: string[] = []
  const value = text.replace(EXPR, (whole, name: string, op: string | undefined, arg: string | undefined) => {
    const have = Object.prototype.hasOwnProperty.call(vars, name)
    const current = have ? vars[name] : undefined
    const empty = current === undefined || current === ""
    if (op === "-" || op === ":-") {
      const useDefault = op === ":-" ? empty : current === undefined
      return useDefault ? (arg ?? "") : (current as string)
    }
    if (op === "+" || op === ":+") {
      unresolved.push(name)
      return whole
    }
    if (empty) {
      unresolved.push(name)
      return whole
    }
    return current as string
  })
  return { value, unresolved: [...new Set(unresolved)] }
}

/** The default an expression falls back to (`${DB_PORT:-5432}` → `5432`), when it has one. */
export function exprDefault(text: string): string | undefined {
  const m = /\$\{[A-Za-z_][A-Za-z0-9_]*:?-([^}]*)\}/.exec(text)
  return m ? m[1] : undefined
}
