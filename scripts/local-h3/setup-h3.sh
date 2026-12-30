#!/usr/bin/env bash
# OpenTV Local MiniMax H3 Setup Script (macOS & Linux)
#
# Idempotently installs or reuses a local MiniMax H3 video runtime
# (FreeVideo, ComfyUI, or h3.c) and auto-registers it in OpenTV's config.
#
# Upstream license notes:
# - FlashML-org/FreeVideo: Apache-2.0 (https://github.com/FlashML-org/FreeVideo)
# - MiniMax-H3 weights: subject to upstream MiniMax model license
# - antirez/h3.c: open-source C inference engine (https://github.com/antirez/h3.c)
# - nihui/h3-ncnn-vulkan: Apache-2.0 Vulkan ncnn engine (https://github.com/nihui/h3-ncnn-vulkan)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIRROR="default"
ENGINE="auto"
INSTALL_DIR="${HOME}/.opentv/local-h3"
PORT="8188"
OFFLINE_DIR=""
BUILD_ONLY=0
H3C_REV=8974cc055ea9c02fcd14cc27dfda3e1027c05153

usage() {
  cat <<'EOF'
Usage: bash scripts/local-h3/setup-h3.sh [options]

Options:
  --mirror <default|cn>        Use hf-mirror.com + domestic download hints when set to cn
  --engine <auto|freevideo|h3c|h3-ncnn|comfyui>
                               Target local inference engine (default: auto)
  --dir, --install-dir <path>  Install directory (default: ~/.opentv/local-h3)
  --build-only                 Compile h3.c without downloading weights or registering
  --port <port>                HTTP port for FreeVideo / ComfyUI (default: 8188)
  --offline-dir <path>         Path to pre-downloaded MiniMax H3 weights directory
  -h, --help                   Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mirror)
      MIRROR="${2:-default}"
      shift 2
      ;;
    --engine)
      ENGINE="${2:-auto}"
      shift 2
      ;;
    --dir|--install-dir)
      INSTALL_DIR="${2:-$INSTALL_DIR}"
      shift 2
      ;;
    --build-only)
      BUILD_ONLY=1
      shift
      ;;
    --port)
      PORT="${2:-8188}"
      shift 2
      ;;
    --offline-dir)
      OFFLINE_DIR="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[setup-h3] Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

log() {
  printf '[setup-h3] %s\n' "$*"
}

if [[ "$MIRROR" == "cn" ]]; then
  export HF_ENDPOINT="https://hf-mirror.com"
  log "Domestic mirror enabled: HF_ENDPOINT=${HF_ENDPOINT}"
  log "Tip (CN): FreeVideo also supports ModelScope (https://modelscope.cn) and Quark offline weight packs via --offline-dir <path>."
fi

mkdir -p "$INSTALL_DIR"

# 1. Run doctor-h3.mjs first to inspect hardware and existing services
if ! command -v node >/dev/null 2>&1; then
  echo "[setup-h3] Source setup requires Node.js v22.19+. Please install Node.js and retry." >&2
  exit 1
fi

DISPLAY_NAME="$(node -p 'require(process.argv[1]).brand.displayName' "$SCRIPT_DIR/../../shared/brand.json")"
DOCTOR_JSON="$(node "$SCRIPT_DIR/doctor-h3.mjs" --json --port "$PORT" --install-dir "$INSTALL_DIR")"
node "$SCRIPT_DIR/doctor-h3.mjs" --port "$PORT" --install-dir "$INSTALL_DIR"

# Parse key fields from doctor JSON via Node stdlib
read_doctor_field() {
  node -e 'const d = JSON.parse(process.argv[1]);
    d.h3c = d.services.find(s => s.engine === "h3c");
    d.h3ncnn = d.services.find(s => s.engine === "h3-ncnn");
    const value = process.argv[2].split(".").reduce((obj, key) => obj?.[key], d);
    process.stdout.write(String(value ?? ""));' "$DOCTOR_JSON" "$1"
}

ACTIVE_ENDPOINT="$(read_doctor_field "activeEndpoint")"
ACTIVE_ENGINE="$(read_doctor_field "activeEngine")"
RECOMMENDED_ENGINE="$(read_doctor_field "recommendedEngine")"
PLATFORM="$(uname -s)"
ARCH="$(uname -m)"

# 2. Reuse already-running local service immediately without redundant downloads
if [[ "$BUILD_ONLY" == 1 ]]; then
  ENGINE=h3c
elif [[ -n "$ACTIVE_ENDPOINT" && -n "$ACTIVE_ENGINE" && -z "$OFFLINE_DIR" ]]; then
  if [[ "$ENGINE" == "auto" || "$ENGINE" == "$ACTIVE_ENGINE" ]]; then
    log "Detected running ${ACTIVE_ENGINE} service at ${ACTIVE_ENDPOINT} — reusing without re-downloading."
    if [[ "$ACTIVE_ENGINE" == "h3c" ]]; then
      H3C_BIN="$(node -e 'const d = JSON.parse(process.argv[1]); const s = d.services.find(x => x.engine === "h3c"); if (s?.binaryPath) process.stdout.write(s.binaryPath);' "$DOCTOR_JSON")"
      H3C_MODEL_DIR="${ACTIVE_ENDPOINT#h3c://}"
      "$H3C_BIN" --info -d "$H3C_MODEL_DIR"
      node "$SCRIPT_DIR/register-h3.mjs" \
        --base-url "$ACTIVE_ENDPOINT" \
        --engine h3c \
        --h3c-bin "$H3C_BIN" \
        --h3c-model-dir "$H3C_MODEL_DIR"
    elif [[ "$ACTIVE_ENGINE" == "h3-ncnn" ]]; then
      H3NCNN_BIN="$(node -e 'const d = JSON.parse(process.argv[1]); const s = d.services.find(x => x.engine === "h3-ncnn"); if (s?.binaryPath) process.stdout.write(s.binaryPath);' "$DOCTOR_JSON")"
      H3NCNN_MODEL_DIR="${ACTIVE_ENDPOINT#h3ncnn://}"
      node "$SCRIPT_DIR/register-h3.mjs" \
        --base-url "$ACTIVE_ENDPOINT" \
        --engine h3-ncnn \
        --h3ncnn-bin "$H3NCNN_BIN" \
        --h3ncnn-model-dir "$H3NCNN_MODEL_DIR"
    else
      node "$SCRIPT_DIR/register-h3.mjs" \
        --base-url "$ACTIVE_ENDPOINT" \
        --engine "$ACTIVE_ENGINE"
    fi
    log "${DISPLAY_NAME} is now connected to your running local MiniMax H3 service!"
    exit 0
  fi
fi

# 3. Resolve target engine
if [[ "$ENGINE" == "auto" ]]; then
  if [[ "$RECOMMENDED_ENGINE" == "h3c" || "$RECOMMENDED_ENGINE" == "h3-ncnn" || "$RECOMMENDED_ENGINE" == "comfyui" || "$RECOMMENDED_ENGINE" == "freevideo" ]]; then
    ENGINE="$RECOMMENDED_ENGINE"
  else
    ENGINE="freevideo"
  fi
fi

log "Selected local engine: ${ENGINE} (platform: ${PLATFORM}/${ARCH}, dir: ${INSTALL_DIR})"

# 4A. ComfyUI reuse path
if [[ "$ENGINE" == "comfyui" ]]; then
  log "Configuring ${DISPLAY_NAME} to connect to ComfyUI at http://127.0.0.1:${PORT}."
  log "Make sure your ComfyUI instance has MiniMax H3 nodes installed and is started on port ${PORT}."
  node "$SCRIPT_DIR/register-h3.mjs" --base-url "http://127.0.0.1:${PORT}" --engine comfyui
  log "Done! Start ComfyUI (or run: bash scripts/local-h3/start-h3.sh --engine comfyui)."
  exit 0
fi

# 4B. h3.c pure-C engine (Apple Silicon & Linux)
if [[ "$ENGINE" == "h3c" ]]; then
  H3C_DIR="${INSTALL_DIR}/h3.c"
  MODEL_DIR="${INSTALL_DIR}/models/MiniMax-H3"

  if [[ "$BUILD_ONLY" == 0 ]]; then
    if [[ -z "$OFFLINE_DIR" && "$(read_doctor_field h3c.lowDisk)" == true ]]; then
      log "磁盘空间不足：可用 $(read_doctor_field hardware.freeDiskGb) GB，已缓存 $(read_doctor_field h3c.cachedGb) GB。FL2VA 权重约 135 GB，请预留 140 GB（含缓存）后重试。"
      log '已有完整权重？请替换外接盘名称后执行：bash scripts/local-h3/setup-h3.sh --engine h3c --offline-dir "/Volumes/SSD/MiniMax-H3"'
      exit 20
    fi
  fi

  if [[ "$PLATFORM" == Darwin ]] && { ! clang -x objective-c -fobjc-arc -fsyntax-only "$SCRIPT_DIR/h3-compat.h" ||
      [[ "$(sw_vers -productVersion | cut -d. -f1)" -lt 15 ]]; }; then
    log "无法使用 Metal SDK。需要 macOS 15 或更新系统及对应 SDK，请更新 Xcode Command Line Tools，检查 xcode-select -p 后重试。"
    exit 21
  fi

  log "Preparing antirez/h3.c at ${H3C_REV}..."
  if [[ ! -d "$H3C_DIR/.git" ]]; then
    mkdir -p "$H3C_DIR"
    git -C "$H3C_DIR" init -q
  fi
  if git -C "$H3C_DIR" rev-parse --verify -q HEAD >/dev/null && ! git -C "$H3C_DIR" diff --quiet HEAD --; then
    log "h3.c 源码有本地改动，请备份并移走 ${H3C_DIR} 后重试。"
    exit 1
  fi
  if ! git -C "$H3C_DIR" cat-file -e "${H3C_REV}^{commit}" 2>/dev/null; then
    git -C "$H3C_DIR" fetch --depth 1 https://github.com/antirez/h3.c.git "$H3C_REV"
  fi
  git -C "$H3C_DIR" checkout --detach "$H3C_REV"

  H3C_BIN="${H3C_DIR}/h3"
  log "Compiling h3.c..."
  if ! CPATH="$SCRIPT_DIR${CPATH:+:$CPATH}" make -B -C "$H3C_DIR" -j2 h3 \
      'OBJCFLAGS=$(CFLAGS) -fobjc-arc -include h3-compat.h' || ! "$H3C_BIN" --help >/dev/null 2>&1; then
    log "h3.c 编译或启动检查失败。请检查上方日志，并更新 Xcode Command Line Tools 后重试。"
    exit 22
  fi
  log "Compiled h3.c successfully: ${H3C_BIN}"

  if [[ "$BUILD_ONLY" == 1 ]]; then
    exit 0
  fi
  MODEL_DIR="$(node "$SCRIPT_DIR/prepare-weights.ts" "$INSTALL_DIR" "$MIRROR" "$OFFLINE_DIR")"
  "$H3C_BIN" --info -d "$MODEL_DIR"
  node "$SCRIPT_DIR/register-h3.mjs" \
    --base-url "h3c://${MODEL_DIR}" \
    --engine h3c \
    --h3c-bin "$H3C_BIN" \
    --h3c-model-dir "$MODEL_DIR"

  log "h3.c setup complete and registered in ${DISPLAY_NAME}!"
  exit 0
fi

# 4B2. nihui/h3-ncnn-vulkan portable Vulkan engine (low-VRAM 4GB RAM + 6GB VRAM BF16, zero CUDA/Python)
if [[ "$ENGINE" == "h3-ncnn" ]]; then
  H3NCNN_DIR="${INSTALL_DIR}/h3-ncnn"
  H3NCNN_BIN="${H3NCNN_DIR}/h3-ncnn-vulkan"
  MODEL_PARENT="${INSTALL_DIR}/models/h3-ncnn"
  MODEL_DIR="${MODEL_PARENT}/h3"

  if [[ -n "$OFFLINE_DIR" ]]; then
    if [[ -d "${OFFLINE_DIR}/h3" ]]; then
      MODEL_DIR="${OFFLINE_DIR}/h3"
    else
      MODEL_DIR="${OFFLINE_DIR}"
    fi
  elif [[ "$BUILD_ONLY" == 0 && "$(read_doctor_field h3ncnn.lowDisk)" == true ]]; then
    log "磁盘空间不足：可用 $(read_doctor_field hardware.freeDiskGb) GB，已缓存 $(read_doctor_field h3ncnn.cachedGb) GB。h3-ncnn-vulkan T2VA+FL2VA 权重约 131 GB，请预留 140 GB 后重试。"
    log '已有权重目录？可执行：bash scripts/local-h3/setup-h3.sh --engine h3-ncnn --offline-dir "/path/to/models/h3"'
    exit 20
  fi

  mkdir -p "$H3NCNN_DIR"
  if [[ ! -x "$H3NCNN_BIN" ]]; then
    RELEASE_META="$(node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const [manifestPath, platform, arch] = process.argv.slice(1);
      const osKey =
        platform === "Darwin"
          ? "darwin"
          : platform === "Linux" && arch === "x86_64"
            ? "linux"
            : null;
      if (!osKey) {
        console.error(`Unsupported platform/arch: ${platform}/${arch}`);
        process.exit(1);
      }
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const release = manifest && typeof manifest === "object" ? manifest.release : null;
      const entry = release && typeof release === "object" ? release[osKey] : null;
      const version = release && typeof release.version === "string" ? release.version : "";
      const noControl = (value) =>
        typeof value === "string" && value.length > 0 && !/[\r\n\0]/.test(value);
      if (!entry || typeof entry !== "object") {
        console.error(`Missing release metadata for ${osKey}`);
        process.exit(1);
      }
      if (!noControl(version)) {
        console.error("Missing or invalid release.version");
        process.exit(1);
      }
      if (!noControl(entry.url) || !entry.url.startsWith("https://") || /\s/.test(entry.url)) {
        console.error("Invalid release URL; expected https:// URL");
        process.exit(1);
      }
      let parsedUrl;
      try {
        parsedUrl = new URL(entry.url);
      } catch {
        console.error("Malformed release URL");
        process.exit(1);
      }
      if (parsedUrl.protocol !== "https:") {
        console.error("Release URL must use https://");
        process.exit(1);
      }
      if (typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size <= 0) {
        console.error("Invalid release archive size");
        process.exit(1);
      }
      if (typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
        console.error("Invalid release SHA-256 digest");
        process.exit(1);
      }
      if (!noControl(entry.binary) || entry.binary.includes("\\") || path.posix.isAbsolute(entry.binary)) {
        console.error("Invalid release binary path");
        process.exit(1);
      }
      const segments = entry.binary.split("/");
      if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
        console.error("Unsafe release binary path segments");
        process.exit(1);
      }
      process.stdout.write([version, entry.url, String(entry.size), entry.sha256, entry.binary].join("\n") + "\n");
    ' "$SCRIPT_DIR/h3-ncnn.json" "$PLATFORM" "$ARCH")" || {
      log "No verified prebuilt h3-ncnn-vulkan release archive for ${PLATFORM}/${ARCH}. Build from https://github.com/nihui/h3-ncnn-vulkan or place h3-ncnn-vulkan in ${H3NCNN_DIR}."
      exit 23
    }
    {
      IFS= read -r H3_NCNN_VER
      IFS= read -r ZIP_URL
      IFS= read -r ZIP_SIZE
      IFS= read -r ZIP_SHA256
      IFS= read -r ZIP_BINARY
    } <<< "$RELEASE_META"
    if [[ -z "$H3_NCNN_VER" || -z "$ZIP_URL" || -z "$ZIP_SIZE" || -z "$ZIP_SHA256" || -z "$ZIP_BINARY" ]]; then
      log "Incomplete release metadata for h3-ncnn-vulkan (${PLATFORM}/${ARCH})."
      exit 23
    fi

    STAGE_DIR="$(mktemp -d)"
    BIN_TMP=""
    cleanup_h3_ncnn_stage() {
      if [[ -n "${BIN_TMP:-}" && -e "${BIN_TMP}" ]]; then
        rm -f "$BIN_TMP"
      fi
      if [[ -n "${STAGE_DIR:-}" && -d "${STAGE_DIR}" ]]; then
        rm -rf "$STAGE_DIR"
      fi
    }
    trap cleanup_h3_ncnn_stage EXIT
    trap 'cleanup_h3_ncnn_stage; exit 130' INT
    trap 'cleanup_h3_ncnn_stage; exit 143' TERM

    ZIP_TMP="${STAGE_DIR}/archive.zip"
    UNPACK_DIR="${STAGE_DIR}/unpacked"
    log "Downloading portable h3-ncnn-vulkan (${H3_NCNN_VER}) from ${ZIP_URL}..."
    curl -fL --proto =https --proto-redir =https --retry 3 -o "$ZIP_TMP" "$ZIP_URL"

    if ! node -e '
      const fs = require("node:fs");
      const crypto = require("node:crypto");
      const [file, expectedSizeRaw, expectedSha] = process.argv.slice(1);
      const expectedSize = Number(expectedSizeRaw);
      if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
        console.error("Invalid expected archive size");
        process.exit(1);
      }
      if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
        console.error("Invalid expected SHA-256 digest");
        process.exit(1);
      }
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) {
        console.error("Downloaded archive is not a regular file");
        process.exit(1);
      }
      const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
      const fd = fs.openSync(file, openFlags);
      try {
        const fst = fs.fstatSync(fd);
        if (!fst.isFile() || fst.size !== expectedSize) {
          console.error(`Archive size mismatch: expected ${expectedSize}, got ${fst.size}`);
          process.exit(1);
        }
        const hash = crypto.createHash("sha256");
        const buf = Buffer.allocUnsafe(64 * 1024);
        let bytesRead = 0;
        let n;
        while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
          bytesRead += n;
          hash.update(buf.subarray(0, n));
        }
        if (bytesRead !== expectedSize) {
          console.error(`Archive read size mismatch: expected ${expectedSize}, got ${bytesRead}`);
          process.exit(1);
        }
        const actual = hash.digest("hex");
        if (actual !== expectedSha) {
          console.error(`Archive SHA-256 mismatch: expected ${expectedSha}, got ${actual}`);
          process.exit(1);
        }
      } finally {
        fs.closeSync(fd);
      }
    ' "$ZIP_TMP" "$ZIP_SIZE" "$ZIP_SHA256"; then
      log "Integrity check failed for h3-ncnn-vulkan (${H3_NCNN_VER}); refusing to extract or install."
      exit 23
    fi

    mkdir -p "$UNPACK_DIR"
    unzip -o -q "$ZIP_TMP" -d "$UNPACK_DIR"
    EXTRACTED_BIN="${UNPACK_DIR}/${ZIP_BINARY}"
    if [[ ! -f "$EXTRACTED_BIN" || -L "$EXTRACTED_BIN" ]]; then
      log "Expected regular h3-ncnn-vulkan binary not found at ${ZIP_BINARY}."
      exit 23
    fi
    if ! node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const [unpackDir, relBin] = process.argv.slice(1);
      const rootReal = fs.realpathSync(unpackDir);
      let cursor = rootReal;
      for (const seg of relBin.split("/")) {
        cursor = path.join(cursor, seg);
        const st = fs.lstatSync(cursor);
        if (st.isSymbolicLink()) {
          console.error(`Refusing symlink path component: ${seg}`);
          process.exit(1);
        }
      }
      const targetReal = fs.realpathSync(cursor);
      const targetStat = fs.lstatSync(targetReal);
      if (!targetStat.isFile()) {
        console.error("Extracted binary is not a regular file");
        process.exit(1);
      }
      const rel = path.relative(rootReal, targetReal);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        console.error("Extracted binary escapes staging directory");
        process.exit(1);
      }
    ' "$UNPACK_DIR" "$ZIP_BINARY"; then
      log "Unsafe extracted binary path for h3-ncnn-vulkan: ${ZIP_BINARY}."
      exit 23
    fi

    BIN_TMP="$(mktemp "${H3NCNN_DIR}/.h3-ncnn-vulkan.XXXXXX")"
    cp -- "$EXTRACTED_BIN" "$BIN_TMP"
    chmod +x "$BIN_TMP"
    mv -f -- "$BIN_TMP" "$H3NCNN_BIN"
    BIN_TMP=""
    cleanup_h3_ncnn_stage
    trap - EXIT INT TERM
    STAGE_DIR=""
  fi
  log "h3-ncnn-vulkan binary ready: ${H3NCNN_BIN}"

  if [[ "$BUILD_ONLY" == 1 ]]; then
    exit 0
  fi

  if [[ ! -f "${MODEL_DIR}/transformer/fl2va/transformer-core.ncnn.bin" ]]; then
    mkdir -p "$MODEL_PARENT"
    if [[ "$MIRROR" == "cn" ]] && command -v modelscope >/dev/null 2>&1; then
      log "Downloading T2VA + FL2VA weights from ModelScope (nihuisyzl/h3-ncnn)..."
      modelscope download --model nihuisyzl/h3-ncnn --local_dir "$MODEL_PARENT" \
        --include 'h3/LICENSE' 'h3/NOTICE' 'h3/processor/*' 'h3/text_encoder/*' \
        'h3/vision/*' 'h3/vae/decoder.ncnn.*' 'h3/vae/encoder_spatial.ncnn.*' \
        'h3/audio_vae/decoder.ncnn.*' \
        'h3/transformer/fl2va/transformer-core.ncnn.*' \
        'h3/transformer/fl2va/fixed-build/modulations.ncnn.*' \
        'h3/transformer/fl2va/fixed-modulations-bf16-steps50-none.bin' \
        'h3/transformer/fl2va/fixed-modulations-bf16-steps50-video.bin'
    elif command -v hf >/dev/null 2>&1 || command -v huggingface-cli >/dev/null 2>&1; then
      HF_BIN="$(command -v hf || command -v huggingface-cli)"
      log "Downloading T2VA + FL2VA weights from nihui-szyl/h3-ncnn via ${HF_BIN}..."
      "$HF_BIN" download nihui-szyl/h3-ncnn --local-dir "$MODEL_PARENT" \
        --include 'h3/LICENSE' \
        --include 'h3/NOTICE' \
        --include 'h3/processor/*' \
        --include 'h3/text_encoder/*' \
        --include 'h3/vision/*' \
        --include 'h3/vae/decoder.ncnn.*' \
        --include 'h3/vae/encoder_spatial.ncnn.*' \
        --include 'h3/audio_vae/decoder.ncnn.*' \
        --include 'h3/transformer/fl2va/transformer-core.ncnn.*' \
        --include 'h3/transformer/fl2va/fixed-build/modulations.ncnn.*' \
        --include 'h3/transformer/fl2va/fixed-modulations-bf16-steps50-none.bin' \
        --include 'h3/transformer/fl2va/fixed-modulations-bf16-steps50-video.bin'
    else
      log "Weights not found in ${MODEL_DIR}. Install huggingface_hub (hf) or modelscope, or pass --offline-dir <path>."
      log "Hugging Face: https://huggingface.co/nihui-szyl/h3-ncnn"
      log "ModelScope (CN): https://www.modelscope.cn/models/nihuisyzl/h3-ncnn"
      exit 24
    fi
  fi

  node "$SCRIPT_DIR/register-h3.mjs" \
    --base-url "h3ncnn://${MODEL_DIR}" \
    --engine h3-ncnn \
    --h3ncnn-bin "$H3NCNN_BIN" \
    --h3ncnn-model-dir "$MODEL_DIR"

  log "h3-ncnn-vulkan setup complete and registered in ${DISPLAY_NAME}!"
  exit 0
fi

# 4C. macOS default -> pure headless Metal h3.c (never install third-party GUI wrapper apps)
if [[ "$PLATFORM" == "Darwin" ]]; then
  log "On macOS Apple Silicon, ${DISPLAY_NAME} uses pure headless Metal h3.c (no third-party GUI app required)."
  exec bash "$SCRIPT_DIR/setup-h3.sh" --engine h3c --mirror "$MIRROR" --dir "$INSTALL_DIR" --port "$PORT" ${OFFLINE_DIR:+--offline-dir "$OFFLINE_DIR"}
fi

log "Start FreeVideo or ComfyUI first, then rescan Local H3 in ${DISPLAY_NAME}."
exit 1
