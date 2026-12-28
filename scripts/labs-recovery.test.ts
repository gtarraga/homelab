import { $ } from "bun"
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { closeSync, existsSync, mkdirSync, mkdtempDisposableSync, openSync, readdirSync, symlinkSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const fixture = join(import.meta.dir, "../projects/labs/recovery/canary.yaml")

test("the paused two-worker canary only requests power-off, with no fallback remediator", async () => {
  const [template, check] = await $`yq -o=json '.' ${fixture} | jq -s .`.json()
  expect(check.spec).toMatchObject({
    minHealthy: 1, healthyDelay: "-1s", pauseRequests: ["unverified-fencing"],
    selector: {
      matchLabels: { "stoneforge.dev.node-restriction.kubernetes.io/labs-canary": "true" },
      matchExpressions: [
        { key: "kubernetes.io/hostname", operator: "In", values: ["canary-a", "canary-b"] },
        ...["control-plane", "master", "etcd"].map(role => ({ key: `node-role.kubernetes.io/${role}`, operator: "DoesNotExist" })),
      ],
    },
    remediationTemplate: { apiVersion: template.apiVersion, kind: template.kind, ...template.metadata },
  })
  expect(check.spec.escalatingRemediations).toBeUndefined()
  expect(template.spec.template.spec).toEqual({
    agent: "fence_redfish", sharedparameters: { "--action": "off" }, remediationStrategy: "OutOfServiceTaint",
    nodeSecretNames: { "canary-a": "canary-a-redfish", "canary-b": "canary-b-redfish" },
  })
})

// Test double for the power controller and storage paths, never a cluster controller.
// An open SQLite handle models an established session; a directory link permits new logins.
test("a partitioned writer can commit until fenced; recovery needs fresh proof and reconnect exclusion", async () => {
  expect(Bun.which("fence_redfish"), "Install ClusterLabs fence_redfish on PATH; see projects/labs/recovery").not.toBeNull()
  using scratch = mkdtempDisposableSync(join(tmpdir(), "labs-fence-"))
  const dir = scratch.path
  const disk = join(dir, "disk")
  const a = join(dir, "canary-a")
  const b = join(dir, "canary-b")
  const reconnect = () => closeSync(openSync(join(a, "labs.sqlite"), "r+"))
  mkdirSync(disk)
  symlinkSync(disk, a)
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-noenc"]
  await $`openssl req -x509 ${key} -days 1 -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1 -keyout key.pem -out cert.pem`.cwd(dir).quiet()
  await using control = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ready") })
  const writer = Bun.spawn([process.execPath, "--no-env-file", "-e", `
    import { Database } from "bun:sqlite"
    const db = new Database("canary-a/labs.sqlite")
    db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE commits (marker TEXT)")
    for await (const line of console) {
      const state = await fetch("http://127.0.0.1:${control.port}").then(r => r.text(), () => "isolated")
      db.run("INSERT INTO commits VALUES (?)", [line])
      console.log(state)
    }
  `], { cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { NO_PROXY: "*" } })
  const output = writer.stdout.getReader()
  async function commit(marker: string) {
    writer.stdin.write(`${marker}\n`)
    await writer.stdin.flush()
    return new TextDecoder().decode((await output.read()).value).trim()
  }

  try {
    const system = "/redfish/v1/Systems/canary-a"
    const reset = `${system}/Actions/ComputerSystem.Reset`
    type Power = "lost-readback" | "stale-off" | "cut-power" | "unavailable"
    let power: Power = "unavailable"
    let requested = false
    let stopped = false
    await using bmc = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      tls: { key: Bun.file(join(dir, "key.pem")), cert: Bun.file(join(dir, "cert.pem")) },
      async fetch(request) {
        const path = new URL(request.url).pathname
        if (path === reset && request.method === "POST" && (await request.json()).ResetType === "ForceOff") {
          requested = true
          if (power === "cut-power") {
            writer.kill("SIGKILL")
            await writer.exited
            stopped = true
          }
          return new Response(null, { status: 202 })
        }
        if (path !== system || request.method !== "GET") return new Response(null, { status: 404 })
        if (power === "unavailable" || (requested && power === "lost-readback")) return Response.json({}, { status: 503 })
        return Response.json({
          PowerState: stopped || (requested && power === "stale-off") ? "Off" : "On",
          Actions: { "#ComputerSystem.Reset": { target: reset } },
        })
      },
    })
    // Only the real agent's action comes from the fixture. The address is always our own TLS listener.
    const action = (await $`yq -er 'select(.kind == "FenceAgentsRemediationTemplate").spec.template.spec.sharedparameters."--action"' ${fixture}`.text()).trim()
    expect(action).toBe("off")
    const agent = ["fence_redfish", `--action=${action}`, "--ip=127.0.0.1", `--ipport=${bmc.port}`,
      `--systems-uri=${system}`, "--username=fixture", `--password=${crypto.randomUUID()}`, "--power-timeout=2"]
    async function attempt(fault: Power) {
      power = fault
      requested = false
      const result = await $`NO_PROXY='*' no_proxy='*' REQUESTS_CA_BUNDLE=${join(dir, "cert.pem")} ${agent}`.quiet().nothrow()
      if (result.exitCode !== 0) return "unconfirmed"
      if (writer.signalCode !== "SIGKILL") return "session active"
      if (readdirSync(dir).includes("canary-a")) return "reconnect allowed"
      symlinkSync(disk, b)
      return "transferred"
    }

    expect(await commit("first")).toBe("ready")
    await control.stop(true)
    expect(await commit("partition")).toBe("isolated")
    expect(await attempt("lost-readback")).toBe("unconfirmed")
    expect(requested).toBe(true)
    expect(existsSync(b)).toBe(false)
    unlinkSync(a)
    expect(await attempt("stale-off")).toBe("session active")
    expect(await commit("still writing")).toBe("isolated")
    expect(existsSync(b)).toBe(false)

    symlinkSync(disk, a)
    expect(await attempt("cut-power")).toBe("reconnect allowed")
    expect(existsSync(b)).toBe(false)
    reconnect()
    unlinkSync(a)
    expect(reconnect).toThrow(/ENOENT/)
    expect(await attempt("unavailable")).toBe("unconfirmed")
    expect(existsSync(b)).toBe(false)
    expect(await attempt("cut-power")).toBe("transferred")
    using next = new Database(join(b, "labs.sqlite"), { readwrite: true })
    expect(next.query("PRAGMA integrity_check").values()).toEqual([["ok"]])
    next.run("INSERT INTO commits VALUES ('recovered')")
    expect(next.query("SELECT marker FROM commits ORDER BY rowid").values()).toEqual([
      ["first"], ["partition"], ["still writing"], ["recovered"],
    ])
    expect(() => new Database(join(a, "labs.sqlite"), { readwrite: true })).toThrow()
  } finally {
    if (writer.exitCode === null && !writer.signalCode) writer.kill()
    await writer.exited
  }
}, 15000)
