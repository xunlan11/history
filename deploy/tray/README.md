## 安装

```sh
mkdir -p ~/.config/autostart
cp deploy/tray/history-tray.desktop ~/.config/autostart/
setsid -f python3 deploy/tray/history_tray.py >/dev/null 2>&1
```
