# Khoi dong lai BE MES tren may chu Windows (PM2) va don tien trinh node mo coi giu cong 5002.
# Chay trong PowerShell (Run as Administrator) tai C:\THLA\mes\backend_nodejs:
#   powershell -ExecutionPolicy Bypass -File deploy\khoi-dong-lai-mes.ps1
# Buoc: so PID PM2 'mes' voi PID dang LISTEN cong 5002. Khac nhau => in thong tin tien trinh do (de tim cho tu bat lai),
#   chi diet neu la node.exe, roi pm2 start mes + pm2 save. Cuoi cung goi /api/health de xem commit + gio khoi dong.
# Khong bao gio diet PID cua proxy (tien trinh noi VAO cong 5002) — chi lay PID o dong LISTEN.

$CONG = 5002
$APP = 'mes'

function Get-PidCong {
  $c = Get-NetTCPConnection -LocalPort $CONG -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($c) { return [int]$c.OwningProcess } else { return 0 }
}

pm2 restart $APP | Out-Null
Start-Sleep -Seconds 4

$pidPm2 = 0
try { $pidPm2 = [int]((pm2 pid $APP) | Select-Object -Last 1).Trim() } catch { $pidPm2 = 0 }
$pidCong = Get-PidCong
Write-Host "PM2 '$APP' PID: $pidPm2   |   PID dang giu cong ${CONG}: $pidCong"

if ($pidCong -and $pidCong -ne $pidPm2) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$pidCong"
  $cha = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)" -ErrorAction SilentlyContinue
  Write-Host "`n=== TIEN TRINH MO COI (gui ket qua nay cho Claude de tim cho tu bat lai) ==="
  Write-Host "PID $($p.ProcessId)  ten: $($p.Name)  cha: $($p.ParentProcessId)"
  Write-Host "Lenh: $($p.CommandLine)"
  if ($cha) { Write-Host "Cha : $($cha.Name)  Lenh: $($cha.CommandLine)" }

  if ($p.Name -ne 'node.exe') {
    Write-Host "`nPID $pidCong khong phai node.exe => KHONG diet. Kiem tay." -ForegroundColor Red
    exit 1
  }
  pm2 stop $APP | Out-Null
  Stop-Process -Id $pidCong -Force
  Start-Sleep -Seconds 2
  if (Get-PidCong) { Write-Host "Cong $CONG van bi giu boi PID $(Get-PidCong) — chay lai script." -ForegroundColor Red; exit 1 }
  pm2 start $APP | Out-Null
  pm2 save | Out-Null
  Start-Sleep -Seconds 4
  Write-Host "`nDa diet $pidCong va bat lai '$APP'. PID moi: $(Get-PidCong)" -ForegroundColor Green
} elseif (-not $pidCong) {
  Write-Host "Chua co ai LISTEN cong $CONG — xem log: pm2 logs $APP --lines 50" -ForegroundColor Yellow
} else {
  Write-Host "OK — cong $CONG dung la PM2 '$APP'." -ForegroundColor Green
}

try {
  $h = Invoke-RestMethod "http://localhost:$CONG/api/health" -TimeoutSec 10
  Write-Host "`n/api/health:" ($h | ConvertTo-Json -Compress -Depth 4)
  Write-Host "git HEAD  :" (git log -1 --format='%h %ci')
} catch { Write-Host "Goi /api/health loi: $($_.Exception.Message)" -ForegroundColor Red }
