#!/usr/bin/env node
/**
 * fake-osascript.cjs — dev-only. Plays Ghostty's scripting API for the tests
 * (`RUNDEV_OSASCRIPT` points here), so the panel logic runs without a screen.
 *
 * The terminals live in the JSON file `FAKE_GHOSTTY_STATE`; every split, key,
 * typed line and close addressed to them is appended to its `log`. A terminal's
 * `pid` is a real process: `running` (what the app looks like from outside) or
 * `idle` (a shell at its prompt), so `ps` tells them apart as it would for real.
 */
const fs = require("node:fs")

const file = process.env.FAKE_GHOSTTY_STATE
const st = JSON.parse(fs.readFileSync(file, "utf8"))
// osascript gets `-e <line>` pairs
const script = process.argv.slice(2).filter((_, i) => i % 2 === 1).join("\n")
const quoted = (before) => {
  const m = script.match(new RegExp(`${before} "((?:[^"\\\\]|\\\\.)*)"`))
  return m ? m[1].replace(/\\(.)/g, "$1") : undefined
}
const id = quoted("whose id is")
const term = st.terminals.find((t) => t.id === id)

let out = ""
if (/is running/.test(script)) out = "true"
else if (/version as text/.test(script)) out = `1.4.0 ${st.terminals.length}`
else if (/repeat with t in terminals/.test(script)) {
  out = st.terminals.map((t) => [t.id, t.tty, t.pid, t.cwd].join("\t")).join("\n")
} else if (/split hostTerm/.test(script)) {
  st.seq += 1
  const panel = `PANEL-${st.seq}`
  st.terminals.push({ id: panel, tty: `/dev/ttys9${st.seq}`, pid: st.running, cwd: quoted("initial working directory of cfg to") })
  st.log.push({ op: "split", id: panel, line: quoted("input text") })
  out = panel
} else if (!term) {
  process.stderr.write(`no terminal with id ${id}\n`)
  process.exit(1)
} else if (/send key "c" modifiers "control"/.test(script)) {
  st.log.push({ op: "ctrl-c", id })
  if (!st.stubborn) term.pid = st.idle
} else if (/send key "r" modifiers "shift"/.test(script)) st.log.push({ op: "key", key: "R", id })
else if (/send key "r"/.test(script)) st.log.push({ op: "key", key: "r", id })
else if (/input text/.test(script)) {
  st.log.push({ op: "type", id, line: quoted("input text") })
  term.pid = st.running
} else if (/close \(/.test(script)) {
  st.terminals = st.terminals.filter((t) => t.id !== id)
  st.log.push({ op: "close", id })
}

fs.writeFileSync(file, JSON.stringify(st, null, 2))
process.stdout.write(`${out}\n`)
