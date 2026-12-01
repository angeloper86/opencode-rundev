/**
 * registry.ts — which rundev project declares which port, on this machine.
 *
 * rundev knows manifests, nothing else: it does not open other projects' composes
 * or code. What it does know about a project is what that project's own manifest
 * said the last time rundev ran there, so every run records it here:
 *
 *   ~/.cache/opencode-rundev/projects/<hash>.json   one file per project
 *
 * The entry holds the port that was actually used (resolved, never the `${VAR}`
 * that produced it) and nothing from the `.env`. Only the project rundev is
 * running in is written; the others are read as last known, with their age.
 * The one check made on read is that the manifest still exists — otherwise the
 * entry is dropped. Node only, no dependency on the engine.
 */

import { execFile } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { MANIFEST_REL, listenPort, type Loaded } from "./manifest.ts"

export function projectsDir(): string {
  return process.env.RUNDEV_PROJECTS_DIR || path.join(os.homedir(), ".cache", "opencode-rundev", "projects")
}

export interface RegService {
  /** The port that was resolved and used. */
  port: number
  kind: string
  /** compose: the service name inside the compose file (how a container is told apart). */
  compose?: string
}

export interface ProjectEntry {
  root: string
  name: string
  services: Record<string, RegService>
  /** Last time rundev ran in that project (the file's mtime). Not stored in the file. */
  seenAt?: number
}

/** A claim on a port by a service of another project. */
export interface Claim {
  project: string
  root: string
  service: string
  seenAt?: number
}

const real = (p: string): string => {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

const fileFor = (root: string) =>
  path.join(projectsDir(), `${crypto.createHash("sha1").update(root).digest("hex").slice(0, 16)}.json`)

/** What a manifest declares, as the registry keeps it (browsers, emulators and devices have no port of their own). */
export function entryOf(loaded: Loaded): ProjectEntry {
  const root = real(loaded.root)
  const services: Record<string, RegService> = {}
  for (const [name, svc] of Object.entries(loaded.manifest.services ?? {})) {
    if (svc.kind === "browser") continue
    const port = listenPort(svc)
    if (port === undefined) continue
    services[name] = { port, kind: svc.kind, ...(svc.kind === "compose" && svc.service ? { compose: svc.service } : {}) }
  }
  return { root, name: path.basename(root), services }
}

/**
 * Records the project rundev is running in. The content is rewritten only when it
 * changed; an unchanged entry just gets its mtime refreshed ("seen now"), which
 * is what the age shown for other projects is made of. Returns whether it wrote.
 * A registry is a courtesy: it must never fail the work it observes.
 */
export function record(loaded: Loaded): boolean {
  try {
    // A manifest that does not parse (a git conflict, a typo) says nothing: the last known values stay.
    if (loaded.parseError) return false
    const entry = entryOf(loaded)
    const file = fileFor(entry.root)
    if (Object.keys(entry.services).length === 0) {
      if (!fs.existsSync(file)) return false
      fs.rmSync(file, { force: true })
      return true
    }
    const body = JSON.stringify(entry)
    try {
      if (fs.readFileSync(file, "utf8") === body) {
        const now = new Date()
        fs.utimesSync(file, now, now)
        return false
      }
    } catch {
      /* new entry */
    }
    fs.mkdirSync(projectsDir(), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, body)
    fs.renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

/** Every known project. Entries whose manifest no longer exists are removed on the way. */
export function listProjects(): ProjectEntry[] {
  let names: string[] = []
  try {
    names = fs.readdirSync(projectsDir())
  } catch {
    return []
  }
  const out: ProjectEntry[] = []
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    const file = path.join(projectsDir(), name)
    try {
      const entry = JSON.parse(fs.readFileSync(file, "utf8")) as ProjectEntry
      if (typeof entry?.root !== "string" || typeof entry.services !== "object" || !entry.services) continue
      if (!fs.existsSync(path.join(entry.root, MANIFEST_REL))) {
        fs.rmSync(file, { force: true })
        continue
      }
      out.push({ ...entry, seenAt: fs.statSync(file).mtimeMs })
    } catch {
      /* half-written or foreign: ignore it */
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.root.localeCompare(b.root))
}

/** Every service of OTHER projects that declares `port`. */
export function claimsOn(port: number, entries: ProjectEntry[], exceptRoot?: string): Claim[] {
  const self = exceptRoot ? real(exceptRoot) : undefined
  const out: Claim[] = []
  for (const entry of entries) {
    if (entry.root === self) continue
    for (const [service, svc] of Object.entries(entry.services)) {
      if (svc.port === port) out.push({ project: entry.name, root: entry.root, service, ...(entry.seenAt ? { seenAt: entry.seenAt } : {}) })
    }
  }
  return out
}

/** `3d ago`, `5h ago`; empty for anything newer than an hour. */
export function ago(ms: number | undefined, now = Date.now()): string {
  if (!ms) return ""
  const s = Math.max(0, (now - ms) / 1000)
  if (s < 3600) return ""
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86_400)}d ago`
}

/** `~/Git/x` for a path under the home directory. */
export function tilde(p: string): string {
  const home = os.homedir()
  return p === home ? "~" : p.startsWith(`${home}${path.sep}`) ? `~${p.slice(home.length)}` : p
}

// ─────────────────────────────────────────────────────────── who holds a port

export interface PortOwner {
  project: string
  root: string
  /** The service of that project that declares the port, when it can be told. */
  service?: string
  via: "process" | "docker"
}

export interface Container {
  name: string
  /** `com.docker.compose.project.working_dir` — where that compose project lives. */
  workingDir?: string
  /** `com.docker.compose.service` */
  service?: string
}

/** The two questions asked of the machine, injectable so tests need neither Docker nor a live process. */
export interface Probes {
  containers(port: number): Promise<Container[]>
  cwd(pid: number): Promise<string | undefined>
}

function exec(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout) => resolve(err ? "" : String(stdout ?? "")))
  })
}

const lsof = () => ["/usr/sbin/lsof", "/usr/bin/lsof"].find((p) => fs.existsSync(p)) ?? "lsof"

export const defaultProbes: Probes = {
  async containers(port) {
    const fmt = '{{.Names}}|{{.Label "com.docker.compose.project.working_dir"}}|{{.Label "com.docker.compose.service"}}'
    const out = await exec("docker", ["ps", "--filter", `publish=${port}`, "--format", fmt], 6_000)
    return out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const [name, workingDir, service] = l.split("|")
        return { name, ...(workingDir ? { workingDir } : {}), ...(service ? { service } : {}) }
      })
  },
  async cwd(pid) {
    const out = await exec(lsof(), ["-a", "-nP", "-p", String(pid), "-d", "cwd", "-Fn"], 4_000)
    const line = out.split("\n").find((l) => l.startsWith("n"))
    return line ? line.slice(1) : undefined
  },
}

/** The project whose root contains `dir` (the deepest one when projects are nested). */
function projectAt(entries: ProjectEntry[], dir: string): ProjectEntry | undefined {
  const at = real(dir)
  return entries
    .filter((e) => at === e.root || at.startsWith(`${e.root}${path.sep}`))
    .sort((a, b) => b.root.length - a.root.length)[0]
}

function ownerOf(entry: ProjectEntry, port: number, via: PortOwner["via"], container?: Container): PortOwner {
  const declared = Object.entries(entry.services).filter(([, svc]) => svc.port === port)
  const byContainer = container?.service
    ? declared.find(([name, svc]) => svc.compose === container.service || name === container.service)
    : undefined
  const service = (byContainer ?? declared[0])?.[0]
  return { project: entry.name, root: entry.root, ...(service ? { service } : {}), via }
}

/**
 * Which rundev project is behind a listener on `port`? Answered from what the
 * machine says about the listener and what the registry knows, never by opening
 * another project's files:
 *  - a process: its working directory lies inside a registered project;
 *  - a Docker container: its compose project directory does.
 * `undefined` when it is nobody rundev knows.
 */
export async function findPortOwner(
  port: number,
  pids: number[],
  opts: { entries?: ProjectEntry[]; probes?: Probes } = {},
): Promise<PortOwner | undefined> {
  const entries = opts.entries ?? listProjects()
  if (entries.length === 0) return undefined
  const probes = opts.probes ?? defaultProbes
  for (const pid of pids) {
    const cwd = await probes.cwd(pid)
    const entry = cwd ? projectAt(entries, cwd) : undefined
    if (entry) return ownerOf(entry, port, "process")
  }
  for (const container of await probes.containers(port)) {
    const entry = container.workingDir ? projectAt(entries, container.workingDir) : undefined
    if (entry) return ownerOf(entry, port, "docker", container)
  }
  return undefined
}

/** `cdt-api:postgres (rundev project ~/Git/CDT/cdt-api)`; "this project" when it is the one asking. */
export function describeOwner(owner: PortOwner, selfRoot?: string): string {
  const who = `${owner.project}${owner.service ? `:${owner.service}` : ""}`
  if (selfRoot && real(selfRoot) === owner.root) return `this same project (${who}${owner.via === "docker" ? ", a container" : ""})`
  return `${who} (rundev project ${tilde(owner.root)})`
}

export const sameProject = (owner: PortOwner, root: string): boolean => real(root) === owner.root
