# Deployment Guide — 24/7 Linux Host with a Dedicated USB Device

Optional guide for running **Palmo** on a 24/7 Linux host (e.g., Ubuntu/Debian LTS) with a dedicated Android device connected over USB for autonomous agents via MCP `stdio` or the CLI.

## 1. Why a Dedicated USB Device (Without Personal Accounts)?

- **24/7 stability:** Android disables Wireless Debugging on reboot. A dedicated device connected over **USB** reconnects automatically to `adb` without relying on Wi-Fi or dynamic ports.
- **Risk isolation:** keeping the device free of banking apps, personal 2FA authenticators, and private data allows safe operation with `--mode open` / `guardMode: "open"` per UI call, paired with [`profiles/examples/automation-device.yaml`](../profiles/examples/automation-device.yaml).
- **Battery health:** if the device supports a charge limit (such as 80% in battery settings), enable it to reduce wear under continuous USB power.

---

## 2. Choose the Execution Identity Up Front

Pick **one** execution identity before running ADB authorization, `palmo scrcpy sync`, `palmo uad sync`, or `systemd` setup so `HOME`, `.android/adbkey`, and `PALMO_DATA_DIR` stay consistent across reboots:

### Option A — Standard Flow (Current User)

Use this on a single-user host where untrusted agents do not have arbitrary shell access under your account:

- **Account:** your current user (`$USER`)
- **`HOME`:** `$HOME` (ADB keys live in `$HOME/.android/adbkey`)
- **`PALMO_DATA_DIR`:** `$HOME/.local/share/palmo` (default)

Add your user to `plugdev` for USB access (log out and back in for group membership to take effect):

```bash
sudo usermod -aG plugdev "$USER"
```

### Option B — Dedicated Service Account (`palmo-svc`, Recommended for Shell-Capable Agents)

Use this when autonomous agents run under another Linux user (e.g., `agent-runner`) with shell access and must **not** invoke `/usr/bin/adb` or read USB nodes directly. Create `palmo-svc` **before** authorizing USB debugging or syncing caches:

```bash
sudo useradd -r -m -d /var/lib/palmo-svc -s /usr/sbin/nologin palmo-svc
sudo usermod -aG plugdev palmo-svc
sudo install -d -o palmo-svc -g palmo-svc -m 0700 /var/lib/palmo-svc/.android /var/lib/palmo-svc/data
```

- **Account:** `palmo-svc` (only account in `plugdev` for Android USB access)
- **`HOME`:** `/var/lib/palmo-svc` (ADB keys live in `/var/lib/palmo-svc/.android/adbkey`, `0600`/`0700`)
- **`PALMO_DATA_DIR`:** `/var/lib/palmo-svc/data` (`0700`)

---

## 3. Linux Host Prerequisites, Install & Optional Cache Sync

```bash
# Node.js >= 24 LTS + ADB + udev rules + optional ffmpeg for scrcpy v3 frame decoding
sudo apt update
sudo apt install -y android-sdk-platform-tools-common adb ffmpeg

# Create /opt/palmo with write permission for Option A (for Option B, ensure /opt/palmo stays readable by palmo-svc):
sudo mkdir -p /opt/palmo && sudo chown "$USER:$USER" /opt/palmo
git clone https://github.com/thursc/palmo.git /opt/palmo
cd /opt/palmo
npm ci
npm run build
sudo npm link
```

Run optional HTTPS cache syncs **under the identity you chose in Section 2** (never mix directories between accounts):

- **Option A (current user):**
  ```bash
  # Optional (< 50 ms per action on a warm scrcpy channel, auto-detected from $HOME/.local/share/palmo/bin/):
  palmo scrcpy sync

  # Optional (required only if you will run "palmo debloat" or package rules in profiles):
  # palmo uad sync
  ```
- **Option B (dedicated `palmo-svc`):**
  ```bash
  # Optional (< 50 ms per action on a warm scrcpy channel, auto-detected from /var/lib/palmo-svc/data/bin/):
  sudo -u palmo-svc HOME=/var/lib/palmo-svc PALMO_DATA_DIR=/var/lib/palmo-svc/data palmo scrcpy sync

  # Optional (required only if you will run "palmo debloat" or package rules in profiles):
  # sudo -u palmo-svc HOME=/var/lib/palmo-svc PALMO_DATA_DIR=/var/lib/palmo-svc/data palmo uad sync
  ```

---

## 4. Persistent `adb` Service (`systemd`) & One-Time Android USB Authorization

`android-sdk-platform-tools-common` ships `udev` rules for common OEMs; if you need an extra Vendor ID, add `/etc/udev/rules.d/51-android-palmo.rules` and run `sudo udevadm control --reload-rules && sudo udevadm trigger`.

### 4.1 Create and Enable `palmo-adb.service`

Create `/etc/systemd/system/palmo-adb.service` matching the identity you chose in Section 2 (shown below for Option B `palmo-svc`; for Option A, replace `User=palmo-svc` with your username and `HOME=/var/lib/palmo-svc` with `HOME=/home/<your-user>`):

```ini
[Unit]
Description=ADB server for Palmo
After=network.target

[Service]
Type=simple
User=palmo-svc
Group=plugdev
Environment="HOME=/var/lib/palmo-svc"
ExecStart=/usr/bin/adb nodaemon server
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

Enable and start the service **before** plugging in and authorizing the Android device so the ADB keypair is created inside the service account's `$HOME/.android/`:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now palmo-adb.service
sudo systemctl status --no-pager palmo-adb.service
```

> **Important:** this default binds **only to `127.0.0.1:5037`**. Never add `-a` (which exposes port `5037` on all network interfaces).

### 4.2 One-Time Dedicated Android Setup

1. Enable **Developer options → USB debugging** (on ROMs that require extra touch-injection permission, such as MIUI/HyperOS, also enable **USB debugging (Security settings)**).
2. Enable **Disable ADB authorization timeout** to prevent automatic revocation after 7 idle days.
3. Plug the device into the host via USB, run `palmo devices` under your chosen identity, select **"Always allow from this computer"** on the device, and verify state `device`.
4. Preview and apply the base automation profile under the same identity (always `--dry-run` first):

- **Option A (current user):**
  ```bash
  palmo devices
  palmo apply /opt/palmo/profiles/examples/automation-device.yaml --dry-run
  palmo apply /opt/palmo/profiles/examples/automation-device.yaml
  palmo verify /opt/palmo/profiles/examples/automation-device.yaml
  ```
- **Option B (dedicated `palmo-svc`):**
  ```bash
  sudo -u palmo-svc HOME=/var/lib/palmo-svc PALMO_DATA_DIR=/var/lib/palmo-svc/data palmo devices
  sudo -u palmo-svc HOME=/var/lib/palmo-svc PALMO_DATA_DIR=/var/lib/palmo-svc/data palmo apply /opt/palmo/profiles/examples/automation-device.yaml --dry-run
  sudo -u palmo-svc HOME=/var/lib/palmo-svc PALMO_DATA_DIR=/var/lib/palmo-svc/data palmo apply /opt/palmo/profiles/examples/automation-device.yaml
  sudo -u palmo-svc HOME=/var/lib/palmo-svc PALMO_DATA_DIR=/var/lib/palmo-svc/data palmo verify /opt/palmo/profiles/examples/automation-device.yaml
  ```

---

## 5. Environment Variables & MCP Wiring (`stdio`)

Palmo never opens an HTTP port — each harness spawns `palmo mcp` on demand over `stdio`. Match `PALMO_DATA_DIR` (and `HOME` when using Option B) to the identity chosen in Section 2:

```bash
export PALMO_ADB_PATH="/usr/bin/adb"
# Option A: export PALMO_DATA_DIR="$HOME/.local/share/palmo"
# Option B:
export PALMO_DATA_DIR="/var/lib/palmo-svc/data"
# Optional (scrcpy v3 fast-path + frame decode):
# After "palmo scrcpy sync", PALMO_DATA_DIR/bin/scrcpy-server-v3.3.4 is auto-detected.
# Set PALMO_SCRCPY_SERVER_PATH only to override with a different local binary:
# export PALMO_SCRCPY_SERVER_PATH="/opt/scrcpy/scrcpy-server-v3.3.4"
export PALMO_FFMPEG_PATH="/usr/bin/ffmpeg"
```

Example YAML MCP configuration (for Option B, launch the MCP process as `palmo-svc` or through a restricted wrapper/socket so `agent-runner` never inherits `palmo-svc` permissions):

```yaml
mcp_servers:
  palmo:
    command: "palmo"
    args: ["mcp"]
    env:
      PALMO_ADB_PATH: "/usr/bin/adb"
      PALMO_DATA_DIR: "/var/lib/palmo-svc/data"
      PALMO_FFMPEG_PATH: "/usr/bin/ffmpeg"
      # Optional override if not using "palmo scrcpy sync":
      # PALMO_SCRCPY_SERVER_PATH: "/opt/scrcpy/scrcpy-server-v3.3.4"
```

---

## 6. Network & Host Isolation (Option B — Agents with Shell Access)

When agents run under a separate user (`agent-runner`) with shell access, verify that `agent-runner` is **not** in `plugdev` and cannot read `/var/lib/palmo-svc/.android` or `/var/lib/palmo-svc/data`.

1. **Restrict loopback `127.0.0.1:5037`:** a separate user alone does not prevent local TCP connections to `127.0.0.1:5037`. Apply **one** of the following controls:
   - **Option 1 (`nftables` UID filter):** allow loopback connections to port `5037` only from `palmo-svc`:
     ```nft
     table inet palmo_guard {
       chain output {
         type filter hook output priority 0; policy accept;
         oifname "lo" tcp dport 5037 meta skuid != "palmo-svc" reject
       }
     }
     ```
   - **Option 2 (`systemd` `PrivateNetwork=yes`):** run `adb` and the MCP bridge inside an isolated network namespace owned by `palmo-svc`, exposing only a Unix socket with `palmo-svc:palmo-agents 0660` permissions.
2. **Mandatory positive + negative isolation verification:** first prove the authorized account (`palmo-svc`) has a live, working connection to the USB device and readable ADB keys (so a stopped `adb` daemon or missing file cannot cause false positives), then verify `agent-runner` receives explicit permission/connection errors on the USB node, ADB key, and `:5037` socket:

```bash
# 1. Positive control: authorized account sees the live device ("state": "device") and readable adbkey
sudo -u palmo-svc HOME=/var/lib/palmo-svc PALMO_DATA_DIR=/var/lib/palmo-svc/data palmo devices --json
sudo -u palmo-svc test -r /var/lib/palmo-svc/.android/adbkey && echo "OK: adbkey present for palmo-svc"

# 2. Confirm agent-runner is NOT in plugdev
id -nG agent-runner

# 3. Negative check on USB device node (replace <BUS>/<DEV> from `lsusb` for the Android device)
#    Must fail explicitly with "Permission denied" (not "No such file or directory"):
sudo -u agent-runner head -c 1 /dev/bus/usb/<BUS>/<DEV>

# 4. Negative check on private ADB key
#    Must fail explicitly with "Permission denied":
sudo -u agent-runner head -c 1 /var/lib/palmo-svc/.android/adbkey

# 5. Negative check on local ADB TCP socket (127.0.0.1:5037)
#    Must fail explicitly with "Connection refused" or "Permission denied":
sudo -u agent-runner bash -c 'exec 3<>/dev/tcp/127.0.0.1/5037'
```

---

## 7. Post-Reboot Verification Checklist

Run under the same identity configured in Section 2 (for Option B, prefix each `palmo` command with `sudo -u palmo-svc HOME=/var/lib/palmo-svc PALMO_DATA_DIR=/var/lib/palmo-svc/data`):

```bash
palmo devices --json
palmo info --json
palmo diag --json
palmo snap --mode open --json

# If you synced scrcpy-server (opens and validates a real scrcpy control session;
# note that a standalone "wait" action does not open a scrcpy session):
palmo act --mode open --driver scrcpy --actions '[{"type":"key","key":"HOME"}]' --json

# Optional, if ffmpeg is installed (validates scrcpy video + ffmpeg frame decode):
palmo screenshot --mode open --driver scrcpy --out /tmp/palmo-scrcpy-check.png --json
```
