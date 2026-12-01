/**
 * ports.ts — diagnosing port use. It answers from what rundev knows (the manifest
 * of this project, the registry of the others) plus what the machine says right
 * now. It never changes a port: a port is a decision of the project that owns it
 * (compose, `.env`, the code that points at it), made by that project's agent.
 */

import fs from "node:fs"
import path from "node:path"
import { checkPort, portPids, type PortCheck } from "./engine.ts"
import { exprVars, expand, hasExpr, readDotenv } from "./env.ts"
import { MANIFEST_REL, composeFiles, envDirFor, listenPort, load, type Loaded, type Service } from "./manifest.ts"
import * as R from "./registry.ts"
import { parseCompose, type ComposeService } from "./scan.ts"

// ───────────────────────────────────────────────────────────── standard ports

export interface Standard {
  label: string
  /** Ports the industry gives it (an image may have more than one: API and console). */
  ports: number[]
}

/** What an image conventionally listens on, by name. The first match wins. */
export const KNOWN_IMAGES: { match: RegExp; label: string; ports: number[] }[] = [
  { match: /postgres|postgis|timescale|pgvector/, label: "PostgreSQL", ports: [5432] },
  { match: /mariadb/, label: "MariaDB", ports: [3306] },
  { match: /mysql/, label: "MySQL", ports: [3306] },
  { match: /redis|valkey|keydb/, label: "Redis", ports: [6379] },
  { match: /mongo-express/, label: "mongo-express", ports: [8081] },
  { match: /mongo/, label: "MongoDB", ports: [27017] },
  { match: /phpmyadmin|adminer/, label: "phpMyAdmin / Adminer", ports: [8080] },
  { match: /mailpit|mailhog/, label: "Mailpit / MailHog (web UI)", ports: [8025] },
  { match: /minio/, label: "MinIO (API, console)", ports: [9000, 9001] },
  { match: /rabbitmq/, label: "RabbitMQ (AMQP, management)", ports: [5672, 15672] },
  { match: /elasticsearch|opensearch/, label: "Elasticsearch / OpenSearch", ports: [9200] },
  { match: /kibana/, label: "Kibana", ports: [5601] },
  { match: /memcached/, label: "Memcached", ports: [11211] },
  { match: /nginx|httpd|apache|caddy/, label: "web server", ports: [80] },
]

/** The standard port of a service, only when it can be told from an image (or Vite's own command). */
export function standardFor(svc: Pick<Service, "kind" | "up">, image?: string): Standard | undefined {
  if (svc.kind === "compose" && image) {
    const known = KNOWN_IMAGES.find((k) => k.match.test(image.toLowerCase()))
    return known ? { label: known.label, ports: known.ports } : undefined
  }
  if ((svc.kind === "process" || svc.kind === "interactive") && /\bvite\b/.test(svc.up ?? "")) {
    return { label: "Vite", ports: [5173] }
  }
  return undefined
}

// ─────────────────────────────────────────────────────────────── suggestions

/**
 * The next port after `base` that nobody declares and nothing listens on. The
 * convention people already use (5432 → 5433, 3306 → 3307, 8000 → 8001); a
 * privileged port moves to its 8000 form (80 → 8080, 443 → 8443).
 */
export async function suggestPort(
  base: number,
  taken: Set<number>,
  isFree: (port: number) => Promise<boolean> = async () => true,
): Promise<number | undefined> {
  const start = base < 1024 ? 8000 + base : base + 1
  for (let port = start, tries = 0; port <= 65535 && tries < 300; port++, tries++) {
    if (port === base || taken.has(port)) continue
    if (await isFree(port)) return port
  }
  return undefined
}

const freeNow = async (port: number) => (await portPids(port)).length === 0

/** Every port rundev knows is declared: all registered projects plus this manifest. */
function declaredPorts(loaded: Loaded, entries: R.ProjectEntry[]): Set<number> {
  const taken = new Set<number>()
  for (const entry of entries) for (const svc of Object.values(entry.services)) taken.add(svc.port)
  for (const svc of Object.values(loaded.manifest.services)) {
    const port = svc.kind === "browser" ? undefined : listenPort(svc)
    if (port !== undefined) taken.add(port)
  }
  return taken
}

// ─────────────────────────────────────────────────── this project, port by port

export interface PortRow {
  service: string
  kind: string
  port: number
  /** The `${VAR:-N}` the manifest declares for it, when it reads the `.env`. */
  expr?: string
  standard?: Standard & { ok: boolean }
  /** Other projects' services that declare the same port (their last known values). */
  sharedWith: R.Claim[]
  now: { state: "free" } | { state: "taken"; by: string; self: boolean; owner?: R.PortOwner; pids: number[]; containers: string[] }
  /** A free port nobody declares, when this one is shared or taken by someone else. */
  suggestion?: number
  /** The project already reads its ports from the environment (so a variable is a natural way to move one). */
  usesEnv: boolean
  /** The variables it reads, when it does. */
  envVars: string[]
  /** The compose of this project publishes something else than the manifest says. */
  composeMismatch?: { publishes: string[]; resolved: number[]; fix: Record<string, unknown> }
}

export interface PortsReport {
  project: string
  root: string
  /** OTHER projects in the registry (what this one can be compared with). */
  others: number
  rows: PortRow[]
}

const envDefinesPort = (dir: string) => Object.keys(readDotenv(dir)).some((k) => /PORT/i.test(k))

export async function portsFor(
  loaded: Loaded,
  opts: { entries?: R.ProjectEntry[]; check?: (port: number) => Promise<PortCheck>; isFree?: (port: number) => Promise<boolean> } = {},
): Promise<PortsReport> {
  const entries = opts.entries ?? R.listProjects()
  const check = opts.check ?? checkPort
  const composes = new Map<string, Record<string, ComposeService>>()
  /**
   * What the service's compose files publish TOGETHER, the way `docker compose -f a -f b` reads them: a later
   * file that declares `ports` for a service replaces the earlier ones (an override file with `ports: !override`),
   * and the image comes from the first file that has one. A file that does not exist here is skipped.
   */
  const composeOf = (svc: Service): Record<string, ComposeService> => {
    const files = composeFiles(loaded, svc)
    if (files.length === 0) return {}
    const key = files.join("\0")
    if (!composes.has(key)) {
      const merged: Record<string, ComposeService> = {}
      for (const file of files) {
        let parsed: Record<string, ComposeService> = {}
        try {
          parsed = parseCompose(fs.readFileSync(file, "utf8"))
        } catch {
          /* missing or unreadable: the other files still count */
        }
        for (const [name, info] of Object.entries(parsed)) {
          const before = merged[name]
          merged[name] = {
            ...(info.image ?? before?.image ? { image: (before?.image ?? info.image) as string } : {}),
            ports: info.ports.length ? info.ports : (before?.ports ?? []),
          }
        }
      }
      composes.set(key, merged)
    }
    return composes.get(key) as Record<string, ComposeService>
  }

  const rows: PortRow[] = await Promise.all(
    Object.entries(loaded.manifest.services)
      .filter(([, svc]) => svc.kind !== "browser" && listenPort(svc) !== undefined)
      .map(async ([name, svc]): Promise<PortRow> => {
        const port = listenPort(svc) as number
        const info = svc.kind === "compose" ? composeOf(svc)[svc.service ?? name] : undefined
        const standard = standardFor(svc, info?.image)
        const envDir = envDirFor(loaded.root, svc)
        const usesEnv = svc.portExpr !== undefined || Boolean(info?.ports.some(hasExpr)) || envDefinesPort(envDir)
        const envVars = [...new Set([...exprVars(svc.portExpr ?? ""), ...(info?.ports ?? []).flatMap(exprVars)])]

        const held = await check(port)
        const owner = held.owner
        const self = Boolean(owner && R.sameProject(owner, loaded.root))
        const now: PortRow["now"] = held.free
          ? { state: "free" }
          : {
              state: "taken",
              self,
              ...(owner ? { owner } : {}),
              pids: held.pids,
              containers: held.containers ?? [],
              by: owner
                ? R.describeOwner(owner, loaded.root)
                : held.containers?.length
                  ? `Docker container ${held.containers.join(", ")}`
                  : `pid ${held.pids.join(", ") || "?"}`,
            }

        let composeMismatch: PortRow["composeMismatch"]
        if (info && info.ports.length) {
          const vars = readDotenv(envDir)
          const resolved = info.ports
            .map((p) => expand(p, vars))
            .filter((r) => r.unresolved.length === 0 && /^\d+$/.test(r.value.trim()))
            .map((r) => Number(r.value))
          if (resolved.length && !resolved.includes(port)) {
            const expr = info.ports.find(hasExpr)
            composeMismatch = {
              publishes: info.ports,
              resolved,
              // Follow the compose's own expression when it has one; otherwise the plain number it publishes.
              fix: { services: { [name]: { port: expr && usesEnv ? expr : resolved[0] } } },
            }
          }
        }

        return {
          service: name,
          kind: svc.kind,
          port,
          ...(svc.portExpr ? { expr: svc.portExpr } : {}),
          ...(standard ? { standard: { ...standard, ok: standard.ports.includes(port) } } : {}),
          sharedWith: R.claimsOn(port, entries, loaded.root),
          now,
          usesEnv,
          envVars,
          ...(composeMismatch ? { composeMismatch } : {}),
        }
      }),
  )

  // A free alternative for every port that is shared or held by someone else.
  const taken = declaredPorts(loaded, entries)
  const isFree = opts.isFree ?? freeNow
  for (const row of rows) {
    const contested = row.sharedWith.length > 0 || (row.now.state === "taken" && !row.now.self)
    if (!contested) continue
    const suggestion = await suggestPort(row.port, taken, isFree)
    if (suggestion !== undefined) {
      row.suggestion = suggestion
      taken.add(suggestion)
    }
  }
  const self = R.entryOf(loaded).root
  return { project: path.basename(self), root: loaded.root, others: entries.filter((e) => e.root !== self).length, rows }
}

// ───────────────────────────────────────────── claims, for init / apply / doctor

export interface PortClaim {
  service: string
  port: number
  alsoDeclaredBy: R.Claim[]
  /** A free alternative, to offer — the project decides whether and how to apply it. */
  suggestion?: number
}

/** Ports this manifest shares with other known projects (no machine probing but a free-port check). */
export async function portClaims(
  loaded: Loaded,
  opts: { entries?: R.ProjectEntry[]; only?: string[]; isFree?: (port: number) => Promise<boolean> } = {},
): Promise<PortClaim[]> {
  const entries = opts.entries ?? R.listProjects()
  const taken = declaredPorts(loaded, entries)
  const isFree = opts.isFree ?? freeNow
  const out: PortClaim[] = []
  for (const [service, svc] of Object.entries(loaded.manifest.services)) {
    if (svc.kind === "browser" || (opts.only && !opts.only.includes(service))) continue
    const port = listenPort(svc)
    if (port === undefined) continue
    const alsoDeclaredBy = R.claimsOn(port, entries, loaded.root)
    if (!alsoDeclaredBy.length) continue
    const suggestion = await suggestPort(port, taken, isFree)
    if (suggestion !== undefined) taken.add(suggestion)
    out.push({ service, port, alsoDeclaredBy, ...(suggestion !== undefined ? { suggestion } : {}) })
  }
  return out
}

const who = (c: R.Claim) => `${c.project}:${c.service}`

/** The one-liners `init`, `apply` and `doctor` print. */
export function claimLines(claims: PortClaim[]): string[] {
  return claims.map(
    (c) =>
      `${c.service}: port ${c.port} is also declared by ${c.alsoDeclaredBy.map(who).join(", ")} — they cannot run at the same time` +
      (c.suggestion !== undefined
        ? `; if they must, ${c.suggestion} is free and declared by no manifest rundev knows (the project decides how to apply it: /rundev ports)`
        : ""),
  )
}

// ──────────────────────────────────────────────────────────────────── render

const age = (c: R.Claim) => {
  const a = R.ago(c.seenAt)
  return a ? ` (${a})` : ""
}

export function renderPorts(report: PortsReport): string {
  const others = report.others
  const lines = [`rundev ports · ${report.project} · compared with ${others} other known project${others === 1 ? "" : "s"}`]
  if (report.rows.length === 0) {
    lines.push("  no service declares a port")
    return lines.join("\n")
  }
  const nameW = Math.max(...report.rows.map((r) => r.service.length))
  const stdOf = (r: PortRow) => (!r.standard ? "—" : r.standard.ok ? "standard ✔" : `standard ${r.standard.ports.join("/")}`)
  const stdW = Math.max(...report.rows.map((r) => stdOf(r).length))
  for (const r of report.rows) {
    const also = r.sharedWith.length ? `also: ${r.sharedWith.map((c) => `${who(c)}${age(c)}`).join(", ")}` : "not shared"
    const now = r.now.state === "free" ? "free" : `in use by ${r.now.by}`
    lines.push(`  ${r.service.padEnd(nameW)}  :${String(r.port).padEnd(5)}  ${stdOf(r).padEnd(stdW)}  ${also} · now: ${now}`)
    if (r.expr) lines.push(`  ${" ".repeat(nameW)}  ↳ port ${r.expr} (follows the project's .env)`)
  }

  const contested = report.rows.filter((r) => r.suggestion !== undefined)
  const shared = report.rows.filter((r) => r.sharedWith.length > 0)
  lines.push("")
  if (shared.length) {
    lines.push(
      `shared: ${shared.length} of ${report.rows.length} port${report.rows.length === 1 ? "" : "s"} also declared by other projects — they cannot run at the same time as those.`,
    )
  } else if (others > 0) {
    lines.push("shared: none — no other known project declares these ports.")
  } else {
    lines.push("shared: nothing to compare with yet — no other project is in the registry (/rundev ports --index <dir> adds them).")
  }
  if (contested.length) {
    lines.push(
      `if they must run together: ${contested.map((r) => `${r.service} → ${r.suggestion}`).join(", ")} (free now and declared by no manifest rundev knows).`,
    )
    // The variable pattern is offered only to a project that already reads its ports from the environment.
    for (const r of contested) {
      if (r.expr && r.envVars.length) {
        lines.push(`  ${r.service}: it already follows ${r.envVars.join(", ")} — set it to ${r.suggestion} in .env; no manifest change needed.`)
      } else if (r.usesEnv) {
        const v = `${r.service.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_PORT`
        lines.push(`  ${r.service}: this project already reads ports from the environment; \`\${${v}:-${r.port}}\` keeps ${r.port} as the default for everyone.`)
      }
    }
  }
  for (const r of report.rows) {
    if (!r.composeMismatch) continue
    lines.push(
      `! ${r.service}: the compose publishes ${r.composeMismatch.publishes.join(", ")} (→ ${r.composeMismatch.resolved.join(", ")} here) but the manifest says ${r.port}` +
        ` — rundev_apply({ patch: ${JSON.stringify(r.composeMismatch.fix)} })`,
    )
  }
  const unstandard = report.rows.filter((r) => r.standard && !r.standard.ok)
  if (unstandard.length) {
    lines.push(
      `not standard: ${unstandard.map((r) => `${r.service} (${(r.standard as Standard).label} usually ${(r.standard as Standard).ports.join("/")})`).join(", ")}.`,
    )
  }
  lines.push("")
  lines.push("A port is the project's decision (compose, .env, the code that points at it): rundev only reports and suggests.")
  if (others > 0) lines.push("Other projects show their last known values (as of their last rundev run).")
  return lines.join("\n")
}

/** The same report for an agent: structured, with the table of standard ports it can use to configure docker. */
export function portsJson(report: PortsReport | PortsReport[]): string {
  return JSON.stringify(
    {
      ...(Array.isArray(report) ? { projects: report } : report),
      standardPorts: KNOWN_IMAGES.map((k) => ({ image: k.match.source, label: k.label, ports: k.ports })),
      guidance: [
        "rundev reports and suggests; changing a port is the project's work, done by its own agent with the project's care.",
        "Follow the project's conventions: if it already reads ports from .env use ${VAR:-standard}; if it does not, do not introduce .env for this.",
        "A new port is also an address: search the project (code, .env, compose, docs) for references to the old one, and tell the projects that consume this one (rundev.workspace.json dependencies).",
        "Ask the user before editing.",
      ],
    },
    null,
    2,
  )
}

// ─────────────────────────────────────────────────────────── the whole machine

export interface Conflict {
  port: number
  claims: R.Claim[]
}

/** Ports declared by two or more different projects. */
export function conflictsOf(entries: R.ProjectEntry[]): { conflicts: Conflict[]; ports: number; projects: number } {
  const byPort = new Map<number, R.Claim[]>()
  for (const entry of entries) {
    for (const [service, svc] of Object.entries(entry.services)) {
      const list = byPort.get(svc.port) ?? []
      list.push({ project: entry.name, root: entry.root, service, ...(entry.seenAt ? { seenAt: entry.seenAt } : {}) })
      byPort.set(svc.port, list)
    }
  }
  const conflicts = [...byPort.entries()]
    .filter(([, claims]) => new Set(claims.map((c) => c.root)).size > 1)
    .sort(([a], [b]) => a - b)
    .map(([port, claims]) => ({ port, claims }))
  return { conflicts, ports: byPort.size, projects: entries.length }
}

export function renderConflicts(entries: R.ProjectEntry[]): string {
  const { conflicts, ports, projects } = conflictsOf(entries)
  const lines = [`rundev ports · all known projects (${projects} with ports, ${ports} distinct port${ports === 1 ? "" : "s"})`]
  if (projects === 0) {
    lines.push("  the registry is empty: /rundev ports --index <dir> registers the manifests under a directory.")
    return lines.join("\n")
  }
  if (conflicts.length === 0) {
    lines.push("  no port is declared by two projects ✔")
    return lines.join("\n")
  }
  const w = Math.max(...conflicts.map((c) => String(c.port).length))
  for (const c of conflicts) lines.push(`  ${String(c.port).padEnd(w)}  ${c.claims.map((x) => `${who(x)}${age(x)}`).join(" · ")}`)
  lines.push("")
  lines.push(`${conflicts.length} shared port${conflicts.length === 1 ? "" : "s"}: the projects on the same line cannot run at the same time. Ports declared by one project only are not listed.`)
  lines.push("Last known values: each project refreshes its own entry whenever rundev runs there.")
  return lines.join("\n")
}

// ────────────────────────────────────────────────────────────────────── index

const SKIP_DIRS = new Set(["node_modules", "vendor", "dist", "build", "target", "venv", "Pods", "DerivedData", "__pycache__"])

/** Projects with a manifest under `dir` (a repo that has one is not searched any deeper). */
export function findManifests(dir: string, depth = 4, limit = 3000): string[] {
  const found: string[] = []
  const queue: [string, number][] = [[path.resolve(dir), 0]]
  let visited = 0
  while (queue.length && visited++ < limit) {
    const [current, level] = queue.shift() as [string, number]
    if (fs.existsSync(path.join(current, MANIFEST_REL))) {
      found.push(current)
      continue
    }
    if (level >= depth) continue
    let children: fs.Dirent[]
    try {
      children = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
      if (child.isDirectory() && !child.name.startsWith(".") && !SKIP_DIRS.has(child.name)) {
        queue.push([path.join(current, child.name), level + 1])
      }
    }
  }
  return found
}

export interface IndexResult {
  dir: string
  recorded: { name: string; root: string; ports: number[] }[]
  skipped: { root: string; reason: string }[]
}

/** Registers every manifest under `dir` once (what opening each project would do). */
export function indexProjects(dir: string): IndexResult {
  const out: IndexResult = { dir: path.resolve(dir), recorded: [], skipped: [] }
  for (const root of findManifests(dir)) {
    const loaded = load(root, path.join(root, MANIFEST_REL))
    if (loaded.parseError) {
      out.skipped.push({ root, reason: `invalid JSON — ${loaded.parseError}` })
      continue
    }
    R.record(loaded)
    const entry = R.entryOf(loaded)
    out.recorded.push({ name: entry.name, root: entry.root, ports: Object.values(entry.services).map((s) => s.port) })
  }
  return out
}

export function renderIndex(r: IndexResult): string {
  const found = r.recorded.length + r.skipped.length
  const lines = [
    `rundev ports · indexed ${R.tilde(r.dir)}: ${found} manifest${found === 1 ? "" : "s"} found — ${r.recorded.length} read${r.skipped.length ? `, ${r.skipped.length} skipped` : ""}`,
  ]
  const w = Math.max(0, ...r.recorded.map((p) => p.name.length))
  for (const p of r.recorded) lines.push(`  ${p.name.padEnd(w)}  ${p.ports.length ? p.ports.map((x) => `:${x}`).join(" ") : "(no ports)"}`)
  for (const s of r.skipped) lines.push(`  ! ${R.tilde(s.root)}: ${s.reason}`)
  if (r.recorded.length === 0) lines.push("  nothing found: the manifests live in <repo>/.opencode/rundev.json (searched 4 levels deep).")
  else lines.push("", "Now /rundev ports --all shows which of them share a port.")
  return lines.join("\n")
}
