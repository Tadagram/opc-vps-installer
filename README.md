# OPC Freedom — Client VPS 1-Touch Installer

Bộ cài đặt độc lập (Zero-Dependency Runtime) chuẩn hóa máy trạm / VPS của Doanh nghiệp trước khi **Node Host** kết nối SSH đẩy dữ liệu & triển khai Client Node.

> **1 Link Duy Nhất — Luôn Trỏ Về Bản Mới Nhất (`releases/latest`):**
> - **Trang tải chính thức (Latest Release):** https://github.com/Tadagram/opc-vps-installer/releases/latest
> - **Linux / Ubuntu VPS (1 dòng lệnh — khuyên dùng `--mode=native` cho Cloud VPS):**
>   ```bash
>   curl -fsSL https://github.com/Tadagram/opc-vps-installer/releases/latest/download/install-linux.sh | sudo bash -s -- --mode=native
>   ```
>   *(Hoặc chế độ container Docker DinD cho Mini-PC / Desktop Linux: bỏ `--mode=native`)*
> - **Windows 10/11 (PowerShell):**
>   ```powershell
>   irm https://github.com/Tadagram/opc-vps-installer/releases/latest/download/install-win.ps1 | iex
>   ```
> - **Tải trực tiếp file thực thi (không cần cài Node.js):**
>   - Windows x64 (`.exe`): https://github.com/Tadagram/opc-vps-installer/releases/latest/download/opc-vps-setup-win-x64.exe
>   - Linux x64: https://github.com/Tadagram/opc-vps-installer/releases/latest/download/opc-vps-setup-linux-x64
>   - SHA256SUMS: https://github.com/Tadagram/opc-vps-installer/releases/latest/download/SHA256SUMS.txt

## Quy trình sử dụng (Phiên bản hiện tại: v1.0.2)

1. **Với DevOps:** truyền kèm `--authkey=<TAILSCALE_AUTH_KEY>` từ Vault của Node Host để máy khách gia nhập Tailnet tự động 100%.
2. **Với Người dùng / Khách hàng tự cài:** chạy 1 lệnh ở trên (hoặc tải file `.exe` / Linux binary), nhập Auth Key do Dev cấp (hoặc nhấn Enter để đăng nhập Tailscale qua trình duyệt / gõ `SKIP` nếu dùng IP Public trực tiếp).
3. Sau khi hoàn tất 6 bước, copy chuỗi ghép nối `<IP> | <PASSWORD> | root | 22` (lưu sẵn trong `opc-vps-pairing-*.txt`) gửi cho Dev / Node Host để deploy toàn bộ Client Node.
