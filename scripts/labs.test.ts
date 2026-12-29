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

test("the only Labs Flux entry selects Synology, requires its binding and stays suspended", async () => {
  const cluster = await $`KUBECONFIG=/dev/null kubectl kustomize ${root}/clusters/local`.quiet()
  const entries = await $`yq -o=json '.' - < ${cluster.stdout} | jq -s 'map(select(.kind == "Kustomization" and
    (.metadata.name == "labs" or .spec.path == "./projects/labs" or .spec.path == "./projects/labs-synology-iscsi")) |
    {name: .metadata.name, namespace: .metadata.namespace, path: .spec.path, suspend: .spec.suspend, postBuild: .spec.postBuild})'`.json()
  expect(entries).toEqual([{
    name: "labs", namespace: "flux-system", path: synology, suspend: true,
    postBuild: { substituteFrom: [{ kind: "ConfigMap", name: "labs-synology-binding", optional: false }] },
  }])
  expect((await $`yq 'select(.kind == "Kustomization" and .metadata.name == "metallb-config") | .spec.path' - < ${cluster.stdout}`.text()).trim()).toBe("./infrastructure/networking/metallb/config")
  const projects = await $`KUBECONFIG=/dev/null kubectl kustomize ${root}/projects`.quiet()
  expect(await $`yq 'select(.metadata.namespace == "labs" or .metadata.name == "labs" or .spec.claimRef.namespace == "labs") | .kind' - < ${projects.stdout}`.text()).toBe("")
})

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

test("only the two Minis support a manual move without replacing the disk or private IP", async () => {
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
    disk: $r.PersistentVolume.spec.nodeAffinity.required.nodeSelectorTerms,
    pool: $r.Service.metadata.annotations["metallb.io/address-pool"], ip: $r.Service.metadata.annotations["metallb.io/loadBalancerIPs"]
  }' < ${resources.stdout}`.json()
  expect(topology).toEqual({
    pod: minis, disk: minis, pool: "labs-private", ip: "192.168.1.69",
  })
  const metallb = join(root, "infrastructure/networking/metallb")
  const active = await $`KUBECONFIG=/dev/null kubectl kustomize ${metallb}/config | yq -o=json '.' - | jq -s '
    map(if .kind == "IPAddressPool" and .metadata.name == "home-lan" then .spec.addresses[1] = "192.168.1.56-192.168.1.68" else . end)'`.json()
  const candidate = await $`KUBECONFIG=/dev/null kubectl kustomize ${metallb}/labs | yq -o=json '.' - | jq -s '{
    other: map(select(.metadata.name != "labs-private")),
    labs: map(select(.metadata.name == "labs-private") | {kind, namespace: .metadata.namespace, spec})
  }'`.json()
  expect(candidate).toEqual({other: active, labs: [
    {kind: "IPAddressPool", namespace: "metallb-system", spec: {
      addresses: ["192.168.1.69/32"], autoAssign: false, serviceAllocation: {namespaces: ["labs"]},
    }},
    {kind: "L2Advertisement", namespace: "metallb-system", spec: {ipAddressPools: ["labs-private"], nodeSelectors: minis}},
  ]})
})

test("manifests restrict ingress to private HTTPS and deny all egress", async () => {
  await $`jq -es '
    def of($kind): map(select(.kind == $kind));
    (of("Service")[0].spec.loadBalancerSourceRanges) as $ranges |
    ($ranges == ["192.168.1.0/24", "100.64.0.0/10"]) and (of("Service") | length == 1) and
    (of("Service")[0].spec | .type == "LoadBalancer" and .allocateLoadBalancerNodePorts == false and .externalTrafficPolicy == "Local" and
      .ports == [{name:"https",port:443,protocol:"TCP",targetPort:"https"}]) and
    (all(.[]; (.kind | test("Ingress|Route|^Secret$") | not) and
      (.metadata.annotations["external-dns.public/enabled"] == null))) and
    (of("NetworkPolicy") | any(.[]; .spec.podSelector == {} and .spec.policyTypes == ["Ingress", "Egress"]) and
      all(.[]; (.spec.egress // []) == []) and
      [.[] | .spec.ingress[]?] == [{from: ($ranges | map({ipBlock:{cidr:.}})), ports:[{port:8443,protocol:"TCP"}]}]) and
    (of("Deployment")[0].spec.template.spec | (.hostNetwork != true) and .automountServiceAccountToken == false and
      all(.containers[]; .imagePullPolicy == "Never" and .securityContext.readOnlyRootFilesystem == true) and
      all(.volumes[]; has("configMap") or has("secret") or has("emptyDir") or .persistentVolumeClaim.claimName == "labs-data-synology"))
  ' < ${resources.stdout}`.quiet()
})

test("only the base and wildcard names use the dedicated Let's Encrypt DNS-01 issuer", async () => {
  const dnsNames = [domain, `*.${domain}`]
  const issuers = await $`jq -s '[.[] | select(.kind == "Issuer" or .kind == "ClusterIssuer") |
    {kind, name: .metadata.name, namespace: .metadata.namespace, spec}]' < ${resources.stdout}`.json()
  expect(issuers).toEqual([{
    kind: "Issuer", name: "labs-acme", namespace: "labs",
    spec: { acme: {
      server: "https://acme-v02.api.letsencrypt.org/directory",
      privateKeySecretRef: { name: "labs-acme-account" },
      solvers: [{ selector: { dnsNames }, dns01: { cloudflare: {
        apiTokenSecretRef: { name: "labs-cloudflare-dns01", key: "api-token" },
      } } }],
    } },
  }])
  const certificate = await $`yq -o=json 'select(.kind == "Certificate")' - < ${bundle.stdout}`.json()
  expect(certificate).toMatchObject({
    metadata: { namespace: "labs" },
    spec: {
      issuerRef: { kind: "Issuer", name: "labs-acme" }, secretName: "labs-tls", dnsNames,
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
      LABS_ROOT: "/data/labs", LABS_TOKEN_FILE: "/run/labs/auth/token" },
    secrets: ["labs-auth", "labs-tls"],
    mounts: [["https", "labs-tls", "/tls", true], ["runtime", "labs-auth", "/run/labs/auth", true]],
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
  socket.stop(true)
  const conf = await field('select(.kind == "ConfigMap") | .data."nginx.conf"')
  expect(conf.match(/\blisten \S+/g)).toEqual(["listen 8443", "listen 8443"])
  await Bun.write(join(dir, "nginx.conf"), conf
    .replaceAll("listen 8443", `listen 127.0.0.1:${port}`)
    .replace("127.0.0.1:8080", `127.0.0.1:${peer.port}`)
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
    const reply = await $`${curl} -H 'Authorization: Bearer test' -H ${`Origin: ${base}`} -d '{}' ${base}/mcp`.json()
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
    expect(await $`${curl} -o /dev/null -w '%{http_code}' ${base}/mcp`.text()).toBe("401")
    expect(await $`${curl} -o /dev/null -w '%{http_code}' -H ${`Host: notes.${domain}`} ${base}/`.text()).toBe("421")
    for (const host of ["outside.invalid", `nested.notes.${domain}`]) {
      expect((await $`${curl} https://${host}/`.quiet().nothrow()).exitCode).toBe(35)
    }
  } finally {
    nginx.kill()
    await nginx.exited
  }
}, 15000)

test("staging DNS is additive, encrypted and repeatable without any homelab keys", async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), "labs-dns-"))
  const dir = scratch.path
  const adguard = join(dir, "infrastructure/networking/adguard")
  mkdirSync(adguard, { recursive: true })
  await $`mkdir ${dir}/scripts ${dir}/projects && cp ${root}/scripts/stage-labs-dns.sh ${dir}/scripts/ && cp -R ${project} ${dir}/projects/`.quiet()
  const age = join(dir, "age.key")
  await $`age-keygen -o ${age}`.quiet()
  const recipient = (await $`age-keygen -y ${age}`.text()).trim()
  await Bun.write(join(dir, ".sops.yaml"), `creation_rules:\n  - age: ${recipient}\n    encrypted_regex: '^stringData$'\n`)
  const secret = join(adguard, "adguard-config.sops.yaml")
  const deployment = join(adguard, "deployment.yaml")
  const existing = { domain: "other.invalid", answer: "192.0.2.1", enabled: true }
  const config = { filtering: { rewrites_enabled: true, rewrites: [existing] } }
  const seed = Bun.YAML.stringify({ stringData: { "AdGuardHome.yaml": Bun.YAML.stringify(config) } })
  await $`sops encrypt --filename-override seed.yaml --output ${secret} < ${Buffer.from(seed)}`.cwd(dir).quiet()
  await Bun.write(deployment, `adguard-config-sha256: ${"0".repeat(64)}\n`)
  const stage = () => $`SOPS_AGE_KEY_FILE=${age} ${dir}/scripts/stage-labs-dns.sh`.cwd(dir).quiet()
  const original = await Bun.file(secret).text()
  expect((await stage().nothrow()).exitCode).not.toBe(0)
  expect(await Bun.file(secret).text()).toBe(original)
  const digest = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex")
  await Bun.write(deployment, `adguard-config-sha256: ${digest(original)}\n`)
  await stage()
  const ciphertext = await Bun.file(secret).text()
  expect(ciphertext).not.toContain(domain)
  expect(await Bun.file(deployment).text()).toContain(digest(ciphertext))
  const value = await $`SOPS_AGE_KEY_FILE=${age} sops decrypt --extract '["stringData"]["AdGuardHome.yaml"]' ${secret}`.text()
  const address = await field('select(.kind == "Service") | .metadata.annotations."metallb.io/loadBalancerIPs"')
  expect(Bun.YAML.parse(value)).toEqual({ filtering: { rewrites_enabled: true, rewrites: [
    { domain, answer: address, enabled: true }, { domain: `*.${domain}`, answer: address, enabled: true }, existing,
  ] } })
  await stage()
  expect(await Bun.file(secret).text()).toBe(ciphertext)
  const network = join(dir, "projects/labs/network.yaml")
  await Bun.write(network, (await Bun.file(network).text()).replace(address, "192.168.1.68"))
  const conflict = await stage().nothrow()
  expect(conflict.exitCode).not.toBe(0)
  expect(conflict.stderr.toString()).toContain("Conflicting Labs DNS rewrites")
  expect(await Bun.file(secret).text()).toBe(ciphertext)
})
