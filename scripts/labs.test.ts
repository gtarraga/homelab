import { $ } from "bun"
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = join(import.meta.dir, "..")
const project = join(root, "projects/labs")
const synology = "./projects/labs-synology-iscsi"
const domain = "labs.stoneforge.dev"
const authorized = { key: "stoneforge.dev.node-restriction.kubernetes.io/labs-worker", operator: "In", values: ["true"] }
const workerOnly = [
  authorized,
  ...["control-plane", "master", "etcd"].map(role => ({ key: `node-role.kubernetes.io/${role}`, operator: "DoesNotExist" })),
]
const bundle = await $`KUBECONFIG=/dev/null kubectl kustomize ${join(root, synology)}`.quiet()
const resources = await $`yq -o=json -I=0 '.' - < ${bundle.stdout}`.quiet()
async function field(expression: string) {
  return (await $`yq -er ${expression} - < ${bundle.stdout}`.text()).trimEnd()
}

test("the only active Labs Flux entry selects Synology and requires its binding", async () => {
  const cluster = await $`KUBECONFIG=/dev/null kubectl kustomize ${root}/clusters/local`.quiet()
  const entries = await $`yq -o=json '.' - < ${cluster.stdout} | jq -s 'map(select(.kind == "Kustomization" and
    (.metadata.name == "labs" or .spec.path == "./projects/labs" or .spec.path == "./projects/labs-synology-iscsi")) |
    {name: .metadata.name, namespace: .metadata.namespace, path: .spec.path, suspend: .spec.suspend, postBuild: .spec.postBuild})'`.json()
  expect(entries).toEqual([{
    name: "labs", namespace: "flux-system", path: synology, suspend: false,
    postBuild: { substituteFrom: [{ kind: "ConfigMap", name: "labs-synology-binding", optional: false }] },
  }])
  const projects = await $`KUBECONFIG=/dev/null kubectl kustomize ${root}/projects`.quiet()
  expect(await $`yq 'select(.metadata.namespace == "labs" or .metadata.name == "labs" or .spec.claimRef.namespace == "labs") | .kind' - < ${projects.stdout}`.text()).toBe("")
})

test("promotion requires both staged Minis and the latest trusted Flux result for that commit", async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), "labs-release-"))
  const dir = scratch.path
  const run = new $.Shell().cwd(dir).env({ ...process.env, PATH: `${dir}:${process.env.PATH}`, KUBECONFIG: "/dev/null" })
  await run`git init -q && mkdir -p projects/labs-pulls`
  await run`cp -R ${project} ${join(root, synology)} projects/`
  await run`git add projects && git -c user.name=test -c user.email=test@localhost commit -qm baseline`
  await Bun.write(join(dir, "gh"), `#!/bin/sh
    test "$2" = "repos/gtarraga/homelab/commits/$(git rev-parse HEAD)/statuses?per_page=100" || exit 1
    cat "$(dirname "$0")/results.json"
  `)
  await run`chmod +x gh`
  const script = join(root, "scripts/labs-release.sh")
  const digest = `sha256:${"a".repeat(64)}`
  await run`bash ${script} stage-preview ${digest}`
  await run`git diff --exit-code`
  const jobs = await run`yq -o=json '.' projects/labs-pulls/jobs.yaml | jq -s 'map(.spec.template.spec)'`.json()
  expect(jobs.map(pod => pod.nodeSelector["kubernetes.io/hostname"])).toEqual(["cradle", "jitte"])
  for (const pod of jobs) {
    expect(pod.volumes).toEqual([{ name: "runtime-tmp", emptyDir: { sizeLimit: "256Mi" } }])
    expect(pod.securityContext).toMatchObject({ runAsUser: 10001, runAsGroup: 10001, seccompProfile: { type: "RuntimeDefault" } })
    expect(pod.containers[0]).toMatchObject({
      command: ["bun", "--no-env-file", "/opt/labs/runtime/preview-probe.ts"], workingDir: "/opt/labs",
      volumeMounts: [{ name: "runtime-tmp", mountPath: "/tmp" }],
      securityContext: { readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
    })
    expect(pod.automountServiceAccountToken).toBe(false)
    expect(pod.imagePullSecrets).toEqual([{ name: "labs-registry" }])
    expect(pod.containers[0].image).toBe(`ghcr.io/gtarraga/labs@${digest}`)
    expect(pod.containers.map(c => c.imagePullPolicy)).toEqual(["Always", "Always", "Always"])
  }
  await run`mkdir scripts && cp ${script} scripts/`
  await Bun.write(join(dir, "scripts/labs.test.ts"), `import { test } from "bun:test"
    test("offline checks", () => { if (process.env.FAIL_CHECK) throw Error("failed check") })`)
  await run`git add projects scripts && git -c user.name=test -c user.email=test@localhost commit -qm stage`
  const success = { context: "flux/labs-pulls", state: "success", creator: { login: "gtarraga-labs-flux[bot]" } }
  const results = join(dir, "results.json")
  for (const statuses of [[], [{ ...success, creator: { login: "other" } }], [{ ...success, state: "failure" }, success]]) {
    await Bun.write(results, JSON.stringify(statuses))
    expect((await run`bash ${script} promote ${digest}`.quiet().nothrow()).exitCode).not.toBe(0)
  }
  await Bun.write(results, JSON.stringify([success]))
  expect((await run`bash ${script} promote ${`sha256:${"b".repeat(64)}`}`.quiet().nothrow()).exitCode).not.toBe(0)
  await run`git diff --exit-code`
  await run`bash ${script} promote ${digest}`
  const pod = await run`kubectl kustomize ${synology} | yq -o=json 'select(.kind == "Deployment") | .spec.template.spec'`.json()
  expect(pod.imagePullSecrets).toEqual([{ name: "labs-registry" }])
  expect(pod.containers[0].image).toBe(`ghcr.io/gtarraga/labs@${digest}`)
  expect([...pod.containers, ...pod.initContainers].every(c => c.imagePullPolicy === "IfNotPresent")).toBe(true)

  await run`git init -q --bare remote.git && git remote add origin ${join(dir, "remote.git")} && git push -q origin HEAD:main`
  const remote = () => run`git --git-dir=remote.git rev-parse main`.text()
  const staged = await remote()
  await run`echo '# unrelated change' >> projects/labs/workload.yaml && git -c user.name=test -c user.email=test@localhost commit -qam mixed`
  expect((await run`bash ${script} deploy ${digest}`.quiet().nothrow()).exitCode).not.toBe(0)
  expect(await remote()).toBe(staged)
  await run`git reset -q --hard HEAD^ && bash ${script} promote ${digest} && git -c user.name=test -c user.email=test@localhost commit -qam promote`
  expect((await run`FAIL_CHECK=1 bash ${script} deploy ${digest}`.quiet().nothrow()).exitCode).not.toBe(0)
  expect(await remote()).toBe(staged)
  await run`bash ${script} deploy ${digest}`.quiet()
  expect(await remote()).toBe(await run`git rev-parse HEAD`.text())
  expect((await run`bash ${script} deploy ${digest}`.quiet().nothrow()).exitCode).not.toBe(0)

  await run`git config user.name test && git config user.email test@localhost`
  const revision = "c".repeat(40)
  const next = `sha256:${"b".repeat(64)}`
  const rollout = () => run`bash ${script} rollout ${next} ${revision}`.quiet().nothrow()
  await Bun.write(results, JSON.stringify([{ ...success, state: "failure" }, success]))
  expect((await rollout()).exitCode).not.toBe(0)
  expect(await run`git --git-dir=remote.git show main:projects/labs/workload.yaml`.text()).toContain(digest)
  expect(await run`git --git-dir=remote.git show main:projects/labs-pulls/jobs.yaml`.text()).toContain(next)

  const health = { ...success, context: "flux/labs" }
  await Bun.write(results, JSON.stringify([success, { ...health, state: "failure" }]))
  expect((await rollout()).exitCode).not.toBe(0)
  expect(await run`git --git-dir=remote.git show main:projects/labs/workload.yaml`.text()).toContain(next)
  const deployed = await remote()
  await Bun.write(results, JSON.stringify([success, health]))
  expect((await rollout()).exitCode).toBe(0)
  expect(await remote()).toBe(deployed)
}, 15_000)

test("the static Synology driver is opt-in and restricted to the approved Minis", async () => {
  const infra = join(root, "infrastructure")
  await $`KUBECONFIG=/dev/null kubectl kustomize ${infra} | yq -o=json '.' - | jq -es '
    all(.[]; .metadata.namespace != "synology-csi" and .metadata.name != "synology-csi" and .metadata.name != "csi.san.synology.com")'`.quiet()
  const driver = await field('select(.kind == "PersistentVolume") | .spec.csi.driver')
  await $`KUBECONFIG=/dev/null kubectl kustomize ${infra}/storage/synology | yq -o=json '.' - | jq -es --arg driver ${driver} '
    (map(.kind) | sort) == ["CSIDriver", "DaemonSet", "Namespace", "ServiceAccount"] and
    (INDEX(.[]; .kind) as $r |
      $r.CSIDriver.metadata.name == $driver and $r.CSIDriver.spec.attachRequired == false and
      ($r.DaemonSet.spec.template.spec |
        .nodeSelector["stoneforge.dev.node-restriction.kubernetes.io/labs-worker"] == "true" and
        .affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms ==
          [{matchExpressions:[{key:"kubernetes.io/hostname",operator:"In",values:["cradle","jitte"]}]}] and
        [.volumes[].secret.secretName // empty] == ["client-info-secret"] and
        [.containers[] | select(any(.volumeMounts[]; .name == "client")) | .name] == ["driver"]))'`.quiet()
})

test("Labs starts without a controller and waits for cradle across lost heartbeats", async () => {
  const pod = await $`jq -s 'map(select(.kind == "Deployment") | .spec.template.spec |
    {nodeName, schedulerName, nodeSelector, schedulingGates, tolerations})' < ${resources.stdout}`.json()
  expect(pod).toEqual([{
    nodeName: null, schedulerName: null,
    nodeSelector: { "kubernetes.io/os": "linux", "kubernetes.io/arch": "amd64", "kubernetes.io/hostname": "cradle" },
    schedulingGates: null,
    tolerations: ["not-ready", "unreachable"].map(state => ({
      key: `node.kubernetes.io/${state}`, operator: "Exists", effect: "NoExecute",
    })),
  }])
})

test("only the two Minis support a manual move without replacing the disk", async () => {
  const primary = { key: "kubernetes.io/hostname", operator: "In", values: ["cradle"] }
  const announcer = { key: "node.kubernetes.io/exclude-from-external-load-balancers", operator: "DoesNotExist" }
  const minis = [
    { matchExpressions: [...workerOnly, primary, announcer] },
    { matchExpressions: [
      authorized,
      { key: "kubernetes.io/hostname", operator: "In", values: ["jitte"] },
      { key: "node-role.kubernetes.io/control-plane", operator: "Exists" },
      announcer,
    ] },
  ]
  const topology = await $`jq -s 'INDEX(.[]; .kind) as $r | {
    pod: $r.Deployment.spec.template.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms,
    disk: $r.PersistentVolume.spec.nodeAffinity.required.nodeSelectorTerms
  }' < ${resources.stdout}`.json()
  expect(topology).toEqual({ pod: minis, disk: minis })
})

test("manifests restrict ingress to private HTTPS and deny all egress", async () => {
  const route = await $`yq -o=json 'select(.kind == "IngressRouteTCP") | .spec' - < ${bundle.stdout}`.json()
  expect(route).toEqual({
    entryPoints: ["websecure"], tls: { passthrough: true },
    routes: [{ match: 'HostSNI(`labs.stoneforge.dev`) || HostSNIRegexp(`^[a-z0-9-]+\\.labs\\.stoneforge\\.dev$`)',
      middlewares: [{ name: "private-clients" }], services: [{ name: "labs", port: 443 }] }],
  })
  await $`jq -es '
    def of($kind): map(select(.kind == $kind));
    (of("MiddlewareTCP") | map([.metadata.name,.spec.ipAllowList.sourceRange]) == [["private-clients",["192.168.1.0/24","100.64.0.0/10"]]]) and
    (of("Service") | map(.metadata.name) == ["labs", "labs-mcp"]) and
    (of("Service")[1].spec == {type:"ClusterIP",selector:{app:"labs"},ports:[{name:"mcp",port:9443,protocol:"TCP",targetPort:9443}]}) and
    (of("Service")[0].spec | .type == "ClusterIP" and .externalIPs == null and .clusterIP == null and
      .ports == [{name:"https",port:443,protocol:"TCP",targetPort:"https"}]) and
    (of("IngressRoute") | map(.spec) == [{entryPoints:["websecure"],tls:{},routes:[{
      kind:"Rule",match:$retryRule,middlewares:[{name:"misdirected"}],services:[{kind:"TraefikService",name:"noop@internal"}]
    }]}]) and
    (of("Middleware") | map([.metadata.name,.spec]) == [["misdirected",{ipAllowList:{sourceRange:["0.0.0.0/32"],rejectStatusCode:421}}]]) and
    (all(.[]; (.kind == "IngressRouteTCP" or .kind == "IngressRoute" or (.kind | test("Ingress|Route|^Secret$") | not)) and
      (.metadata.annotations["external-dns.public/enabled"] == null))) and
    (of("NetworkPolicy") | any(.[]; .spec.podSelector == {} and .spec.policyTypes == ["Ingress", "Egress"]) and
      all(.[]; (.spec.egress // []) == []) and
      [.[] | .spec.ingress[]?] == [{from: [{namespaceSelector:{matchLabels:{"kubernetes.io/metadata.name":"kube-system"}},
        podSelector:{matchLabels:{"app.kubernetes.io/name":"traefik","app.kubernetes.io/instance":"traefik-kube-system"}}}], ports:[{port:8443,protocol:"TCP"}]},
        {from:[{namespaceSelector:{matchLabels:{"kubernetes.io/metadata.name":"executor"}},podSelector:{matchLabels:{app:"labs-executor"}}}],ports:[{port:9443,protocol:"TCP"}]}]) and
    (of("Deployment")[0].spec.template.spec | (.hostNetwork != true) and .automountServiceAccountToken == false and
      all(.containers[]; .securityContext.readOnlyRootFilesystem == true) and
      (if .containers[0].image == "localhost/labs:git-b07bed98de99" then
         .imagePullSecrets == null and all(.containers[], .initContainers[]; .imagePullPolicy == "Never")
       else
         .imagePullSecrets == [{name:"labs-registry"}] and
         (.containers[0].image | test("^ghcr[.]io/gtarraga/labs@sha256:[0-9a-f]{64}$")) and
         all(.containers[], .initContainers[]; .imagePullPolicy == "IfNotPresent" and (.image | test("@sha256:[0-9a-f]{64}$")))
       end) and
      all(.volumes[]; has("configMap") or has("secret") or has("emptyDir") or .persistentVolumeClaim.claimName == "labs-data-synology"))
  ' --arg retryRule ${'HostRegexp(`^labs\\.stoneforge\\.dev$`)'} < ${resources.stdout}`.quiet()
})

test("Labs requests only the base and wildcard names from the existing cluster issuer", async () => {
  const dnsNames = [domain, `*.${domain}`]
  await $`jq -es 'all(.[]; .kind != "Issuer" and .kind != "ClusterIssuer")' < ${resources.stdout}`.quiet()
  const certificate = await $`yq -o=json 'select(.kind == "Certificate")' - < ${bundle.stdout}`.json()
  expect(certificate).toMatchObject({
    metadata: { namespace: "labs" },
    spec: {
      issuerRef: { kind: "ClusterIssuer", name: "letsencrypt-cloudflare" }, secretName: "labs-tls", dnsNames,
      renewBeforePercentage: 33, privateKey: { rotationPolicy: "Always" },
    },
  })
})

test("only the loopback runtime gets the operator token, only Nginx gets the TLS key", async () => {
  const contract = await $`jq -s '
    INDEX(.[]; .kind) as $r |
    $r.Deployment.spec.template.spec as $pod |
    INDEX($pod.volumes[]; .name) as $volumes |
    ($pod.containers[] | select(.name == "runtime")) as $runtime |
    {env: (INDEX($runtime.env[]; .name) | map_values(.value)),
     secrets: ([$pod | .. | objects | .secretName // .secretKeyRef.name // .secretRef.name // empty] | sort),
     mounts: ([$pod.containers[] | .name as $owner | .volumeMounts[] |
       $volumes[.name].secret.secretName as $secret | select($secret) | [$owner, $secret, .mountPath, .readOnly]] | sort),
     token: [$r.ExternalSecret.spec.target.name, $r.ExternalSecret.spec.refreshPolicy,
       $r.ExternalSecret.spec.dataFrom[].sourceRef.generatorRef.kind, $r.Password.spec.secretKeys[]]}
  ' < ${resources.stdout}`.json()
  expect(contract).toEqual({
    env: { LABS_URL: `https://${domain}`, LABS_HOST: "127.0.0.1", LABS_PORT: "8080", LABS_TLS_TERMINATED: "1",
      LABS_ROOT: "/data/labs", LABS_TOKEN_FILE: "/run/labs/auth/token", LABS_GRANTS_DIR: "/run/labs/grants",
      LABS_AMP_WIDGETS: expect.stringMatching(/^\{"portal":"pw_[A-Za-z0-9_-]{1,200}"\}$/) },
    secrets: ["labs-auth", "labs-grants", "labs-tls"],
    mounts: [["https", "labs-tls", "/tls", true], ["runtime", "labs-auth", "/run/labs/auth", true],
      ["runtime", "labs-grants", "/run/labs/grants", true]],
    token: ["labs-auth", "CreatedOnce", "Password", "token"],
  })
})

test("Files, SQLite and releases share one exclusive retained Synology ext4 volume", async () => {
  const pv = await $`yq -o=json 'select(.kind == "PersistentVolume")' - < ${bundle.stdout}`.json()
  expect(pv).toMatchObject({
    metadata: { name: "labs-synology-iscsi", annotations: { "kustomize.toolkit.fluxcd.io/prune": "disabled" } },
    spec: {
      capacity: { storage: "100Gi" }, accessModes: ["ReadWriteOncePod"], volumeMode: "Filesystem",
      persistentVolumeReclaimPolicy: "Retain", storageClassName: "",
      claimRef: { namespace: "labs", name: "labs-data-synology" },
      csi: { driver: "csi.san.synology.com", volumeHandle: "${LABS_SYNOLOGY_LUN_UUID}", fsType: "ext4", volumeAttributes: { protocol: "iscsi" } },
    },
  })
  await $`jq -es '
    def of($kind): map(select(.kind == $kind));
    (of("PersistentVolumeClaim") | length == 1 and .[0].metadata.name == "labs-data-synology" and .[0].metadata.namespace == "labs" and
      .[0].metadata.annotations["kustomize.toolkit.fluxcd.io/prune"] == "disabled" and
      (.[0].spec | .storageClassName == "" and .volumeName == "labs-synology-iscsi" and .resources.requests.storage == "100Gi" and
        .volumeMode == "Filesystem" and .accessModes == ["ReadWriteOncePod"])) and
    (of("Deployment")[0].spec | .replicas == 1 and .strategy.type == "Recreate" and
      (.template.spec | .securityContext.fsGroup == 10001 and .securityContext.fsGroupChangePolicy == "OnRootMismatch" and
        [.initContainers[] | .name] == ["check-nas-isolation"] and
        (.initContainers[0] | .volumeMounts == null and .envFrom == null and .securityContext.capabilities.drop == ["ALL"] and
          .env == [{name:"NAS_LAN_IP",valueFrom:{configMapKeyRef:{name:"labs-nas",key:"lan-ip"}}}]) and
        [.volumes[] | select(.persistentVolumeClaim.claimName == "labs-data-synology") | .name] == ["data"] and
        [.containers[] | select(any(.volumeMounts[]; .name == "data")) | .name] == ["runtime"] and
        (.containers[] | select(.name == "runtime") |
          .securityContext.runAsUser == 10001 and .securityContext.runAsGroup == 10001 and
          [.volumeMounts[] | select(.mountPath | startswith("/data"))] == [{name:"data",mountPath:"/data"}] and
          any(.env[]; .name == "LABS_ROOT" and .value == "/data/labs"))))
  ' < ${resources.stdout}`.quiet()
})

test("the unselected Longhorn base stays worker-only with the same runtime", async () => {
  const storage = Bun.YAML.parse(await Bun.file(join(root, "infrastructure/storage/longhorn/storageclass.yaml")).text())
  expect(storage).toMatchObject({
    metadata: { name: "longhorn" }, provisioner: "driver.longhorn.io", reclaimPolicy: "Retain", parameters: { fsType: "ext4" },
  })
  const baseAffinity = { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: workerOnly }] } }
  const expected = await $`jq -s --argjson affinity ${JSON.stringify(baseAffinity)} 'map(select(.kind != "PersistentVolume") |
    if .kind == "PersistentVolumeClaim" then
      .metadata.name = "labs-data" | .spec.storageClassName = "longhorn" | .spec.resources.requests.storage = "10Gi" | del(.spec.volumeName)
    elif .kind == "Deployment" then
      del(.spec.template.spec.nodeSelector["kubernetes.io/hostname"], .spec.template.spec.initContainers) |
      .spec.template.spec.affinity.nodeAffinity = $affinity |
      (.spec.template.spec.volumes[] | select(.name == "data").persistentVolumeClaim.claimName) = "labs-data"
    else . end)' < ${resources.stdout}`.json()
  const actual = await $`KUBECONFIG=/dev/null kubectl kustomize ${project} | yq -o=json '.' - | jq -s .`.json()
  expect(actual).toEqual(expected)
})

test("the rendered edge verifies TLS and preserves app, MCP, Files upload and video range requests", async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), "labs-https-"))
  const dir = scratch.path
  const names = (await field('select(.kind == "Certificate") | .spec.dnsNames[]')).split("\n")
  const san = `subjectAltName=${names.map(name => `DNS:${name}`).join(",")}`
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-noenc"]
  const rootCA = join(dir, "root.pem")
  mkdirSync(join(dir, "tls"))
  await $`openssl req -x509 ${key} -subj /CN=TestRoot -days 1 -addext basicConstraints=critical,CA:TRUE -keyout root.key -out root.pem`.cwd(dir).quiet()
  await $`openssl req -new ${key} -subj /CN=TestIssuer -addext basicConstraints=critical,CA:TRUE -keyout issuer.key -out issuer.csr`.cwd(dir).quiet()
  await $`openssl x509 -req -in issuer.csr -CA root.pem -CAkey root.key -days 1 -copy_extensions copy -out issuer.pem`.cwd(dir).quiet()
  await $`openssl req -new ${key} -subj /CN=test -addext ${san} -keyout tls/tls.key -out tls.csr`.cwd(dir).quiet()
  await $`openssl x509 -req -in tls.csr -CA issuer.pem -CAkey issuer.key -days 1 -copy_extensions copy -out tls/tls.crt`.cwd(dir).quiet()

  // This peer observes only transport. Authentication and guest dispatch belong to Labs.
  const view = `/api/files/${crypto.randomUUID()}/view`
  const videoHeaders = {
    "content-type": "video/webm", "accept-ranges": "bytes", "content-range": "bytes 19-22/97", "content-length": "4",
    "cache-control": "no-store", "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin",
    "content-security-policy": "default-src 'none'; media-src 'self'",
  }
  await using peer = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { headers, url, method } = request
      if (url === `http://${domain}/healthz`) return new Response("ok")
      if (!headers.has("authorization")) return new Response(null, { status: 401 })
      if (url === `http://${domain}${view}` && headers.get("range") === "bytes=19-22") {
        return new Response("seek", { status: 206, headers: videoHeaders })
      }
      return Response.json({
        url, method, origin: headers.get("origin"), auth: headers.get("authorization"),
        proto: headers.get("x-forwarded-proto"), client: headers.get("x-forwarded-for"),
        bytes: (await request.arrayBuffer()).byteLength,
      })
    },
  })
  const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const port = socket.port
  const internal = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const mcpPort = internal.port
  internal.stop(true)
  socket.stop(true)
  const conf = await field('select(.kind == "ConfigMap") | .data."nginx.conf"')
  expect(conf.match(/\blisten \S+/g)).toEqual(["listen 8443", "listen 9443", "listen 9443", "listen 8443"])
  await Bun.write(join(dir, "nginx.conf"), conf
    .replaceAll("listen 8443", `listen 127.0.0.1:${port}`)
    .replaceAll("listen 9443", `listen 127.0.0.1:${mcpPort}`)
    .replace("allow 10.42.0.0/16;", "allow 127.0.0.1;")
    .replaceAll("127.0.0.1:8080", `127.0.0.1:${peer.port}`)
    .replaceAll("/tmp/", `${dir}/`).replace("default /tls;", `default ${dir}/tls;`))
  const run = ["nginx", "-p", `${dir}/`, "-e", "stderr", "-c", join(dir, "nginx.conf")]
  await $`${run} -t`.quiet()
  const probe = (await field('select(.kind == "Deployment") | .spec.template.spec.containers[] | select(.name == "https") | .readinessProbe.exec.command[]'))
    .replace(":8443", `:${port}`).split("\n")
  expect(probe).toContain(`${domain}:443:127.0.0.1:${port}`)
  expect(probe).not.toContain("--cacert")
  const nginx = Bun.spawn([...run, "-g", "daemon off;"], { stderr: "inherit" })
  try {
    // Simulate the image trust store, separate from the ACME Secret. A leaf alone must fail.
    const check = () => $`CURL_CA_BUNDLE=${rootCA} ${probe} --retry-connrefused --retry 2`.quiet()
    expect((await check().nothrow()).exitCode).toBe(60)
    await $`cat issuer.pem >> tls/tls.crt`.cwd(dir).quiet()
    expect(await check().text()).toBe("ok")
    expect((await $`${probe}`.quiet().nothrow()).exitCode).toBe(60)
    const curl = ["curl", "-qsS", "--noproxy", "*", "--max-time", "3", "--cacert", rootCA, "--connect-to", `::127.0.0.1:${port}`]
    for (const app of ["notes", "egg-timer"]) {
      const host = `${app}.${domain}`
      const target = `${host}/a%2Fb?search=ice%20cream`
      const reply = await $`${curl} -H 'Authorization: Basic test' -H 'X-Forwarded-For: 192.0.2.1' https://${target}`.json()
      expect(reply).toMatchObject({ url: `http://${target}`, method: "GET", auth: "Basic test", proto: "https", client: "127.0.0.1" })
    }
    const base = `https://${domain}`
    const executor = [...curl.slice(0, -1), `::127.0.0.1:${mcpPort}`]
    for (const path of ["/mcp", "/mcp?test", "/%6dcp", "/other/../mcp"]) {
      expect(await $`${curl} --path-as-is -H 'Authorization: Bearer test' -H 'X-Forwarded-For: 10.42.3.5' -d '{}' -o /dev/null -w '%{http_code}' ${base}${path}`.text()).toBe("403")
    }
    expect(await $`${curl} -H 'Authorization: Basic test' https://notes.${domain}/mcp`.json()).toMatchObject({url: `http://notes.${domain}/mcp`})
    expect(await $`${executor} -H 'Authorization: Bearer test' -o /dev/null -w '%{http_code}' ${base}:9443/api/files`.text()).toBe("404")
    const reply = await $`${executor} -H 'Authorization: Bearer test' -H ${`Origin: ${base}`} -d '{}' ${base}:9443/mcp`.json()
    expect(reply).toMatchObject({ url: `http://${domain}/mcp`, method: "POST", origin: base, auth: "Bearer test", bytes: 2 })
    const content = Buffer.alloc(8 * 1024 * 1024).toString("base64")
    for (const [route, input] of [
      ["deploy", { manifest: { id: "notes" }, files: [{ path: "server.ts", content }] }],
      ["files", { title: "Clip", kind: "video", mediaType: "video/webm", content }],
    ] as const) {
      const upload = Buffer.from(JSON.stringify(input))
      const received = await $`${curl} -f -H 'Authorization: Bearer test' -H 'Content-Type: application/json' --data-binary @- ${base}/api/${route} < ${upload}`.json()
      expect(received).toMatchObject({ url: `http://${domain}/api/${route}`, method: "POST", bytes: upload.length })
    }
    const range = await $`${curl} -i -H 'Authorization: Bearer test' --range 19-22 ${base}${view}`.text()
    const [headers = "", body] = range.split("\r\n\r\n")
    expect(headers).toMatch(/^HTTP\/1\.1 206 /)
    const lines = headers.toLowerCase().split("\r\n")
    for (const [name, value] of Object.entries(videoHeaders)) expect(lines).toContain(`${name}: ${value}`)
    expect(body).toBe("seek")
    expect(await $`${executor} -o /dev/null -w '%{http_code}' ${base}:9443/mcp`.text()).toBe("401")
    expect(await $`${curl} -o /dev/null -w '%{http_code}' -H ${`Host: notes.${domain}`} ${base}/`.text()).toBe("421")
    for (const host of ["outside.invalid", `nested.notes.${domain}`]) {
      expect((await $`${curl} https://${host}/`.quiet().nothrow()).exitCode).toBe(35)
    }
  } finally {
    nginx.kill()
    await nginx.exited
  }
}, 15000)
