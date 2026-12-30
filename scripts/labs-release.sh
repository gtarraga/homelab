#!/usr/bin/env bash
# Only rollout and deploy push. Stage and promote prepare local changes for review.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
jobs=projects/labs-pulls/jobs.yaml
workload=projects/labs/workload.yaml
overlay=projects/labs-synology-iscsi/kustomization.yaml
repo=gtarraga/homelab
head=$(git rev-parse HEAD)

ready() {
  # GitHub returns newest first. Never accept a green result superseded by a failure.
  local state deadline=$((SECONDS + 960))
  while :; do
    state=$(gh api "repos/$repo/commits/$head/statuses?per_page=100" | jq -er --arg context "flux/$1" '
      map(select(.context == $context))[0] |
      if . == null then "pending" elif .creator.login == "gtarraga-labs-flux[bot]" then .state else "untrusted" end')
    if [[ $state == success ]]; then return 0; fi
    if [[ $state != pending || ${2:-} != wait || $SECONDS -ge $deadline ]]; then
      echo "No verified flux/$1 success on $head: $state" >&2
      exit 1
    fi
    sleep 20
  done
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
  echo 'Usage: bash scripts/labs-release.sh stage|stage-preview|promote|deploy sha256:<digest> OR rollout sha256:<digest> <revision> OR health' >&2
  exit 2
fi
image=ghcr.io/gtarraga/labs@$2
git diff --exit-code HEAD -- "$jobs" "$workload" "$overlay"
preview=no
case $1 in
  rollout)
    [[ ${3:-} =~ ^[0-9a-f]{40}$ ]]
    git diff --exit-code HEAD --
    git fetch --quiet origin refs/heads/main
    [[ $(git rev-parse FETCH_HEAD) == "$head" ]] || { echo 'Homelab main moved before staging' >&2; exit 1; }
    if ! grep -Fxq "          image: $image" "$workload"; then
      bash scripts/labs-release.sh stage-preview "$2"
      git commit -m "Stage Labs $3 on both Minis" -- "$jobs"
      head=$(git rev-parse HEAD)
      git push origin "$head:refs/heads/main"
      ready labs-pulls wait
      bash scripts/labs-release.sh promote "$2"
      git commit -m "Deploy Labs $3" -- "$workload"
      bash scripts/labs-release.sh deploy "$2"
      head=$(git rev-parse HEAD)
    fi
    ready labs wait
    echo "Labs $3 ready at $head ($image)"
    ;;
  deploy)
    # Reproduce the reviewed commit from current main, never from the candidate's scripts.
    git fetch --quiet origin refs/heads/main
    base=$(git rev-parse FETCH_HEAD)
    if [[ $(git show -s --format=%P "$head") != "$base" || $(git diff --name-only "$base" "$head") != "$workload" ]]; then
      echo 'Expected one isolated Labs image commit on current origin/main. Recheck staging before retrying.' >&2
      exit 1
    fi
    scratch=$(mktemp -d)
    git worktree add --quiet --detach "$scratch" "$base"
    trap 'git worktree remove --force "$scratch"' EXIT
    (
      cd "$scratch"
      export KUBECONFIG=/dev/null
      bash scripts/labs-release.sh promote "$2"
      git diff --exit-code "$head" --
      kubectl kustomize projects/labs-synology-iscsi | yq -o=json 'select(.kind == "Deployment")' |
        jq -se --arg image "$image" '[.[].spec.template.spec.containers[] | select(.name == "runtime").image] == [$image]' >/dev/null
      bun --no-env-file test scripts/labs.test.ts
    )
    # Pin the verified commit. A concurrent update must reject the push, not trigger a rebase.
    git push origin "$head:refs/heads/main"
    ;;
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
