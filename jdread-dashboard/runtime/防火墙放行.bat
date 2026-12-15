@echo off
rem Tightens the inbound firewall rule for the e-ink backend.
rem Real logic lives in firewall-fix.ps1 (self-elevating). This machine's UAC is
rem ConsentPromptBehaviorAdmin=0 = silent elevation, so NO dialog appears; a second
rem admin window just opens and prints the result.
rem ASCII-only on purpose: cmd parses this file as GBK, and Chinese text inside the
rem quoted powershell -Command lines of the old version got mangled into a broken script.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0firewall-fix.ps1"
