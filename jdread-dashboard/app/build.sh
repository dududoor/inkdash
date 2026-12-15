#!/usr/bin/env bash
# 只用 toolchain/ 里的东西打包：android-4.4.2 的 android.jar + build-tools 34 + JDK17。
# 没有 Gradle、没有 SDK manager，所以流程是 aapt -> javac -> d8 -> aapt add -> zipalign -> apksigner。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
TC="$ROOT/toolchain"
BT="$TC/build-tools"
JDK="$TC/jdk-17.0.20.1+1"
# 版本号目录会随重装工具链变化，落空时用 Qoder 工具链目录里那份
[ -x "$JDK/bin/javac.exe" ] || JDK="$HOME/.qoder-cn/tools/jdk-17"
PLATFORM="$TC/android-4.4.2"
ANDROID_JAR="$PLATFORM/android.jar"
OUT="$HERE/build"
# 密钥必须在 build/ 外面：证书一变，pm install -r 就报 INCONSISTENT_CERTIFICATES，
# 只能卸载重装，而卸载会连带清掉 files/cal、熄屏令牌、cloudUrl 这些来之不易的状态。
KS="$HERE/keystore/inkdash.keystore"

export JAVA_HOME="$JDK"
export PATH="$JDK/bin:$PATH"

rm -rf "$OUT/obj" "$OUT/dex"
mkdir -p "$OUT/obj" "$OUT/dex"

echo "==> javac"
# Windows 的 javac 读 @file 时不做 MSYS 路径换算，列表里必须是 C:\... 形式
find "$HERE/src" -name '*.java' -exec cygpath -w {} \; > "$OUT/sources.txt"
if ! "$JDK/bin/javac.exe" -nowarn -encoding UTF-8 -source 1.7 -target 1.7 \
     -bootclasspath "$ANDROID_JAR" -d "$OUT/obj" @"$OUT/sources.txt" > "$OUT/javac.log" 2>&1; then
  iconv -f GBK -t UTF-8 "$OUT/javac.log" 2>/dev/null || cat "$OUT/javac.log"
  echo "javac 失败"; exit 1
fi
[ -f "$OUT/obj/com/muse/inkdash/MainActivity.class" ] || { echo "javac 没产出 class"; exit 1; }

echo "==> d8"
CLASSES=$(find "$OUT/obj" -name '*.class' -exec cygpath -w {} \; | tr '\n' ' ')
"$BT/d8.bat" --release --min-api 19 --lib "$ANDROID_JAR" --output "$OUT/dex" $CLASSES
[ -f "$OUT/dex/classes.dex" ] || { echo "d8 没产出 classes.dex"; exit 1; }

echo "==> aapt package"
mkdir -p "$HERE/assets"
"$BT/aapt.exe" package -f -M "$HERE/AndroidManifest.xml" -I "$ANDROID_JAR" \
  -A "$(cygpath -w "$HERE/assets")" -F "$OUT/unsigned.apk"

echo "==> add classes.dex"
(cd "$OUT/dex" && "$BT/aapt.exe" add "$OUT/unsigned.apk" classes.dex)

echo "==> zipalign"
"$BT/zipalign.exe" -f 4 "$OUT/unsigned.apk" "$OUT/aligned.apk"

if [ ! -f "$KS" ]; then
  echo "==> 生成调试签名密钥"
  mkdir -p "$(dirname "$KS")"
  "$JDK/bin/keytool.exe" -genkeypair -v -keystore "$KS" -alias inkdash \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass android -keypass android \
    -dname "CN=InkDash Debug, OU=dev, O=muse, L=CN, S=CN, C=CN" >/dev/null
fi

echo "==> apksigner"
"$BT/apksigner.bat" sign --ks "$KS" --ks-pass pass:android --key-pass pass:android \
  --out "$OUT/inkdash.apk" "$OUT/aligned.apk"
"$BT/apksigner.bat" verify --print-certs "$OUT/inkdash.apk" | head -3

ls -la "$OUT/inkdash.apk"
echo "OK -> $OUT/inkdash.apk"
