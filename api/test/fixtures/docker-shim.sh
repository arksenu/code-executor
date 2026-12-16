#!/bin/bash
# Test stand-in for the docker CLI. It runs the real language entrypoint with
# the sandbox workdir mounted at /work, and lets that entrypoint's stdout and
# stderr travel on this process's stdout and stderr (the pipes the launcher reads).
set -u

root="${CODE_EXECUTOR_ROOT:?CODE_EXECUTOR_ROOT is required}"
pid_dir="${CODE_EXECUTOR_SHIM_PIDS:?CODE_EXECUTOR_SHIM_PIDS is required}"
node_bin="${CODE_EXECUTOR_NODE_BIN:-/exec-daemon/node}"
mkdir -p "$pid_dir"

if [[ "${1:-}" == "kill" || "${1:-}" == "stop" || "${1:-}" == "rm" ]]; then
  name=""
  for arg in "$@"; do
    case "$arg" in
      kill|stop|rm|-f|--force|-s|--signal|TERM|KILL|SIGTERM|SIGKILL) ;;
      *) name="$arg" ;;
    esac
  done
  pid_file="$pid_dir/$name"
  if [[ -n "$name" && -f "$pid_file" ]]; then
    pid="$(cat "$pid_file")"
    kill -TERM "$pid" 2>/dev/null || true
  fi
  exit 0
fi

name=""
mount=""
prev=""
for arg in "$@"; do
  if [[ "$prev" == "--name" ]]; then
    name="$arg"
  elif [[ "$prev" == "--mount" ]]; then
    mount="$arg"
  fi
  prev="$arg"
done

src="${mount#*src=}"
src="${src%%,dst=*}"
if [[ -z "$src" || ! -d "$src" ]]; then
  echo "docker-shim: missing bind mount for /work" >&2
  exit 1
fi

if [[ -f "$src/main.js" ]]; then
  runner="node"
  entry="$root/runners/node/entrypoint.sh"
elif [[ -f "$src/main.py" ]]; then
  runner="python"
  entry="$root/runners/python/entrypoint.sh"
else
  echo "docker-shim: no main.py or main.js in $src" >&2
  exit 1
fi
if [[ ! -f "$entry" ]]; then
  echo "docker-shim: missing entrypoint $entry" >&2
  exit 1
fi

spec="$(cat)"
chroot_dir="$(mktemp -d)"
child=0
out_cat=0
err_cat=0
out_fifo=""
err_fifo=""
cleanup() {
  status=$?
  if [[ "$child" != 0 ]]; then
    kill -TERM "$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  if [[ "$out_cat" != 0 ]]; then
    kill -TERM "$out_cat" 2>/dev/null || true
  fi
  if [[ "$err_cat" != 0 ]]; then
    kill -TERM "$err_cat" 2>/dev/null || true
  fi
  if [[ -n "$out_fifo" ]]; then
    rm -f "$out_fifo"
  fi
  if [[ -n "$err_fifo" ]]; then
    rm -f "$err_fifo"
  fi
  rm -rf "$chroot_dir"
  exit "$status"
}
trap cleanup TERM INT

mkdir -p "$chroot_dir/work" "$chroot_dir/proc" "$chroot_dir/tmp" "$chroot_dir/dev" \
  "$chroot_dir/usr" "$chroot_dir/bin" "$chroot_dir/lib" "$chroot_dir/etc" "$chroot_dir/agent"

export CHROOT_DIR="$chroot_dir" SRC_DIR="$src" ENTRY="$entry" RUNNER="$runner" NODE_BIN="$node_bin"
# Node's spawn uses sockets for stdio, and those cannot be reopened through /proc.
# runc gives the container anonymous pipes (os.Pipe). Put the entrypoint on pipes
# and copy them onto this process's stdout and stderr, which is what the launcher reads.
out_fifo="$(mktemp -u -p "$pid_dir" out.XXXXXX)"
err_fifo="$(mktemp -u -p "$pid_dir" err.XXXXXX)"
mkfifo "$out_fifo" "$err_fifo"
exec 3>&1 4>&2
cat "$out_fifo" >&3 &
out_cat=$!
cat "$err_fifo" >&4 &
err_cat=$!
unshare --user --map-root-user --mount --pid --fork --mount-proc bash -c '
  set -e
  mount --bind /usr "$CHROOT_DIR/usr"
  mount --bind /bin "$CHROOT_DIR/bin"
  mount --bind /lib "$CHROOT_DIR/lib"
  if [[ -d /lib64 ]]; then
    mkdir -p "$CHROOT_DIR/lib64"
    mount --bind /lib64 "$CHROOT_DIR/lib64"
  fi
  if [[ -d /etc ]]; then
    mount --bind /etc "$CHROOT_DIR/etc"
  fi
  mount --bind /agent "$CHROOT_DIR/agent"
  mount --bind "$SRC_DIR" "$CHROOT_DIR/work"
  mount -t proc proc "$CHROOT_DIR/proc"
  if [[ "$RUNNER" == "node" ]]; then
    mkdir -p "$CHROOT_DIR/usr/local"
    mount -t tmpfs tmpfs "$CHROOT_DIR/usr/local"
    mkdir -p "$CHROOT_DIR/usr/local/bin"
    touch "$CHROOT_DIR/usr/local/bin/node"
    mount --bind "$NODE_BIN" "$CHROOT_DIR/usr/local/bin/node"
    exec chroot "$CHROOT_DIR" /usr/local/bin/node "$ENTRY"
  fi
  exec chroot "$CHROOT_DIR" /usr/bin/python3 "$ENTRY"
' >"$out_fifo" 2>"$err_fifo" <<<"$spec" &
child=$!
if [[ -n "$name" ]]; then
  echo "$child" > "$pid_dir/$name"
fi
wait "$child"
status=$?
child=0
wait "$out_cat" || true
wait "$err_cat" || true
rm -f "$out_fifo" "$err_fifo"
rm -rf "$chroot_dir"
exit "$status"
