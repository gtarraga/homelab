#!/usr/bin/env bash
# Local edits only. The caller reviews and promotes each change through Git.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
jobs=projects/labs-pulls/jobs.yaml
workload=projects/labs/workload.yaml
overlay=projects/labs-synology-iscsi/kustomization.yaml
repo=gtarraga/homelab
head=$(git rev-parse HEAD)

ready() {
  # GitHub returns newest first. Never accept a green result superseded by a failure.
  gh api "repos/$repo/commits/$head/statuses?per_page=100" | jq -e --arg context "flux/$1" '
    map(select(.context == $context))[0] |
      .state == "success" and .creator.login == "gtarraga-labs-flux[bot]"' >/dev/null || {
    echo "No verified flux/$1 success on $head" >&2
    exit 1
  }
}

render() {
  local node nginx python
  nginx=$(awk '$1 == "image:" && /library\/nginx:/ {print $2}' "$workload")
  python=$(awk '$1 == "image:" && /python:/ {print $2}' "$overlay")
  [[ $nginx =~ ^docker\.io/library/nginx:[^[:space:]]+@sha256:[a-f0-9]{64}$ ]] || return 1
  [[ $python =~ ^python:[^[:space:]]+@sha256:[a-f0-9]{64}$ ]] || return 1
  for node in cradle jitte; do
    cat <<EOF
---
apiVersion: batch/v1
kind: Job
metadata:
  name: labs-pull-$node-$attempt
  namespace: labs
spec:
  activeDeadlineSeconds: 240
  backoffLimit: 1
  template:
    spec:
      nodeSelector:
        kubernetes.io/hostname: $node
        kubernetes.io/arch: amd64
        stoneforge.dev.node-restriction.kubernetes.io/labs-worker: "true"
      automountServiceAccountToken: false
      enableServiceLinks: false
      restartPolicy: Never
      imagePullSecrets: [{name: labs-registry}]
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        runAsGroup: 10001
        fsGroup: 10001
        seccompProfile: {type: RuntimeDefault}
      volumes:
        - name: runtime-tmp
          emptyDir: {sizeLimit: 256Mi}
      containers:
        - name: runtime
          image: $image
          imagePullPolicy: Always
          workingDir: /opt/labs
          volumeMounts: [{name: runtime-tmp, mountPath: /tmp}]
EOF
    if [[ $preview == yes ]]; then
      echo '          command: [bun, --no-env-file, /opt/labs/runtime/preview-probe.ts]'
    else
      echo '          command: [bun, --version]'
    fi
    cat <<EOF
          securityContext: &restricted
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: {drop: [ALL]}
        - name: https
          image: $nginx
          imagePullPolicy: Always
          command: [nginx, -v]
          securityContext: *restricted
        - name: isolation
          image: $python
          imagePullPolicy: Always
          command: [python, -V]
          securityContext: *restricted
EOF
  done
}

if [[ ${1:-} == health ]]; then
  ready labs
  echo "Labs ready at $head"
  exit 0
fi
if [[ ! ${2:-} =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo 'Usage: bash scripts/labs-release.sh stage|stage-preview|promote sha256:<digest> OR health' >&2
  exit 2
fi
image=ghcr.io/gtarraga/labs@$2
git diff --exit-code HEAD -- "$jobs" "$workload" "$overlay"
preview=no
case $1 in
  stage|stage-preview)
    if [[ $1 == stage-preview ]]; then preview=yes; fi
    [[ ! -e $jobs ]] || git ls-files --error-unmatch "$jobs" >/dev/null
    attempt=$(openssl rand -hex 8)
    manifest=$(render)
    printf '%s\n' "$manifest" > "$jobs"
    ;;
  promote)
    # Reconstruct both Jobs rather than trusting a green status for an unrelated digest.
    attempt=$(sed -n 's/^  name: labs-pull-cradle-\([0-9a-f]\{16\}\)$/\1/p' "$jobs")
    [[ $attempt =~ ^[0-9a-f]{16}$ ]]
    if grep -Fq '/opt/labs/runtime/preview-probe.ts' "$jobs"; then preview=yes; fi
    manifest=$(render)
    git show "HEAD:$jobs" | diff -u - <(printf '%s\n' "$manifest")
    ready labs-pulls
    sed -i -E "s#^          image: (localhost/labs:git-[0-9a-f]+|ghcr.io/gtarraga/labs@sha256:[0-9a-f]+)\$#          image: $image#" "$workload"
    if ! grep -q 'imagePullSecrets:' "$workload"; then
      sed -i '/^      containers:/i\      imagePullSecrets: [{name: labs-registry}]' "$workload"
    fi
    sed -i 's/imagePullPolicy: Never/imagePullPolicy: IfNotPresent/' "$workload" "$overlay"
    grep -Fxq "          image: $image" "$workload"
    ;;
  *) exit 2 ;;
esac
