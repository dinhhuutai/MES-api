'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// LẤY THÔNG SỐ IN CỦA HSKT TỪ ERP — GET `/hskt-dinh-muc?BarcodeHSKT=a,b,c` → proc `Mes_Spr_HSKT` (router soạn ở
//   `docs/erp-router/hskt-dinh-muc.js`). Mỗi dòng trả về: BarcodeHSKT + pasbotext (máy) · vaipas (vòng tháo) · vaipastext
//   (vải / mâm). Lưu vào `ho_so_ky_thuat.thong_so_json.dinh_muc_may` ⇒ mỗi HSKT chỉ phải hỏi 1 lần.
// Chạy NGẦM khi có người mở trang (không chặn, không ném lỗi); xong bắn socket để trang tự tải lại.
// Số người dùng NHẬP TAY không bị ERP đè, trừ khi bấm "Lấy lại từ ERP" cho đúng HSKT đó.
// ─────────────────────────────────────────────────────────────────────────────

const env = require('../../config/env');
const { goiErp } = require('../../utils/erpApiChung');
const { apiBat } = require('../../utils/caiDatApi');
const { dongTuErp } = require('../../utils/dinhMucMay');
const sockets = require('../../sockets');
const repo = require('./kehoachtudong.repository');

const MA_API = 'ERP_LAY_DINH_MUC_HSKT';
const MOI_LO = 20;
const NGHI_LOI_MS = 10 * 60 * 1000; // ERP lỗi ⇒ nghỉ rồi mới hỏi lại
const NGHI_TRONG_MS = 6 * 3600 * 1000; // ERP không có thông số máy cho HSKT này ⇒ lâu mới hỏi lại
const nghiToi = new Map(); // barcode → mốc được hỏi lại
let dangChay = null;

const layCot = (r, ten) => { const k = Object.keys(r || {}).find((x) => x.toLowerCase() === ten); return k ? r[k] : null; };

// `ds` = [{ hskt_id, barcode }] → { co, trong, loi }.
async function hoiErp(ds, { deTay = false, actorId = null } = {}) {
  const kq = { co: 0, trong: 0, loi: null };
  for (let i = 0; i < ds.length; i += MOI_LO) {
    const lo = ds.slice(i, i + MOI_LO);
    const url = `${env.erp.layDinhMucHsktUrl}?BarcodeHSKT=${encodeURIComponent(lo.map((x) => x.barcode).join(','))}`;
    const r = await goiErp(MA_API, {
      nhan: 'ERP-DINH-MUC', url, method: 'GET', timeoutMs: env.erp.layDinhMucHsktTimeoutMs, retry: env.erp.layDinhMucHsktRetry,
      moTa: `${lo.length} HSKT`, actorId,
    });
    if (!r.ok) {
      lo.forEach((x) => nghiToi.set(x.barcode, Date.now() + NGHI_LOI_MS));
      kq.loi = r.error || 'ERP không trả lời';
      break;
    }
    const rows = Array.isArray(r.data && r.data.data) ? r.data.data : [];
    for (const x of lo) {
      // Hỏi 1 mã mà ERP không kèm cột BarcodeHSKT ⇒ mọi dòng là của mã đó.
      const cua = rows.filter((d) => (layCot(d, 'barcodehskt') == null ? lo.length === 1 : String(layCot(d, 'barcodehskt')).trim() === x.barcode));
      const dong = dongTuErp(cua);
      if (!dong.length) { nghiToi.set(x.barcode, Date.now() + NGHI_TRONG_MS); kq.trong += 1; continue; }
      kq.co += await repo.ghiThongSo(x.hskt_id, { barcode: x.barcode, nguon: 'ERP', luc: new Date().toISOString(), dong }, { chiKhiKhongTay: !deTay });
    }
  }
  if (kq.co) sockets.emit('ke-hoach-tu-dong:dinh-muc', { so: kq.co });
  return kq;
}

function chayNgam(ds) {
  if (dangChay) return;
  const bayGio = Date.now();
  const can = [...new Map(ds.filter((x) => x.hskt_id && x.barcode && !(nghiToi.get(x.barcode) > bayGio)).map((x) => [x.barcode, x])).values()];
  if (!can.length) return;
  dangChay = (async () => { if (await apiBat(MA_API)) await hoiErp(can); })()
    .catch((e) => console.error(`[ERP-DINH-MUC] ✗ ${e.message}`))
    .finally(() => { dangChay = null; });
}

module.exports = { MA_API, hoiErp, chayNgam, dangBat: () => apiBat(MA_API) };
