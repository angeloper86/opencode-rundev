/**
 * plugin.test.ts — `node --experimental-strip-types dev/plugin.test.ts`
 *
 * The layer above the engine: what an agent's tool call and a person's `/rundev`
 * actually do inside a repo, a workspace root and a workspace member. The plugin
 * is loaded with a mock context (no OpenCode server, no model), against throwaway
 * fixtures. Nothing here starts a real service, a panel, a device or a browser.
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import plugin from "../src/index.ts"
import { listClients, registerClient } from "../src/clients.ts"
import { expand, parseDotenv } from "../src/env.ts"
import { pickHostTerminal } from "../src/ghostty.ts"
import { conflictsOf, standardFor, suggestPort } from "../src/ports.ts"
import { ago, claimsOn, findPortOwner, listProjects, record, type ProjectEntry } from "../src/registry.ts"
import { hostPortOf, parseCompose, scan } from "../src/scan.ts"
import { AGENT_SKILL, MANIFEST_SKILL } from "../src/skills.ts"
import { findManifest } from "../src/manifest.ts"
import { buildLine, parseStrategy } from "../src/terminal.ts"

process.env.RUNDEV_NO_TIMELINE = "1" // never mirror a test report into a real session
const clientsDir = fs.mkdtempSync(path.join(os.tmpdir(), "rundev-clients-"))
process.env.RUNDEV_CLIENTS_DIR = clientsDir
// the registry of ports is per machine: a test run must never read or write the real one
const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), "rundev-projects-"))
process.env.RUNDEV_PROJECTS_DIR = projectsDir

let fails = 0
let count = 0
async function test(name: string, fn: () => Promise<void> | void) {
  count++
  try {
    await fn()
    console.log(`✔ ${name}`)
  } catch (err) {
    fails++
    console.log(`✗ ${name}\n    ${String((err as Error).message).split("\n").join("\n    ")}`)
  }
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), "rundev-plugin-"))
const write = (file: string, content: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2))
}

// ── fixtures ────────────────────────────────────────────────────────────────
// A workspace of two repos: an api and a flutter app that depends on it.
const acme = path.join(base, "acme")
write(path.join(acme, "rundev.workspace.json"), { name: "acme", members: ["acme-api", "acme-app"], dependencies: { "acme-app": ["acme-api"] } })
write(path.join(acme, "acme-api/.opencode/rundev.json"), {
  version: 1,
  default: ["api"],
  services: { api: { kind: "process", up: "sleep 300", port: 45951, health: "http://127.0.0.1:45951/health" } },
})
write(path.join(acme, "acme-app/.opencode/rundev.json"), {
  version: 1,
  default: ["app"],
  services: {
    emulator: { kind: "emulator", avd: "pixel_8_api_36" },
    app: { kind: "interactive", up: "flutter run", defaultTarget: "android", targets: { android: { requires: ["emulator"] } } },
  },
})
// The same, with members written as paths (a monorepo layout).
const mono = path.join(base, "mono")
write(path.join(mono, "rundev.workspace.json"), { name: "mono", members: ["apps/api", "apps/app"], dependencies: { "apps/app": ["apps/api"] } })
write(path.join(mono, "apps/api/.opencode/rundev.json"), { services: { api: { kind: "process", up: "sleep 301", port: 45952 } } })
write(path.join(mono, "apps/app/.opencode/rundev.json"), { services: { app: { kind: "process", up: "sleep 302" } } })

interface Loaded {
  call: (name: string, input: any, sessionID?: string) => Promise<string>
  run: (text: string, sessionID?: string) => Promise<string>
  tools: any[]
  namespace: () => string
}

/** Loads the plugin as the server would, with `sessions` mapping a session id to its directory. */
async function load(defaultDir: string, sessions: Record<string, string> = {}): Promise<Loaded> {
  const commands: any[] = []
  const tools: any[] = []
  let namespace = ""
  const ctx: any = {
    location: { directory: defaultDir },
    session: {
      get: async ({ sessionID }: any) => ({ location: { directory: sessions[sessionID] ?? defaultDir } }),
      prompt: async () => ({}),
    },
    command: { transform: async (cb: any) => cb({ add: (d: any) => commands.push(d) }) },
    tool: {
      transform: async (cb: any) => cb({ namespace: (n: any) => (namespace = n.description), add: (t: any) => tools.push(t) }),
      reload: async () => {},
    },
    skill: { transform: async (cb: any) => cb({ add() {} }) },
  }
  await (plugin as any).setup(ctx)
  const command = commands.find((c) => c.name === "rundev")
  return {
    tools,
    namespace: () => namespace,
    call: async (name, input, sessionID) => String((await tools.find((t) => t.name === name).execute(input, { sessionID })).content),
    run: async (text, sessionID) => {
      await command.execute({ sessionID, prompt: { text } })
      const dir = sessionID ? (sessions[sessionID] ?? defaultDir) : defaultDir
      const root = findManifest(dir)?.root ?? dir
      const events = path.join(root, ".opencode", ".rundev", "events.jsonl")
      const lines = fs.readFileSync(events, "utf8").trim().split("\n").map((l) => JSON.parse(l))
      return String([...lines].reverse().find((l: any) => l.type === "report")?.text ?? "")
    },
  }
}
const selects = (dir: string) => {
  try {
    return fs
      .readFileSync(path.join(dir, ".opencode", ".rundev", "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.type === "select")
  } catch {
    return []
  }
}

// ═════════════════════════════════════════════════════════ from inside a member
await test("from a member, `api` + `app@android` is the user's own sentence: no 'not in the manifest'", async () => {
  const p = await load(path.join(acme, "acme-app"))
  const out = await p.call("up", { services: ["api", "app@android"], dryRun: true })
  assert.ok(!/not in the manifest/.test(out), out)
  assert.match(out, /acme-api/)
  assert.match(out, /acme-app/)
  assert.ok(out.indexOf("acme-api") < out.indexOf("acme-app"), "the api comes before the app")
  assert.ok(out.indexOf("emulator") < out.indexOf("app  "), "the emulator comes before the app")
})

await test("the agent is told, in the skill and in `up`, that a resume notice is not a request to start", async () => {
  assert.match(AGENT_SKILL, /Resuming is not a request/)
  assert.match(AGENT_SKILL, /Continue from where you left off/)
  assert.match(AGENT_SKILL, /\*\*ask\*\*/)
  const p = await load(path.join(base, "acme", "acme-app"))
  const up = (p.tools.find((t: any) => t.name === "up") as any).description as string
  assert.match(up, /only when the user asked for it in this conversation/)
  assert.match(up, /not a request/)
})

await test("from a member, `acme-api:api` and a bare `app@android` both work", async () => {
  const p = await load(path.join(acme, "acme-app"))
  assert.ok(!/ERR/.test(await p.call("up", { services: ["acme-api:api"], dryRun: true })))
  const out = await p.call("up", { services: ["app@android"], dryRun: true })
  assert.match(out, /acme-api \(dependency\)/, "naming only the app still brings its dependency up first")
})

await test("from a member, status shows the dependency too", async () => {
  const out = await (await load(path.join(acme, "acme-app"))).call("status", {})
  assert.match(out, /acme-app/)
  assert.match(out, /acme-api \(dependency\)/)
})

await test("`--all` from a member reaches the whole workspace", async () => {
  const out = await (await load(path.join(acme, "acme-app"))).run("status --all")
  assert.match(out, /acme-api/)
  assert.match(out, /acme-app/)
})

await test("logs / env / doctor of ANOTHER member work from a member", async () => {
  const p = await load(path.join(acme, "acme-app"))
  assert.match(await p.call("logs", { service: "acme-api:api" }), /acme-api:api/)
  assert.match(await p.run("doctor --all"), /rundev doctor · workspace acme/)
})

await test("a typo says what exists, instead of failing silently", async () => {
  const out = await (await load(path.join(acme, "acme-app"))).call("up", { services: ["nope"], dryRun: true })
  assert.match(out, /neither a member nor a service/)
  assert.match(out, /acme-api: api/)
})

await test("members written as paths keep their dependencies (the key is the path, not the basename)", async () => {
  const out = await (await load(path.join(mono, "apps/app"))).call("up", { services: ["app"], dryRun: true })
  assert.match(out, /apps\/api \(dependency\)/, out)
})

// ═════════════════════════════════════════════════════════ the workspace root
await test("an agent tool at the workspace root never opens a picker in the TUI", async () => {
  const p = await load(acme, { s: acme })
  const status = await p.call("status", {}, "s")
  assert.match(status, /acme-api/)
  assert.match(status, /acme-app/, "status at the root shows every member")
  const up = await p.call("up", {}, "s")
  assert.match(up, /up what\?/)
  await p.call("down", {}, "s")
  assert.equal(selects(acme).length, 0, "tools must not emit `select`")
})

await test("a person's `/rundev up` at the root does get the picker", async () => {
  const p = await load(acme, { s: acme })
  await p.run("up", "s")
  const sel = selects(acme)
  assert.equal(sel.length, 1)
  assert.equal(sel[0].verb, "up")
  assert.equal(sel[0].sessionID, "s")
})

await test("at the root: member:service@target, dependencies first, bare service names resolve", async () => {
  const p = await load(acme)
  const out = await p.call("up", { services: ["acme-app:app@android"], dryRun: true })
  assert.match(out, /acme-api \(dependency\)/)
  assert.ok(out.indexOf("acme-api") < out.indexOf("acme-app"))
  assert.match(await p.call("up", { services: ["app@android"], dryRun: true }), /acme-app/)
})

await test("at the root: logs, env and doctor are not 'no manifest here'", async () => {
  const p = await load(acme)
  assert.ok(!/no manifest here/.test(await p.call("logs", { service: "acme-api:api" })))
  assert.ok(!/no manifest here/.test(await p.call("env", {})))
  const doctor = await p.call("doctor", {})
  assert.match(doctor, /workspace problems: none/)
  assert.match(doctor, /rundev doctor · acme-api/)
  assert.match(doctor, /rundev doctor · acme-app/)
})

await test("a target that does not exist is named, with what does", async () => {
  const out = await (await load(acme)).call("up", { services: ["acme-app:app@ios"], dryRun: true })
  assert.match(out, /target "ios" does not exist/)
  assert.match(out, /declared: android/)
})

// ═══════════════════════════════════════════════════════════ editing manifests
await test("a patch never overwrites a manifest that is not valid JSON", async () => {
  const dir = path.join(base, "corrupt")
  const broken = '<<<<<<< HEAD\n{ "services": { "db": { "kind": "process", "up": "a" } } }\n=======\n>>>>>>> x\n'
  write(path.join(dir, ".opencode/rundev.json"), broken)
  const out = await (await load(dir)).call("apply", { patch: { services: { w: { kind: "process", up: "x" } } } })
  assert.match(out, /not written/)
  assert.match(out, /not valid JSON/)
  assert.equal(fs.readFileSync(path.join(dir, ".opencode/rundev.json"), "utf8"), broken, "the file is untouched")
})

await test("a broken manifest is reported as invalid JSON, not as 'no services'", async () => {
  const dir = path.join(base, "corrupt2")
  write(path.join(dir, ".opencode/rundev.json"), "{ nope")
  assert.match(await (await load(dir)).call("status", {}), /invalid JSON/)
})

await test("fields rundev does not know are refused, with the right name", async () => {
  const dir = path.join(base, "typos")
  const original = { version: 1, services: { db: { kind: "process", up: "a" } } }
  write(path.join(dir, ".opencode/rundev.json"), original)
  const out = await (await load(dir)).call("apply", {
    patch: { services: { api: { kind: "process", up: "b", dependsOn: ["db"], healt: "http://x" } } },
  })
  assert.match(out, /not written/)
  assert.match(out, /healt.*did you mean "health"/)
  assert.match(out, /dependsOn/)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, ".opencode/rundev.json"), "utf8")), original)
})

await test("`requires` is a real field: a patch with it is written, an unknown dependency is not", async () => {
  const dir = path.join(base, "requires")
  write(path.join(dir, ".opencode/rundev.json"), { version: 1, services: { db: { kind: "process", up: "a" }, api: { kind: "process", up: "b" } } })
  const p = await load(dir)
  assert.match(await p.call("apply", { patch: { services: { api: { requires: ["nope"] } } } }), /requires "nope" which does not exist/)
  assert.match(await p.call("apply", { patch: { services: { api: { requires: ["db"] } } } }), /changed: api/)
})

await test("apply stays inside the session: a `root` elsewhere is refused", async () => {
  const dir = path.join(base, "inside")
  write(path.join(dir, ".opencode/rundev.json"), { version: 1, services: { a: { kind: "process", up: "x" } } })
  const elsewhere = path.join(base, "elsewhere")
  fs.mkdirSync(elsewhere, { recursive: true })
  const out = await (await load(dir)).call("apply", { root: elsewhere, patch: { services: { b: { kind: "process", up: "y" } } } })
  assert.match(out, /outside this session/)
  assert.ok(!fs.existsSync(path.join(elsewhere, ".opencode")))
})

await test("apply from a subfolder edits the repo's manifest, not a new one beside it", async () => {
  const repo = path.join(base, "monorepo")
  write(path.join(repo, ".opencode/rundev.json"), { version: 1, services: { api: { kind: "process", up: "pnpm dev", port: 45960 } } })
  fs.mkdirSync(path.join(repo, "apps/web"), { recursive: true })
  const out = await (await load(path.join(repo, "apps/web"))).call("apply", { patch: { services: { web: { kind: "process", up: "pnpm web", port: 45961 } } } })
  assert.match(out, /added: web/)
  assert.ok(!fs.existsSync(path.join(repo, "apps/web/.opencode/rundev.json")), "no second manifest")
  assert.ok(JSON.parse(fs.readFileSync(path.join(repo, ".opencode/rundev.json"), "utf8")).services.web)
})

await test("`/rundev init` from a subfolder of an initialised repo does not shadow its manifest", async () => {
  const repo = path.join(base, "monorepo2")
  write(path.join(repo, ".opencode/rundev.json"), { version: 1, services: { api: { kind: "process", up: "pnpm dev", port: 45962 } } })
  fs.mkdirSync(path.join(repo, "apps/web"), { recursive: true })
  const p = await load(path.join(repo, "apps/web"))
  const out = await p.run("init")
  assert.match(out, /already exists/)
  assert.ok(!fs.existsSync(path.join(repo, "apps/web/.opencode/rundev.json")))
  assert.match(await p.call("status", {}), /api/)
})

await test("`default` entries with a target: a bare `up` honours them", async () => {
  const dir = path.join(base, "deftarget")
  write(path.join(dir, ".opencode/rundev.json"), {
    version: 1,
    default: ["app@ios"],
    services: { app: { kind: "interactive", up: "flutter run", targets: { android: {}, ios: {} } } },
  })
  const out = await (await load(dir)).call("up", { dryRun: true })
  assert.match(out, /would open a panel \[ios\]/, out)
})

// ═══════════════════════════════════════════════════ .env is a person's decision
const dotenvBoth = "API=1\n# ANDROID\nAPI_URL=http://10.0.2.2\n# IOS\n# API_URL=http://localhost\n"
const envRepo = (name: string) => {
  const dir = path.join(base, name)
  write(path.join(dir, ".env"), dotenvBoth)
  write(path.join(dir, ".opencode/rundev.json"), {
    version: 1,
    services: { app: { kind: "interactive", up: "flutter run", defaultTarget: "android", targets: { android: { envSection: "ANDROID" }, ios: { envSection: "IOS" } } } },
  })
  return dir
}

await test("asking for ios while .env says ANDROID: without switchEnv it stops and says how to go on", async () => {
  process.env.RUNDEV_STRATEGY = "print" // never open a panel or touch the clipboard from a test
  const dir = envRepo("envrepo1")
  const p = await load(dir)
  const blocked = await p.call("up", { services: ["app@ios"] })
  assert.match(blocked, /blocked/)
  assert.match(blocked, /\/rundev env IOS.*switchEnv/)
  assert.equal(fs.readFileSync(path.join(dir, ".env"), "utf8"), dotenvBoth, ".env untouched")
})

await test("…and with switchEnv the agent's single call switches it, launches, and reports the change", async () => {
  const dir = envRepo("envrepo2")
  const p = await load(dir)
  const out = await p.call("up", { services: ["app@ios"], switchEnv: true })
  assert.ok(!/blocked/.test(out), out)
  assert.match(out, /flutter run/, "it went on to the launch")
  assert.match(await p.call("env", {}), /active: IOS/)
  assert.match(fs.readFileSync(path.join(dir, ".env"), "utf8"), /^# API_URL=http:\/\/10\.0\.2\.2/m, "the ANDROID block was commented out")
  const events = fs.readFileSync(path.join(dir, ".opencode/.rundev/events.jsonl"), "utf8")
  assert.match(events, /switched \.env ANDROID → IOS/, "the switch is on the record")
})

await test("the `env` tool switches only when asked to, and says what it was", async () => {
  const dir = envRepo("envrepo3")
  const p = await load(dir)
  assert.match(await p.call("env", { section: "IOS" }), /active: ANDROID/, "a section without `switch` only reads")
  assert.match(await p.call("env", { section: "IOS", switch: true }), /IOS enabled .*was ANDROID/)
  assert.match(await p.call("env", {}), /active: IOS/)
})

await test("a flag smuggled into the arguments is not a parameter: it is dropped", async () => {
  const dir = envRepo("envrepo4")
  const p = await load(dir)
  const out = await p.call("up", { services: ["--switch-env", "--force", "app@ios"] })
  assert.match(out, /blocked/, out)
  assert.equal(fs.readFileSync(path.join(dir, ".env"), "utf8"), dotenvBoth)
})

await test("a person's `/rundev env IOS` still works the same way", async () => {
  const dir = envRepo("envrepo5")
  const p = await load(dir)
  assert.match(await p.run("env IOS"), /IOS enabled .*was ANDROID/)
})

// ═══════════════════════════════ repos that wait for each other do not wait to boot devices
await test("a member that waits for its dependency boots its emulator meanwhile, and nothing is reported twice", async () => {
  const bin = path.join(base, "fakebin")
  const flag = path.join(base, "emulator-up.flag")
  write(path.join(bin, "flutter"), `#!/bin/sh\ntouch "${flag}"\n`)
  write(
    path.join(bin, "adb"),
    `#!/bin/sh
case "$*" in
  "devices") if [ -f "${flag}" ]; then printf 'List of devices attached\\nemulator-5600\\tdevice\\n'; else printf 'List of devices attached\\n'; fi ;;
  "-s emulator-5600 emu avd name") printf 'par_avd\\nOK\\n' ;;
  *"getprop sys.boot_completed") printf '1\\n' ;;
  *"emu kill") rm -f "${flag}" ;;
esac
exit 0
`,
  )
  fs.chmodSync(path.join(bin, "flutter"), 0o755)
  fs.chmodSync(path.join(bin, "adb"), 0o755)
  const oldPath = process.env.PATH
  process.env.PATH = `${bin}:${oldPath}`
  process.env.RUNDEV_FLUTTER = path.join(bin, "flutter")

  const ws = path.join(base, "par")
  write(path.join(ws, "rundev.workspace.json"), { name: "par", members: ["p-api", "p-app"], dependencies: { "p-app": ["p-api"] } })
  write(path.join(ws, "p-api/.opencode/rundev.json"), {
    version: 1,
    services: {
      api: {
        kind: "process",
        // absolute node: a login shell resets PATH on Debian/Ubuntu
        up: `"${process.execPath}" -e "setTimeout(()=>require('http').createServer((q,r)=>r.end('ok')).listen(45971,'127.0.0.1'),3200)"`,
        port: 45971,
        health: "http://127.0.0.1:45971/",
      },
    },
  })
  write(path.join(ws, "p-app/.opencode/rundev.json"), {
    version: 1,
    services: {
      emulator: { kind: "emulator", avd: "par_avd" },
      app: { kind: "process", up: "sleep 66.5", requires: ["emulator"] },
    },
  })
  try {
    const p = await load(ws)
    const out = await p.call("up", { services: ["p-app:app"], wait: 9000 })
    assert.equal(out.split("\n").filter((l) => /^\s+\S+\s+emulator\s/.test(l)).length, 1, `one emulator line:\n${out}`)
    assert.match(out, /ok\s+emulator\s+started/, out)
    assert.match(out, /ok\s+app\s+started/, out)
    assert.ok(out.indexOf("p-api") < out.indexOf("p-app"), "the api's section comes first")
    // parallel, structurally: the emulator launch happens BEFORE the api answers its health check
    const events = (repo: string) =>
      fs.readFileSync(path.join(ws, repo, ".opencode/.rundev/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
    const launched = events("p-app").find((e) => /launching AVD/.test(e.message ?? ""))?.ts
    const apiReady = events("p-api").find((e) => e.service === "api" && /ready$/.test(e.message ?? ""))?.ts
    assert.ok(launched && apiReady && launched < apiReady, `emulator launched at ${launched}, api ready at ${apiReady}`)
  } finally {
    await (await load(ws)).call("down", { all: true })
    process.env.PATH = oldPath
    delete process.env.RUNDEV_FLUTTER
  }
})

// ═════════════════════════════════════════ what the model is told about the place
await test("the namespace tells the agent where it is: workspace root", async () => {
  const text = (await load(acme)).namespace()
  assert.match(text, /workspace acme/)
  assert.match(text, /acme-app\[emulator\(emulator\), app\(interactive targets\[android\]\)\]/)
  assert.match(text, /acme-app → acme-api/)
  assert.match(text, /tools\.rundev\.up\(/)
})

await test("…and inside a member: its workspace, its dependency, its siblings", async () => {
  const text = (await load(path.join(acme, "acme-app"))).namespace()
  assert.match(text, /member of workspace acme/)
  assert.match(text, /up brings acme-api up first/)
  assert.match(text, /acme-api\[api\]/)
})

await test("up and status are pinned; apply goes through the permission system", async () => {
  const p = await load(path.join(acme, "acme-app"))
  const opt = (name: string) => p.tools.find((t) => t.name === name).options
  assert.equal(opt("up").pinned, true)
  assert.equal(opt("status").pinned, true)
  assert.equal(opt("apply").permission, "rundev_apply")
  assert.equal(opt("up").codemode, true)
})

// ══════════════════════════════════════════ the panel goes to the right terminal
await test("the terminal of a session is the one its TUI registered — not whichever has the focus", async () => {
  registerClient({ pid: process.pid, tty: "/dev/ttys042", dir: "/x", sessionID: "ses_mine" })
  assert.ok(listClients().some((c) => c.sessionID === "ses_mine"))
  const terminals = [
    { id: "T-1", tty: "/dev/ttys001", pid: process.pid, cwd: "/x" },
    { id: "T-2", tty: "/dev/ttys042", pid: process.pid, cwd: "/elsewhere" },
  ]
  const pick = await pickHostTerminal({ sessionID: "ses_mine", dir: "/x", terminals })
  assert.equal(pick.terminal?.id, "T-2", pick.reason)
})

await test("no registered terminal and nobody running opencode here: nothing is chosen, and it says why", async () => {
  const pick = await pickHostTerminal({ sessionID: "ses_unknown", dir: "/x", terminals: [{ id: "T-1", tty: "/dev/ttys001", pid: process.pid, cwd: "/x" }] })
  assert.equal(pick.terminal, undefined)
  assert.match(pick.reason, /no Ghostty terminal is running OpenCode/)
})

await test("old strategy names keep working, and the line keeps its cd guard", () => {
  assert.equal(parseStrategy("ghostty-split"), "ghostty-api")
  assert.equal(parseStrategy("clipboard"), "clipboard")
  assert.equal(parseStrategy("nope"), undefined)
  assert.match(buildLine({ cwd: "/repo", command: "flutter run", label: "app · ios" }) ?? "", /^cd '\/repo' && echo/)
  assert.equal(buildLine({ cwd: `/re'po"$x`, command: "x", label: "y" }), null)
  assert.match(buildLine({ cwd: `/re'po"$x`, command: "x", label: "y" }, false) ?? "", /^echo '\[rundev\] y' && x$/)
})

// ═══════════════════════════════════════ ports: the .env, the registry, the diagnosis
// Ports in the 46xxx range are never used by anything real: the free-port checks hit a real `lsof`.
const proj = (name: string, manifest: unknown, files: Record<string, string> = {}) => {
  const dir = path.join(base, "ports", name)
  write(path.join(dir, ".opencode/rundev.json"), manifest)
  for (const [file, content] of Object.entries(files)) write(path.join(dir, file), content)
  return dir
}
const svc = (port: number | string, extra: Record<string, unknown> = {}) => ({ kind: "process", up: "sleep 1", port, ...extra })
/** What a project looks like to the others: it ran rundev once. */
const known = (dir: string) => assert.equal(record(findManifest(dir) as any) || true, true)

await test("a ${VAR:-N} reads the project's own .env: the active line only, never a comment or the process environment", () => {
  process.env.RP_DB_PORT = "49999" // must be ignored
  try {
    const dir = proj(
      "env-resolve",
      { version: 1, services: { db: svc("${RP_DB_PORT:-46001}", { health: "http://localhost:${RP_DB_PORT:-46001}/h" }) } },
      { ".env": "# RP_DB_PORT=1\n" },
    )
    let db = (findManifest(dir) as any).manifest.services.db
    assert.equal(db.port, 46001, "a commented line and the process environment do not count: the default does")
    assert.equal(db.health, "http://localhost:46001/h", "health carries the same expression")
    assert.equal(db.portExpr, "${RP_DB_PORT:-46001}")
    write(path.join(dir, ".env"), "RP_DB_PORT=46005 # this machine\n")
    db = (findManifest(dir) as any).manifest.services.db
    assert.equal(db.port, 46005)
    assert.equal(db.health, "http://localhost:46005/h")
    assert.deepEqual(parseDotenv("A=1\nexport B='x y'\n# C=3\nD=\"4\" # c\nA=2"), { A: "2", B: "x y", D: "4" })
    assert.equal(expand("${X:-a}-${Y-b}-${Z:-c}", { Y: "", Z: "" }).value, "a--c", ":- takes the default for an empty value, - only for an unset one")
    assert.deepEqual(expand("${NOPE}", {}).unresolved, ["NOPE"])
  } finally {
    delete process.env.RP_DB_PORT
  }
})

await test("the committed file keeps the expression: apply writes ${VAR:-N} as written, and refuses a variable with no value", async () => {
  const dir = proj("env-apply", { version: 1, services: { a: svc(46010) } })
  const p = await load(dir)
  const refused = await p.call("apply", { patch: { services: { w: svc("${RP_NOPE}") } } })
  assert.match(refused, /not written/)
  assert.match(refused, /port "\$\{RP_NOPE\}" needs RP_NOPE in \.env/)
  assert.match(await p.call("apply", { patch: { services: { w: svc("${RP_OK:-46011}") } } }), /added: w/)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".opencode/rundev.json"), "utf8")).services.w.port, "${RP_OK:-46011}")
  assert.match(await p.call("status", {}), /:46011/, "everything that reads the manifest sees the number")
  assert.match(await (await load(proj("env-missing", { services: { db: svc("${RP_NOPE}") } }))).call("status", {}), /port "\$\{RP_NOPE\}" needs RP_NOPE/)
})

await test("the compose parser reads interpolation, an ip prefix, the long syntax, and skips what has no single host port", () => {
  const text = [
    "services:",
    "  db:",
    "    image: postgres:16",
    "    ports:",
    '      - "${DB_PORT:-5432}:5432"',
    "  web:",
    "    image: nginx",
    "    ports:",
    '      - "127.0.0.1:8080:80/tcp"',
    "      # a comment inside the list",
    "      - 3000-3005:3000-3005",
    '      - "9000"',
    "  api:",
    "    ports:",
    "      - target: 80",
    '        published: "8081"',
    "      - target: 81",
    "        published: ${API_PORT:-8082}",
    "        protocol: tcp",
  ].join("\n")
  const parsed = parseCompose(text)
  assert.deepEqual(parsed.db.ports, ["${DB_PORT:-5432}"])
  assert.equal(parsed.db.image, "postgres:16")
  assert.deepEqual(parsed.web.ports, ["8080"], "the ip prefix and /tcp are not the port; a range and a bare container port are not one port")
  assert.deepEqual(parsed.api.ports, ["8081", "${API_PORT:-8082}"])
  assert.equal(hostPortOf("${A:-1}:2"), "${A:-1}")
  assert.equal(hostPortOf("5432"), undefined)
  // a compose indented with 4 spaces is the same compose
  const four = parseCompose(
    ["services:", "    app:", "        image: nginx:alpine", "        ports:", '            - "80:80"', "    mysql:", "        image: mysql:8.0", "        ports:", '            - "${DB_PORT:-3306}:3306"'].join("\n"),
  )
  assert.deepEqual(Object.keys(four), ["app", "mysql"])
  assert.deepEqual([four.app.image, four.app.ports], ["nginx:alpine", ["80"]])
  assert.deepEqual(four.mysql.ports, ["${DB_PORT:-3306}"])
})

await test("init writes ${VAR:-N} only where the project already has the variable; otherwise plain numbers, and never an invented one", () => {
  // a compose that already reads its port from the environment: copied as it is
  const withEnv = proj(
    "scan-env",
    {},
    {
      "docker-compose.yml": 'services:\n  postgres:\n    image: postgres:16\n    ports:\n      - "${RP_I:-46091}:5432"\n',
      ".env": "RP_I=46092\n",
    },
  )
  const a = scan(withEnv)
  assert.equal((a.draft.services.postgres as any).port, "${RP_I:-46091}")
  // a compose with plain ports: plain numbers — no variable is made up
  const plain = proj("scan-plain", {}, { "docker-compose.yml": 'services:\n  postgres:\n    image: postgres:16\n    ports:\n      - "46095:5432"\n', ".env": "SECRET=1\n" })
  assert.equal(scan(plain).draft.services.postgres.port, 46095)
  assert.ok(!JSON.stringify(scan(plain).draft).includes("${"))
  // `${VAR}` with no default and no value cannot be resolved: no port, and it says so
  const unset = proj("scan-unset", {}, { "docker-compose.yml": 'services:\n  postgres:\n    ports:\n      - "${RP_UNSET}:5432"\n' })
  const u = scan(unset)
  assert.equal(u.draft.services.postgres.port, undefined)
  assert.ok(u.notes.some((n) => /RP_UNSET.*no value in \.env and no default/.test(n)), u.notes.join("\n"))
  // a server whose port the project's own .env already defines follows it; one without gets nothing
  const server = proj("scan-server", {}, { "package.json": '{"scripts":{"dev":"node x"}}', ".env": "PORT=46093\n" })
  const s = scan(server).draft.services.app as any
  assert.equal(s.port, "${PORT:-46093}")
  assert.equal(s.health, "http://localhost:${PORT:-46093}")
  const bare = proj("scan-bare", {}, { "package.json": '{"scripts":{"dev":"node x"}}' })
  assert.equal(scan(bare).draft.services.app.port, undefined)
})

await test("the registry keeps the resolved port (never the variable), writes only on a change, and forgets a manifest that is gone", () => {
  const dir = proj("reg-one", { services: { db: svc("${RP_REG:-46020}") } }, { ".env": "RP_REG=46021\nOTHER_SECRET=hunter2\n" })
  const loaded = findManifest(dir) as any
  assert.equal(record(loaded), true)
  const entry = listProjects().find((e) => e.name === "reg-one") as ProjectEntry
  assert.equal(entry.services.db.port, 46021)
  const stored = fs.readdirSync(projectsDir).map((f) => fs.readFileSync(path.join(projectsDir, f), "utf8")).find((t) => t.includes("reg-one")) as string
  assert.ok(!/RP_REG|hunter2|OTHER_SECRET/.test(stored), `no variable, no .env value: ${stored}`)
  assert.equal(record(loaded), false, "unchanged: nothing is rewritten")
  write(path.join(dir, ".env"), "RP_REG=46022\n")
  assert.equal(record(findManifest(dir) as any), true, "the machine moved the port: the entry follows")
  assert.equal(listProjects().find((e) => e.name === "reg-one")?.services.db.port, 46022)
  // "seen" is the file's mtime: an unchanged run only touches it
  const file = path.join(projectsDir, fs.readdirSync(projectsDir).find((f) => fs.readFileSync(path.join(projectsDir, f), "utf8").includes("reg-one")) as string)
  const old = new Date(Date.now() - 3 * 86_400_000)
  fs.utimesSync(file, old, old)
  assert.equal(ago(listProjects().find((e) => e.name === "reg-one")?.seenAt), "3d ago")
  record(findManifest(dir) as any)
  assert.equal(ago(listProjects().find((e) => e.name === "reg-one")?.seenAt), "", "a run refreshes it")
  fs.rmSync(path.join(dir, ".opencode/rundev.json"))
  assert.ok(!listProjects().some((e) => e.name === "reg-one"), "the manifest is gone: so is the entry")
  assert.ok(!fs.existsSync(file))
})

await test("rundev writes only the project it runs in: the others stay as they were last known", async () => {
  const a = proj("solo-a", { services: { api: svc(46030) } })
  const b = proj("solo-b", { services: { api: svc(46031) } })
  await (await load(a)).call("status", {})
  const names = listProjects().map((e) => e.name)
  assert.ok(names.includes("solo-a"))
  assert.ok(!names.includes("solo-b"), "b never ran rundev: it is not invented")
  assert.equal(claimsOn(46030, listProjects(), b)[0]?.project, "solo-a")
  // a broken manifest says nothing: its last known values stay
  known(b)
  write(path.join(b, ".opencode/rundev.json"), "<<<<<<< HEAD\n{")
  await (await load(b)).call("status", {})
  assert.equal(listProjects().find((e) => e.name === "solo-b")?.services.api.port, 46031)
})

await test("a free alternative skips what other manifests declare and what is taken now", async () => {
  assert.equal(await suggestPort(46040, new Set([46041, 46042])), 46043)
  assert.equal(await suggestPort(46040, new Set(), async (p) => p !== 46041), 46042, "46041 is held by something")
  assert.equal(await suggestPort(80, new Set([8080])), 8081, "a privileged port moves to its 8000 form")
  assert.equal(await suggestPort(5432, new Set()), 5433)
})

await test("--all groups the ports two projects declare, and not the ones one project declares twice", () => {
  const e = (name: string, services: Record<string, number>): ProjectEntry => ({
    root: `/x/${name}`,
    name,
    services: Object.fromEntries(Object.entries(services).map(([k, port]) => [k, { port, kind: "compose" }])),
  })
  const { conflicts, ports, projects } = conflictsOf([e("a", { db: 5432, web: 80 }), e("b", { db: 5432 }), e("c", { x: 7000, y: 7000 })])
  assert.deepEqual(conflicts.map((c) => c.port), [5432])
  assert.deepEqual(conflicts[0].claims.map((c) => `${c.project}:${c.service}`), ["a:db", "b:db"])
  assert.equal(ports, 3)
  assert.equal(projects, 3)
})

await test("who holds a port: a process by its directory, a container by its compose directory — from the registry, with no Docker", async () => {
  const entries: ProjectEntry[] = [
    { root: "/work/cdt-api", name: "cdt-api", services: { postgres: { port: 5432, kind: "compose", compose: "pg" }, api: { port: 8000, kind: "process" } } },
    { root: "/work/cdt-api/tools/inner", name: "inner", services: { api: { port: 8000, kind: "process" } } },
  ]
  const probes = {
    cwd: async (pid: number) => (pid === 11 ? "/work/cdt-api/src" : pid === 12 ? "/work/cdt-api/tools/inner/x" : "/"),
    containers: async (port: number) => (port === 5432 ? [{ name: "c1", workingDir: "/work/cdt-api", service: "pg" }] : []),
  }
  assert.deepEqual(await findPortOwner(8000, [11], { entries, probes }), { project: "cdt-api", root: "/work/cdt-api", service: "api", via: "process" })
  assert.equal((await findPortOwner(8000, [12], { entries, probes }))?.project, "inner", "the deepest project wins")
  const docker = await findPortOwner(5432, [99], { entries, probes })
  assert.deepEqual(docker, { project: "cdt-api", root: "/work/cdt-api", service: "postgres", via: "docker" })
  assert.equal(await findPortOwner(7000, [99], { entries, probes }), undefined, "nobody rundev knows")
})

await test("`up` and `status` name the rundev project that holds a port, and never touch it", async () => {
  const holder = proj("holder", { services: { api: svc(46041) } })
  const wanter = proj("wanter", { services: { web: svc(46041, { up: "sleep 300" }) } })
  known(holder)
  const keep = process.cwd()
  process.chdir(holder) // the listener below is this process: it lives in the holder's directory
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(46041, "127.0.0.1", resolve))
  try {
    const p = await load(wanter)
    const up = await p.call("up", { services: ["web"], dryRun: true })
    assert.match(up, /blocked/)
    assert.match(up, /port 46041 is already in use by holder:api \(rundev project .*holder\), not started from here/, up)
    assert.match(up, /\/rundev down in holder/)
    assert.match(await p.call("status", {}), /port 46041 held by holder:api \(rundev project/)
    assert.match(await p.run("ports"), /now: in use by holder:api \(rundev project/)
  } finally {
    server.close()
    process.chdir(keep)
  }
})

await test("`ports`: shared with whom, a free alternative — and no word about .env in a project that does not use it", async () => {
  known(proj("pb", { services: { db: svc(46050), api: svc(46052) } }))
  const pa = proj("pa", { services: { db: svc(46050), api: svc(46051) } })
  known(pa)
  const out = await (await load(pa)).run("ports")
  assert.match(out, /rundev ports · pa · compared with \d+ other known project/)
  assert.match(out, /db\s+:46050\s+—\s+also: pb:db · now: free/)
  assert.match(out, /api\s+:46051\s+—\s+not shared/)
  assert.match(out, /shared: 1 of 2 ports/)
  assert.match(out, /db → 46053/, "46051 and 46052 are declared by manifests: the first free one is 46053")
  assert.ok(!/environment|\$\{/.test(out), `this project does not read ports from .env, so none is suggested:\n${out}`)
  assert.match(out, /project's decision/)
})

await test("`ports` offers the variable only to a project that already reads its ports from the environment", async () => {
  known(proj("pf", { services: { db: svc(46060) } }))
  // it already follows a variable: the answer is "set it in .env", no manifest change
  const follows = proj("pe", { services: { db: svc("${RP_PE:-46060}") } }, { ".env": "RP_PE=46060\n" })
  known(follows)
  const a = await (await load(follows)).run("ports")
  assert.match(a, /↳ port \$\{RP_PE:-46060\} \(follows the project's \.env\)/)
  assert.match(a, /it already follows RP_PE — set it to 4606\d in \.env/)
  // plain manifest, but the project keeps a *_PORT in its .env: the standard-default pattern is offered
  known(proj("ph", { services: { db: svc(46070) } }))
  const uses = proj("pg", { services: { db: svc(46070) } }, { ".env": "DB_PORT=46070\n" })
  known(uses)
  const b = await (await load(uses)).run("ports")
  assert.match(b, /already reads ports from the environment; `\$\{DB_PORT:-46070\}` keeps 46070 as the default/)
})

await test("`ports` for the agent is JSON: the rows, the standard ports per image, and what an agent must do", async () => {
  const p = await load(proj("pj", { services: { db: svc(46080) } }))
  const json = JSON.parse(await p.call("ports", {}))
  assert.equal(json.rows[0].port, 46080)
  assert.ok(json.standardPorts.some((s: any) => s.label === "PostgreSQL" && s.ports[0] === 5432))
  assert.ok(json.guidance.some((g: string) => /Ask the user before editing/.test(g)))
  const all = JSON.parse(await p.call("ports", { all: true }))
  assert.ok(Array.isArray(all.conflicts))
  assert.ok(p.tools.some((t) => t.name === "ports"))
})

await test("`ports --all` lists the ports two known projects both declare", async () => {
  known(proj("qa", { services: { db: svc(46090) } }))
  known(proj("qb", { services: { db: svc(46090) } }))
  const out = await (await load(proj("qb", { services: { db: svc(46090) } }))).run("ports --all")
  assert.match(out, /46090\s+qa:db · qb:db/)
  assert.match(out, /Ports declared by one project only are not listed/)
})

await test("a compose that publishes something else than the manifest says is flagged, with the exact patch; image → standard port", async () => {
  const dir = proj(
    "mismatch",
    { services: { db: { kind: "compose", file: "docker-compose.yml", service: "db", port: 46100 } } },
    {
      "docker-compose.yml": 'services:\n  db:\n    image: postgres:16\n    ports:\n      - "${RP_M:-46100}:5432"\n',
      ".env": "RP_M=46101\n",
    },
  )
  const out = await (await load(dir)).run("ports")
  assert.match(out, /db\s+:46100\s+standard 5432/, "postgres belongs on 5432")
  assert.match(out, /! db: the compose publishes \$\{RP_M:-46100\} \(→ 46101 here\) but the manifest says 46100/)
  assert.match(out, /"port":"\$\{RP_M:-46100\}"/, "the project already reads the variable, so the patch follows it")
  assert.deepEqual(standardFor({ kind: "compose" }, "postgis/postgis:16"), { label: "PostgreSQL", ports: [5432] })
  assert.equal(standardFor({ kind: "compose" }, "myorg/custom-app"), undefined, "only images it knows")
  assert.deepEqual(standardFor({ kind: "process", up: "yarn vite --host" }), { label: "Vite", ports: [5173] })
})

await test("init, apply, doctor and scan say when a port is shared — and none of them refuses to write for it", async () => {
  known(proj("sx", { services: { app: svc(46110) } }))
  // init: a project with a server whose .env already defines PORT
  const dir = path.join(base, "ports", "init-shared")
  write(path.join(dir, "package.json"), '{"scripts":{"dev":"node x"}}')
  write(path.join(dir, ".env"), "PORT=46110\n")
  const p = await load(dir)
  const init = await p.run("init")
  assert.match(init, /wrote \.opencode\/rundev\.json/)
  assert.match(init, /app: port 46110 is also declared by sx:app/, init)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".opencode/rundev.json"), "utf8")).services.app.port, "${PORT:-46110}")
  assert.ok(listProjects().some((e) => e.name === "init-shared"), "init puts the project in the registry")
  // doctor
  assert.match(await p.call("doctor", {}), /shared ports: \n- app: port 46110 is also declared by sx:app/)
  // scan hands the sharing to the agent
  assert.equal(JSON.parse(await p.call("scan", {})).portClaims[0].alsoDeclaredBy[0].project, "sx")
  // apply: written, with a warning for the service it touched
  const applied = await p.call("apply", { patch: { services: { worker: { kind: "process", up: "sleep 1", port: 46110 } } } })
  assert.match(applied, /added: worker/)
  assert.match(applied, /ports: worker: port 46110 is also declared by sx:app/)
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, ".opencode/rundev.json"), "utf8")).services.worker)
})

await test("`ports --index <dir>` registers every manifest under it, once, and reports a broken one", async () => {
  const idx = path.join(base, "indexed")
  write(path.join(idx, "one/.opencode/rundev.json"), { services: { a: svc(46120) } })
  write(path.join(idx, "group/two/.opencode/rundev.json"), { services: { b: svc(46121) } })
  write(path.join(idx, "broken/.opencode/rundev.json"), "{ nope")
  write(path.join(idx, "node_modules/x/.opencode/rundev.json"), { services: { c: svc(46122) } })
  const out = await (await load(idx)).run(`ports --index ${idx}`)
  assert.match(out, /indexed .*: 3 manifests found — 2 read, 1 skipped/)
  assert.match(out, /one\s+:46120/)
  assert.match(out, /two\s+:46121/)
  assert.match(out, /broken.*invalid JSON/)
  const names = listProjects().map((e) => e.name)
  assert.ok(names.includes("one") && names.includes("two"))
  assert.ok(!names.includes("x"), "node_modules is not searched")
})

await test("at a workspace root `ports` covers every member; the skills tell the agent the rules", async () => {
  const p = await load(acme)
  const out = JSON.parse(await p.call("ports", {}))
  assert.deepEqual(out.projects.map((r: any) => r.project), ["acme-api", "acme-app"], "every member, each against the others")
  assert.equal(out.projects[0].rows[0].port, 45951)
  assert.deepEqual(out.projects[1].rows, [], "a member that declares no port has nothing to show")
  assert.match(MANIFEST_SKILL, /Moving a port is the project's work, not rundev's/)
  assert.match(MANIFEST_SKILL, /Never introduce \`\.env\` variables the project does not use/)
  assert.match(AGENT_SKILL, /rundev project <path>/)
})

await test("a compose override in `file` (`ports: !override`) is what `ports` compares: no false mismatch, and a real one is still caught", async () => {
  const base = 'services:\n  db:\n    image: mysql:8.0\n    ports:\n      - "3306:3306"\n'
  const override = 'services:\n  db:\n    ports: !override\n      - "46130:3306"\n'
  assert.deepEqual(parseCompose(override).db.ports, ["46130"], "the merge tag on `ports:` is not a reason to lose the list")
  const files = { "docker-compose.yml": base, "docker-compose.override.yml": override }
  const svcFile = { kind: "compose", file: "docker-compose.yml", service: "db" }
  // machine patch lists the override: the published port is 46130, the manifest says 46130 → consistent
  const ok = proj("ovr-ok", { services: { db: { ...svcFile, port: 3306 } } }, {
    ...files,
    ".opencode/rundev.local.json": { services: { db: { file: ["docker-compose.yml", "docker-compose.override.yml"], port: 46130 } } },
  })
  const good = await (await load(ok)).run("ports")
  assert.match(good, /db\s+:46130\s+standard 3306/, good)
  assert.ok(!/the compose publishes/.test(good), `no false mismatch:\n${good}`)
  // the same override on disk but NOT listed: compose publishes 3306 and the manifest says 46131 → flagged
  const bad = proj("ovr-bad", { services: { db: { ...svcFile, port: 46131 } } }, files)
  assert.match(await (await load(bad)).run("ports"), /the compose publishes 3306 .* but the manifest says 46131/)
})

// ═══════════════ an emulator that rundev just booted may hand back an app it did not launch
await test("an app that answers its check right after rundev booted the emulator was restored from a snapshot: it is launched, not 'already up'", async () => {
  const bin = path.join(base, "fakebin-snap")
  const flag = path.join(base, "snap-emulator.flag")
  write(path.join(bin, "flutter"), `#!/bin/sh\ntouch "${flag}"\n`)
  write(
    path.join(bin, "adb"),
    `#!/bin/sh
case "$*" in
  "devices") if [ -f "${flag}" ]; then printf 'List of devices attached\\nemulator-5602\\tdevice\\n'; else printf 'List of devices attached\\n'; fi ;;
  "-s emulator-5602 emu avd name") printf 'snap_avd\\nOK\\n' ;;
  *"getprop sys.boot_completed") printf '1\\n' ;;
  *"emu kill") rm -f "${flag}" ;;
esac
exit 0
`,
  )
  fs.chmodSync(path.join(bin, "flutter"), 0o755)
  fs.chmodSync(path.join(bin, "adb"), 0o755)
  const oldPath = process.env.PATH
  process.env.PATH = `${bin}:${oldPath}`
  process.env.RUNDEV_FLUTTER = path.join(bin, "flutter")
  process.env.RUNDEV_STRATEGY = "print" // never open a panel or touch the clipboard from a test
  try {
    // `check: "true"` always passes: exactly what `pidof com.app` does once the snapshot has brought the process back
    const dir = proj("snapshot-app", {
      version: 1,
      services: {
        emulator: { kind: "emulator", avd: "snap_avd" },
        app: { kind: "interactive", up: "flutter run", check: "true", requires: ["emulator"] },
      },
    })
    const p = await load(dir)
    fs.rmSync(flag, { force: true })
    const booted = await p.call("up", { services: ["app"], wait: 9000 })
    assert.match(booted, /ok\s+emulator\s+started/, booted)
    assert.ok(!/app\s+already/.test(booted), `the emulator was booted by this run: the app was not launched by rundev, so it is not "already up":\n${booted}`)
    assert.match(booted, /flutter run/, "it went on to launch the app")
    // an emulator that was ALREADY up is the person's own session: the app answering its check is genuinely up
    assert.ok(fs.existsSync(flag), "the emulator is up now")
    const later = await p.call("up", { services: ["app"], wait: 9000 })
    assert.match(later, /=\s+emulator\s+already/, later)
    assert.match(later, /=\s+app\s+already/, `an app on an emulator rundev did not just boot stays untouched:\n${later}`)
  } finally {
    process.env.PATH = oldPath
    delete process.env.RUNDEV_FLUTTER
  }
})

await test("…also when the emulator is warmed up in parallel because the member waits for another repo (laif-flutter waits for laif-app)", async () => {
  const bin = path.join(base, "fakebin-snap2")
  const flag = path.join(base, "snap2-emulator.flag")
  write(path.join(bin, "flutter"), `#!/bin/sh\ntouch "${flag}"\n`)
  write(
    path.join(bin, "adb"),
    `#!/bin/sh
case "$*" in
  "devices") if [ -f "${flag}" ]; then printf 'List of devices attached\\nemulator-5604\\tdevice\\n'; else printf 'List of devices attached\\n'; fi ;;
  "-s emulator-5604 emu avd name") printf 'snap2_avd\\nOK\\n' ;;
  *"getprop sys.boot_completed") printf '1\\n' ;;
  *"emu kill") rm -f "${flag}" ;;
esac
exit 0
`,
  )
  fs.chmodSync(path.join(bin, "flutter"), 0o755)
  fs.chmodSync(path.join(bin, "adb"), 0o755)
  const oldPath = process.env.PATH
  process.env.PATH = `${bin}:${oldPath}`
  process.env.RUNDEV_FLUTTER = path.join(bin, "flutter")
  process.env.RUNDEV_STRATEGY = "print"
  const ws = path.join(base, "snapws")
  write(path.join(ws, "rundev.workspace.json"), { name: "snapws", members: ["s-api", "s-app"], dependencies: { "s-app": ["s-api"] } })
  write(path.join(ws, "s-api/.opencode/rundev.json"), { version: 1, services: { api: { kind: "process", up: "sleep 304" } } })
  write(path.join(ws, "s-app/.opencode/rundev.json"), {
    version: 1,
    services: {
      emulator: { kind: "emulator", avd: "snap2_avd" },
      app: { kind: "interactive", up: "flutter run", check: "true", requires: ["emulator"] },
    },
  })
  try {
    fs.rmSync(flag, { force: true })
    const out = await (await load(ws)).call("up", { services: ["s-app:app"], wait: 9000 })
    assert.equal(out.split("\n").filter((l) => /^\s+\S+\s+emulator\s/.test(l)).length, 1, `one emulator line:\n${out}`)
    assert.match(out, /ok\s+emulator\s+started/, out)
    assert.ok(!/app\s+already/.test(out), `the member's emulator was booted by this run (warm-up): its app was not launched:\n${out}`)
    assert.match(out, /flutter run/, "it went on to launch the app")
  } finally {
    await (await load(ws)).call("down", { all: true })
    process.env.PATH = oldPath
    delete process.env.RUNDEV_FLUTTER
  }
})

// ═══════════════════════════════ the app's panel is one: reloaded, relaunched and closed in place
// A fake `osascript` plays Ghostty (dev/fake-osascript.cjs): it keeps the terminals in a JSON file and
// logs every split, key, typed line and close, so no real panel opens.
const appLooksRunning = spawn("sleep", ["600"], { stdio: "ignore" }) // `flutter run`, seen from outside
const shellAtPrompt = spawn("/bin/sh", ["-c", "sleep 600; :"], { stdio: "ignore" }) // a panel back at its prompt
const savedStrategy = process.env.RUNDEV_STRATEGY

interface Ghostty {
  p: Loaded
  dir: string
  session: string
  log: () => Array<{ op: string; id: string; key?: string; line?: string }>
  state: () => any
  setPid: (id: string, which: "running" | "idle") => void
  marker: () => any
}

async function ghostty(name: string, up = "flutter run"): Promise<Ghostty> {
  const dir = path.join(base, name)
  write(path.join(dir, ".opencode/rundev.json"), { version: 1, services: { app: { kind: "interactive", up } } })
  const file = path.join(base, `${name}.ghostty.json`)
  const tty = `/dev/ttys8${count}`
  write(file, {
    seq: 0,
    running: appLooksRunning.pid,
    idle: shellAtPrompt.pid,
    terminals: [{ id: "HOST", tty, pid: process.pid, cwd: dir }],
    log: [],
  })
  const session = `ses_${name}`
  registerClient({ pid: process.pid, tty, dir, sessionID: session }) // the TUI of that session lives in HOST
  process.env.RUNDEV_OSASCRIPT = path.join(import.meta.dirname, "fake-osascript.cjs")
  process.env.FAKE_GHOSTTY_STATE = file
  process.env.RUNDEV_STRATEGY = "ghostty-api"
  const state = () => JSON.parse(fs.readFileSync(file, "utf8"))
  const markerFile = path.join(dir, ".opencode/.rundev/app.panel.json")
  return {
    p: await load(dir, { [session]: dir }),
    dir,
    session,
    state,
    log: () => state().log,
    setPid: (id, which) => {
      const s = state()
      s.terminals.find((t: any) => t.id === id).pid = which === "running" ? appLooksRunning.pid : shellAtPrompt.pid
      fs.writeFileSync(file, JSON.stringify(s))
    },
    marker: () => (fs.existsSync(markerFile) ? JSON.parse(fs.readFileSync(markerFile, "utf8")) : null),
  }
}

await test("reload: a hot restart (shift+R) goes to the app's own panel, and nothing new opens", async () => {
  const g = await ghostty("panel-reload")
  const up = await g.p.call("up", { services: ["app"] }, g.session)
  assert.match(up, /ok\s+app\s+started/, up)
  const out = await g.p.call("reload", { services: ["app"] }, g.session)
  assert.match(out, /app\s+reloaded/, out)
  assert.match(out, /hot restart \(R\)/, out)
  assert.deepEqual(g.log().map((l) => l.op), ["split", "key"], JSON.stringify(g.log()))
  assert.equal(g.log()[1].key, "R")
  assert.equal(g.log()[1].id, g.log()[0].id, "the key went to the panel rundev opened")
  const hot = await g.p.call("reload", { services: ["app"], hot: true }, g.session)
  assert.match(hot, /hot reload \(r\)/, hot)
  assert.equal(g.log()[2].key, "r")
  assert.match(await g.p.run("reload app", g.session), /app\s+reloaded/, "the person's /rundev reload does the same")
})

await test("reload says what to do instead when there is nothing to reload, and sends nothing", async () => {
  const none = await ghostty("panel-reload-none")
  assert.match(await none.p.call("reload", { services: ["app"] }, none.session), /no panel opened by rundev.*up/)
  const repl = await ghostty("panel-reload-repl", "node --interactive")
  await repl.p.call("up", { services: ["app"] }, repl.session)
  const out = await repl.p.call("reload", { services: ["app"] }, repl.session)
  assert.match(out, /no reload key.*node --interactive.*up --force/, out)
  assert.deepEqual(repl.log().map((l) => l.op), ["split"], "no key was sent to a command rundev does not know")
  const ended = await ghostty("panel-reload-ended")
  await ended.p.call("up", { services: ["app"] }, ended.session)
  ended.setPid("PANEL-1", "idle")
  assert.match(await ended.p.call("reload", { services: ["app"] }, ended.session), /ended in its panel.*up/)
  assert.deepEqual(ended.log().map((l) => l.op), ["split"])
})

await test("up --force relaunches the app in the same panel: ctrl+C, then the command again — no second panel", async () => {
  const g = await ghostty("panel-force")
  await g.p.call("up", { services: ["app"] }, g.session)
  const out = await g.p.call("up", { services: ["app"], force: true }, g.session)
  assert.match(out, /ok\s+app\s+started/, out)
  assert.match(out, /relaunched in its own panel/, out)
  assert.deepEqual(g.log().map((l) => l.op), ["split", "ctrl-c", "type"], JSON.stringify(g.log()))
  assert.equal(g.log()[2].id, "PANEL-1")
  assert.match(String(g.log()[2].line), /flutter run/)
  assert.equal(g.marker()?.terminalId, "PANEL-1", "the panel is still the one rundev remembers")
})

await test("up after the app ended reuses its panel at the prompt instead of opening another", async () => {
  const g = await ghostty("panel-idle")
  await g.p.call("up", { services: ["app"] }, g.session)
  g.setPid("PANEL-1", "idle")
  const marker = g.marker()
  write(path.join(g.dir, ".opencode/.rundev/app.panel.json"), { ...marker, startedAt: marker.startedAt - 60_000 }) // past settling
  const out = await g.p.call("up", { services: ["app"] }, g.session)
  assert.match(out, /ok\s+app\s+started/, out)
  assert.deepEqual(g.log().map((l) => l.op), ["split", "type"], JSON.stringify(g.log()))
  assert.equal(g.log()[1].id, "PANEL-1")
})

await test("down stops the app and closes its panel; keepPanel leaves it open for the next up", async () => {
  const g = await ghostty("panel-down")
  await g.p.call("up", { services: ["app"] }, g.session)
  const down = await g.p.call("down", { services: ["app"] }, g.session)
  assert.match(down, /and closed it/, down)
  assert.deepEqual(g.log().map((l) => l.op), ["split", "ctrl-c", "close"], JSON.stringify(g.log()))
  assert.equal(g.marker(), null)
  assert.equal(g.state().terminals.length, 1, "only the OpenCode terminal is left")

  await g.p.call("up", { services: ["app"] }, g.session)
  const kept = await g.p.call("down", { services: ["app"], keepPanel: true }, g.session)
  assert.ok(!/closed it/.test(kept), kept)
  assert.equal(g.state().terminals.length, 2, "the panel stays")
})

await test("reload at a workspace root finds the member that declares the app", async () => {
  const out = await (await load(acme)).call("reload", { services: ["app"] })
  assert.match(out, /acme-app/, out)
  assert.match(out, /app\s+failed\s+no panel opened by rundev/, out)
})

process.env.RUNDEV_STRATEGY = savedStrategy
delete process.env.RUNDEV_OSASCRIPT
delete process.env.FAKE_GHOSTTY_STATE
appLooksRunning.kill()
shellAtPrompt.kill()

fs.rmSync(clientsDir, { recursive: true, force: true })
fs.rmSync(projectsDir, { recursive: true, force: true })
console.log(`\n${fails === 0 ? `TODO OK ✔ (${count} tests)` : `${fails} of ${count} FAILED ✗`}`)
process.exit(fails === 0 ? 0 : 1)
