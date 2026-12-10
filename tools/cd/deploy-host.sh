#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
[[ $EUID -eq 0 ]] || { echo 'Run as root'; exit 1; }
source /etc/camerai/deploy.conf
: "${APP_ENV:?}" "${AWS_REGION:?}" "${RELEASE_BUCKET:?}" "${BACKUP_BUCKET:?}" "${ECR_REGISTRY:?}"
export AWS_DEFAULT_REGION="$AWS_REGION"
export AWS_PAGER=''
release=${1:?release ID required}
mode=${2:-apply}
[[ $release =~ ^[0-9a-f]{40}-[0-9]+-[0-9]+$ ]] || exit 2
[[ $mode == apply || $mode == rollback ]] || exit 2
[[ $APP_ENV == staging || $APP_ENV == production ]] || exit 2
exec 9>/opt/camerai/deploy.lock
flock -n 9 || { echo 'Another deploy is running'; exit 3; }
root=/opt/camerai
candidate="$root/releases/$release"
previous=$(readlink -f "$root/current" || true)
retain_releases=${RETAIN_RELEASES:-5}
retain_backups=${RETAIN_BACKUPS:-5}
min_free_disk_kb=${MIN_FREE_DISK_KB:-5242880}

dc() {
  local directory=$1
  shift
  APP_ENV="$APP_ENV" RUNTIME_ENV_FILE="$directory/runtime.env" \
    docker compose --project-name "camerai-$APP_ENV" \
    --env-file "$directory/runtime.env" --env-file "$directory/release.env" \
    -f "$directory/deploy/compose.yml" "$@"
}

prune_incomplete_releases() {
  local current_dir
  current_dir=$(readlink -f "$root/current" || true)
  local dir
  while IFS= read -r dir; do
    dir=${dir%/}
    [[ -n $dir ]] || continue
    if [[ $dir == "$candidate" || $dir == "$current_dir" || $dir == "$previous" ]]; then
      continue
    fi
    if [[ ! -f $dir/succeeded ]]; then
      rm -rf -- "$dir"
    fi
  done < <(ls -1dt "$root/releases"/*/ 2>/dev/null || true)
}

prune_releases() {
  local current_dir
  current_dir=$(readlink -f "$root/current" || true)
  local kept=0
  local dir
  while IFS= read -r dir; do
    dir=${dir%/}
    [[ -n $dir ]] || continue
    if [[ $dir == "$candidate" || $dir == "$current_dir" ]]; then
      continue
    fi
    if [[ ! -f $dir/succeeded ]]; then
      rm -rf -- "$dir"
      continue
    fi
    kept=$((kept + 1))
    if (( kept >= retain_releases )); then
      rm -rf -- "$dir"
    fi
  done < <(ls -1dt "$root/releases"/*/ 2>/dev/null || true)
}

prune_backups() {
  local kept=0
  local dump
  while IFS= read -r dump; do
    [[ -n $dump ]] || continue
    kept=$((kept + 1))
    if (( kept > retain_backups )); then
      rm -f -- "$dump"
    fi
  done < <(ls -1t "$root/backups/"*.dump 2>/dev/null || true)
}

prune_docker_images() {
  local docker_dir=/var/lib/docker
  [[ -d $docker_dir ]] || docker_dir=$root
  docker image prune -f >/dev/null 2>&1 || true
  docker image prune -a -f --filter "until=24h" >/dev/null 2>&1 || true
  local avail_kb
  avail_kb=$(df -Pk "$docker_dir" | awk 'NR==2 {print $4}')
  if [[ $avail_kb =~ ^[0-9]+$ ]] && (( avail_kb < min_free_disk_kb )); then
    echo "Low disk space (${avail_kb} KiB free); pruning all unused Docker images"
    docker image prune -a -f >/dev/null 2>&1 || true
  fi
}

smoke() {
  local directory=$1
  dc "$directory" exec -T web node --input-type=module -e '
    const r = await fetch("http://orchestrator:3001/api/v1/health");
    if (!r.ok || (await r.json()).version !== process.argv[1]) process.exit(1);
  ' "$(basename "$directory")"
  dc "$directory" exec -T web node --input-type=module -e '
    const r = await fetch("http://orchestrator:3001/api/v1/auth/config");
    if (!r.ok || !["jwt", "cognito"].includes((await r.json()).provider)) process.exit(1);
  '
  local internal_token
  internal_token=$(awk -F= '/^INTERNAL_SERVICE_TOKEN=/{sub(/^[^=]*=/, ""); gsub(/^[[:space:]"\x27]+|[[:space:]"\x27\r]+$/, ""); print; exit}' "$directory/runtime.env")
  if [[ -n $internal_token ]]; then
    dc "$directory" exec -T -e SMOKE_INTERNAL_TOKEN="$internal_token" web node --input-type=module -e '
      const r = await fetch("http://orchestrator:3001/api/v1/internal/smoke", {
        headers: { "x-internal-token": process.env.SMOKE_INTERNAL_TOKEN ?? "" },
      });
      if (r.status === 404) {
        console.log("Internal smoke endpoint absent in release; skipping");
        process.exit(0);
      }
      const body = await r.json();
      console.log("Internal smoke:", JSON.stringify({ status: body.status, checks: body.checks }));
      if (!r.ok || body.status !== "ok") process.exit(1);
    '
  fi
}

if [[ $mode == apply ]]; then
  if [[ -e $candidate ]]; then
    if [[ -f $candidate/succeeded || $candidate == "$previous" ]]; then
      echo 'Release already succeeded; refusing to re-apply'; exit 4
    fi
    echo "Cleaning incomplete prior attempt: $candidate"
    rm -rf -- "$candidate"
  fi
  install -d -m 700 "$candidate"
  aws s3 cp "s3://$RELEASE_BUCKET/releases/$release/bundle.tgz" "$candidate/bundle.tgz"
  aws s3 cp "s3://$RELEASE_BUCKET/releases/$release/bundle.sha256" "$candidate/bundle.sha256"
  (cd "$candidate" && sha256sum -c bundle.sha256 && tar -xzf bundle.tgz)
  aws ssm get-parameter --name "/camerai/$APP_ENV/runtime-env" --with-decryption \
    --query Parameter.Value --output text > "$candidate/runtime.env"
  chmod 600 "$candidate/runtime.env"
else
  [[ -f $candidate/succeeded && -f $candidate/runtime.env ]] || {
    echo 'Rollback target must be a previously successful retained release'; exit 4;
  }
fi

prune_incomplete_releases
prune_docker_images

aws ecr get-login-password --region "$AWS_REGION" | \
  docker login --username AWS --password-stdin "$ECR_REGISTRY"
dc "$candidate" config --quiet
dc "$candidate" pull orchestrator web

if [[ $mode == apply ]]; then
  if [[ ! -f $root/bootstrapped ]]; then
    dc "$candidate" up -d --wait --wait-timeout 180 postgres redis caddy
    touch "$root/bootstrapped"
  fi
  dc "$candidate" exec -T postgres sh -c \
    'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' \
    > "$root/backups/$release.dump"
  aws s3 cp "$root/backups/$release.dump" \
    "s3://$BACKUP_BUCKET/$APP_ENV/$release.dump"
  dc "$candidate" run --rm --no-deps migrate
fi

if dc "$candidate" up -d --no-deps --wait --wait-timeout 240 orchestrator web caddy \
  && smoke "$candidate"; then
  ln -sfn "$candidate" "$root/current"
  touch "$candidate/succeeded"
  prune_releases
  prune_backups
  prune_docker_images
  echo "SUCCESS $APP_ENV $release ($mode)"
else
  echo "FAILED $APP_ENV $release ($mode)"
  if [[ $mode == apply && -n $previous && -f $previous/succeeded ]]; then
    echo 'Restoring previous application release; database is unchanged'
    dc "$previous" up -d --no-deps --wait --wait-timeout 240 orchestrator web caddy
    smoke "$previous"
  fi
  exit 1
fi
