#!/usr/bin/env bash
# 装到 JDRead1。KingRoot 会拦 installPackageWithVerificationAndEncryption，
# 必须点掉它的"静默安装拦截"框；屏灭时 input tap 不生效，所以先唤醒。
# 按钮坐标来自实测 button_right bounds [536,933][967,1001]（1072x1448 竖屏）；
# uiautomator 在这个框上会拿不到 idle state，所以只信 dumpsys 的当前焦点。
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
ADB="$ROOT/platform-tools/adb.exe"
APK="${1:-$ROOT/app/build/inkdash.apk}"
DEV_TMP=/data/local/tmp/inkdash.apk
ALLOW_XY="751 967"
REMEMBER_XY="142 865"

export MSYS_NO_PATHCONV=1   # 不然 git-bash 会把 /data/... 换算成 Windows 路径

focus() { "$ADB" shell dumpsys window windows 2>/dev/null | grep -m1 mCurrentFocus; }
installed() { "$ADB" shell pm list packages 2>/dev/null | grep -q com.muse.inkdash; }

# 唤醒 + 插电常亮：保证点击能注入。装完按 trap 还原，否则屏幕插电时再也不灭。
STAYON="$("$ADB" shell settings get global stay_on_while_plugged_in 2>/dev/null | tr -d '\r')"
[ -n "$STAYON" ] && [ "$STAYON" != "null" ] || STAYON=""
restore_stayon() {
  if [ -z "$STAYON" ]; then
    "$ADB" shell settings delete global stay_on_while_plugged_in >/dev/null 2>&1
  else
    "$ADB" shell settings put global stay_on_while_plugged_in "$STAYON" >/dev/null 2>&1
  fi
}
trap restore_stayon EXIT
"$ADB" shell svc power stayon true >/dev/null
"$ADB" shell input keyevent 224 >/dev/null
sleep 1

"$ADB" push "$(cygpath -w "$APK")" "$DEV_TMP" >/dev/null
("$ADB" shell pm install -r "$DEV_TMP" > /tmp/inkdash-install.txt 2>&1 &)

CLICKED=0
for i in $(seq 1 12); do
  sleep 2
  if focus | grep -q kingroot; then
    "$ADB" shell input tap $REMEMBER_XY >/dev/null   # 24 小时内记住选择
    sleep 1
    "$ADB" shell input tap $ALLOW_XY >/dev/null      # 允许
    CLICKED=$((CLICKED + 1))
    echo "==> 已点允许（第 $CLICKED 次）"
    sleep 2
  fi
  installed && break
done

sleep 2
cat /tmp/inkdash-install.txt
if installed; then
  echo "已安装 com.muse.inkdash"
else
  echo "安装失败：点击 $CLICKED 次仍未通过（当前焦点 $(focus)）"
  exit 1
fi
