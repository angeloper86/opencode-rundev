/**
 * scan.ts — deterministic inspection that feeds `init`.
 *
 * It never guesses silently: whatever it cannot determine is returned as a
 * `TODO` note for the user/agent to resolve.
 */

import fs from "node:fs"
import path from "node:path"
import { expand, hasExpr, readDotenv } from "./env.ts"
import type { Manifest, Service } from "./manifest.ts"

export interface ScanResult {
  draft: Manifest
  notes: string[]
  signals: Record<string, unknown>
}

const COMPOSE_NAMES = [
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
  "docker-compose.dev.yml",
  "docker-compose.dev.yaml",
]

function readJson(file: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

export interface ComposeService {
  image?: string
  /**
   * The HOST side of every published port, as written: `5432`, or an expression
   * (`${DB_PORT:-5432}`) when the compose already reads it from the environment.
   */
  ports: string[]
}

/** Splits on `:` outside `${…}` (the default of an expression has its own colon). */
function splitPort(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ""
  for (const ch of text) {
    if (ch === "{") depth++
    else if (ch === "}") depth = Math.max(0, depth - 1)
    if (ch === ":" && depth === 0) {
      parts.push(current)
      current = ""
    } else current += ch
  }
  parts.push(current)
  return parts
}

/**
 * The host side of a short-syntax port: `80:80`, `"127.0.0.1:5432:5432"`,
 * `${DB_PORT:-5432}:5432`, `8080:80/tcp`. A bare container port (`3000`) publishes
 * on a random host port, and a range (`3000-3005:3000-3005`) is not one port:
 * neither is a port the manifest can name.
 */
export function hostPortOf(item: string): string | undefined {
  const parts = splitPort(item.trim())
  if (parts.length < 2 || parts.length > 3) return undefined
  const host = parts[parts.length - 2].trim()
  return /^\d+$/.test(host) || hasExpr(host) ? host : undefined
}

export function parseCompose(text: string): Record<string, ComposeService> {
  const services: Record<string, ComposeService> = {}
  let inServices = false
  let current: string | null = null
  let inPorts = false
  // A compose may indent with 2 spaces or 4: the first key under `services:` says which.
  let indent: number | null = null
  for (const raw of text.split("\n")) {
    if (/^services:\s*(#.*)?$/.test(raw)) {
      inServices = true
      continue
    }
    if (inServices && /^\S/.test(raw) && !raw.startsWith("#")) break
    if (inServices && indent === null) {
      const first = /^( +)[A-Za-z0-9_.-]+:\s*(#.*)?$/.exec(raw)
      if (first) indent = first[1].length
    }
    const svc = inServices && indent !== null ? new RegExp(`^ {${indent}}([A-Za-z0-9_.-]+):\\s*(#.*)?$`).exec(raw) : null
    if (inServices && svc) {
      current = svc[1]
      services[current] = { ports: [] }
      inPorts = false
      continue
    }
    if (!current) continue
    const image = /^\s+image:\s*["']?([^\s"'#]+)/.exec(raw)
    if (image) services[current].image = image[1]
    // `ports:` may carry a merge tag (`ports: !override`, `!reset`) in a compose override file
    if (/^\s+ports:\s*(?:!(?:override|reset)\s*)?(#.*)?$/.test(raw)) {
      inPorts = true
      continue
    }
    if (inPorts) {
      if (/^\s*(#.*)?$/.test(raw)) continue
      // long syntax: `- target: 80` / `published: "8080"`
      const published = /^\s+(?:-\s+)?published:\s*["']?([^"'\s#]+)["']?/.exec(raw)
      if (published) {
        if (/^\d+$/.test(published[1]) || hasExpr(published[1])) services[current].ports.push(published[1])
        continue
      }
      const item = /^\s+-\s*["']?([^"'\s#]+)["']?/.exec(raw)
      if (item && !/^(target|published|protocol|mode|host_ip):/.test(item[1])) {
        const host = hostPortOf(item[1])
        if (host) services[current].ports.push(host)
        continue
      }
      if (item) continue
      if (/^\s+\S/.test(raw) && !/^\s+(target|protocol|mode|host_ip):/.test(raw)) inPorts = false
    }
  }
  return services
}

/** The compose file(s) a repo keeps at its root, first match wins. */
export function composeFileAt(root: string): string | undefined {
  return COMPOSE_NAMES.find((f) => fs.existsSync(path.join(root, f)))
}

/** Registers the project browser once (vite, or a web server in compose). */
function addBrowser(url: string, services: Record<string, Service>, defaults: string[], notes: string[]) {
  if (services.browser) return
  services.browser = { kind: "browser", url, profile: ".opencode/.chrome-profile" }
  defaults.push("browser")
  // The scan is read-only; `init` is what adds the profile to .gitignore.
  notes.push("browser: the profile lives in .opencode/.chrome-profile/ (init gitignores it)")
}

/** Compose services that are tooling, not the app you open in a browser. */
const TOOL_SERVICES = /phpmyadmin|adminer|mailhog|mailpit|minio|redis|mysql|mariadb|postgres|mongo|elastic|kibana|grafana|rabbit/i
/** Compose services that usually serve the app. */
const WEB_SERVICES = /nginx|apache|caddy|httpd|web|app|frontend|site|proxy/i
const HTTP_PORTS = new Set([80, 443, 3000, 4200, 5000, 5173, 8000, 8080, 8081, 8888])

const PORT_KEYS = new Set(["SERVER_PORT", "PORT", "APP_PORT"])

/**
 * The port the project's own `.env` already defines for its server (`PORT`,
 * `APP_PORT`, `SERVER_PORT`), with the variable it came from. Only an active
 * `KEY=number` line counts: a project that does not use `.env` for this gets none.
 */
function envPort(root: string): { key: string; value: number } | null {
  const env = readDotenv(root)
  const key = Object.keys(env).find((k) => PORT_KEYS.has(k) && /^\d+$/.test(env[k]))
  return key ? { key, value: Number(env[key]) } : null
}

/** What the manifest writes for a port taken from the `.env`: `${PORT:-8000}`, the value it has today as the default. */
const envExpr = (p: { key: string; value: number }) => `\${${p.key}:-${p.value}}`

/** The file takes a `${VAR:-N}` text where the loaded manifest has a number: the loader resolves it. */
const portExpr = (expr: string): number => expr as unknown as number

/** Looks for a real health route in the source instead of guessing the root. */
function findHealthPath(dir: string, depth = 3): string | null {
  if (depth < 0) return null
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue
    const abs = path.join(dir, e.name)
    if (e.isDirectory()) {
      const hit = findHealthPath(abs, depth - 1)
      if (hit) return hit
      continue
    }
    if (!/\.(ts|js|mjs)$/.test(e.name)) continue
    try {
      const text = fs.readFileSync(abs, "utf8")
      if (/["'`]\/health["'`]/.test(text)) return "/health"
    } catch {
      /* ignore */
    }
  }
  return null
}

/** `port` is a number, or the `${VAR:-N}` text the manifest carries for it. */
function healthUrl(root: string, port: number | string): string {
  for (const dir of ["src", "app", "server", "api", "lib"]) {
    const abs = path.join(root, dir)
    if (!fs.existsSync(abs)) continue
    const hit = findHealthPath(abs)
    if (hit) return `http://localhost:${port}${hit}`
  }
  return `http://localhost:${port}`
}

export function scan(root: string): ScanResult {
  const notes: string[] = []
  const services: Record<string, Service> = {}
  const signals: Record<string, unknown> = {}
  const defaults: string[] = []
  let draftDefault: string[] | null = null
  let viteUrl: string | null = null
  let composeWebUrl: string | null = null
  let vscodeUrl: string | null = null

  // ── docker compose
  const compose = composeFileAt(root)
  if (compose) {
    const parsed = parseCompose(fs.readFileSync(path.join(root, compose), "utf8"))
    signals.compose = { file: compose, services: parsed }
    // `docker compose` resolves `${VAR}` against the `.env` next to the compose file
    const dotenv = readDotenv(root)
    for (const [name, info] of Object.entries(parsed)) {
      // The port is written as the compose has it: a number, or the `${VAR:-N}` it already
      // reads from the environment (never a variable the project does not use).
      const written = info.ports[0]
      const resolved = written === undefined ? undefined : expand(written, dotenv)
      const port =
        resolved && resolved.unresolved.length === 0 && /^\d+$/.test(resolved.value.trim()) ? Number(resolved.value) : undefined
      const viaEnv = written !== undefined && hasExpr(written)
      services[name] = {
        kind: "compose",
        file: compose,
        service: name,
        ...(port ? { port: viaEnv ? portExpr(written as string) : port } : {}),
      }
      if (name.includes("db") || name.includes("postgres") || name.includes("mysql") || name.includes("redis")) {
        defaults.push(name)
      }
      // the app you open in a browser: a web server (nginx, apache…) that is not tooling
      if (
        !TOOL_SERVICES.test(name) &&
        (WEB_SERVICES.test(name) || (port && HTTP_PORTS.has(port)))
      ) {
        if (!composeWebUrl) {
          composeWebUrl = viaEnv
            ? `http://localhost:${written}`
            : !port || port === 80 || port === 443
              ? "http://localhost"
              : `http://localhost:${port}`
        }
      }
      if (viaEnv && port) notes.push(`compose/${name}: port \`${written}\` is the compose's own expression (today ${port}); the manifest follows it`)
      if (!port) {
        notes.push(
          written !== undefined && hasExpr(written)
            ? `compose/${name}: \`${written}\` has no value in .env and no default → TODO`
            : `compose/${name}: could not read the host port → TODO`,
        )
      }
    }
    if (Object.keys(parsed).length === 0) notes.push(`could not parse services from ${compose} → TODO`)
  }

  // ── node / deno app server
  const pkg = readJson(path.join(root, "package.json"))
  if (pkg?.scripts?.dev) {
    const port = envPort(root)
    const expr = port ? envExpr(port) : undefined
    const isVite = Object.keys(pkg.dependencies ?? {}).some((d) => d === "vite") ||
      Object.keys(pkg.devDependencies ?? {}).some((d) => d === "vite")
    services.app = {
      kind: "process",
      up: isVite ? "yarn dev -- --port 5173 --strictPort" : "yarn dev",
      ...(isVite ? { port: 5173 } : expr ? { port: portExpr(expr) } : {}),
      ...(expr && port ? { health: healthUrl(root, expr) } : {}),
    }
    defaults.push("app")
    notes.push(
      `service "app" comes from package.json's dev script — rename it if you like: "api", "backend", "front", "web"…`,
    )
    if (expr && port && !isVite) notes.push(`app: the port follows your .env (\`${expr}\`, today ${port})`)
    if (!isVite && !port) notes.push("app: could not find the port in .env → TODO")
    if (isVite) {
      viteUrl = "http://localhost:5173"
    }
  }
  const deno = readJson(path.join(root, "deno.json")) ?? readJson(path.join(root, "deno.jsonc"))
  if (deno?.tasks?.dev && !services.app) {
    const port = envPort(root)
    services.api = { kind: "process", up: "deno task dev", ...(port ? { port: portExpr(envExpr(port)) } : {}) }
    defaults.push("api")
    notes.push(port ? `api: the port follows your .env (\`${envExpr(port)}\`, today ${port}) — confirm it` : "api: confirm the port → TODO")
  }

  // ── flutter
  if (fs.existsSync(path.join(root, "pubspec.yaml"))) {
    const hasAndroid = fs.existsSync(path.join(root, "android"))
    const hasIos = fs.existsSync(path.join(root, "ios"))
    const envFile = path.join(root, ".env")
    const sections = fs.existsSync(envFile)
      ? [...fs.readFileSync(envFile, "utf8").matchAll(/^#\s*([A-Z][A-Z0-9_]*)\s*$/gm)].map((m) => m[1])
      : []
    signals.flutter = { envSections: sections }
    if (sections.length) {
      notes.push(`flutter: .env already has sections (${sections.join(", ")}); using them as envSection per target`)
    } else {
      notes.push("flutter: if you switch platform via .env, declare sections → TODO")
    }
    services.app = {
      kind: "interactive",
      up: "flutter run",
      defaultTarget: "android",
      targets: {
        // No `device`: rundev resolves the connected emulator / booted simulator
        // and passes `-d` when it opens the panel. Pin one only if you must.
        android: {
          ...(hasAndroid ? { requires: ["emulator"] } : {}),
          ...(sections.includes("ANDROID") ? { envSection: "ANDROID" } : {}),
        },
        ios: {
          ...(hasIos ? { requires: ["simulator"] } : {}),
          ...(sections.includes("IOS") ? { envSection: "IOS" } : {}),
        },
        web: { device: "chrome" },
      },
    }
    if (hasAndroid) {
      services.emulator = { kind: "emulator", avd: "TODO (machine-specific: see rundev.local.json)", waitMs: 180_000 }
    }
    if (hasIos) {
      services.simulator = { kind: "simulator", device: "TODO (machine-specific: see rundev.local.json)", waitMs: 90_000 }
    }
    defaults.unshift("app")
    draftDefault = ["app"] // `app` pulls its device (emulator/simulator) through `requires`
  }

  // ── .vscode/launch.json (the historical truth)
  const launch = readJson(path.join(root, ".vscode", "launch.json"))
  if (launch?.configurations) {
    const urls = (launch.configurations as any[]).map((c) => c?.url).filter(Boolean)
    if (urls.length) {
      signals.vscodeChromeUrl = urls
      // what VS Code was opening is the best guess for the project browser (local URLs only)
      vscodeUrl = urls.find((u: string) => /localhost|127\.0\.0\.1|\.local\b|\.test\b|local\./i.test(u)) ?? null
    }
  }

  // one project browser: VS Code's URL wins, then the compose web server, then vite
  const browserUrl = vscodeUrl ?? composeWebUrl ?? viteUrl
  if (browserUrl) addBrowser(browserUrl, services, defaults, notes)

  const draft: Manifest = {
    version: 1,
    // default = everything detected; trim it by hand if a service is optional
    default: draftDefault ?? [...new Set([...defaults, ...Object.keys(services)])],
    services,
  }
  if (Object.keys(services).length === 0) notes.push("no services detected: write the manifest by hand")
  return { draft, notes, signals }
}
