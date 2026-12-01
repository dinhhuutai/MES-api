'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// DỌN PHIẾU TRÙNG BÊN ERP SAU TIMEOUT (01/12/2026, người dùng: tem 152608088769 "bị lưu 2 lần ở ERP, tôi chạy lại thì mới
//   hết" — "vá thêm phía MES").
//
// Bệnh (đo prod 01/12): proc ghi phiếu in tem SF0 bên ERP KẸT 11:56–12:10 (API lấy mã tem cùng router vẫn trả 77 ms). Lượt 1
//   của tem bị MES bỏ sau 10 s (timeout) nhưng ERP VẪN GIỮ và chạy tiếp; MES chờ 30 s rồi gửi lần 2 cùng IDMES (`erpThuLai`)
//   — ERP còn kẹt ⇒ 2 lượt cùng chạy khi ERP hết kẹt: cả hai "xóa phiếu cùng soctcu rồi chèn" song song ⇒ 2 phiếu. Bấm "Gửi
//   lại" lúc ERP rảnh (chạy MỘT MÌNH) thì proc xóa hết phiếu cùng soctcu rồi chèn 1 ⇒ hết trùng. Gốc phải sửa bên ERP (khóa
//   theo IDMES trong proc); đây là lớp vá phía MES làm đúng việc bấm tay đó.
//
// Luật (mỗi chu kỳ job tự gửi lại, `jobs/erpTuGuiLai.job.js`, chỉ máy chủ, cùng công tắc "Tự gửi lại"):
//   1 IDMES của kênh `KENH_DON_TRUNG` (trong `donTrungSoGio` giờ) là ỨNG VIÊN khi:
//     · từng có lần thử TIMEOUT (`cac_lan_loi[].timeout`) — mốc `tg_to` = lần timeout MUỘN NHẤT;
//     · lần gửi MỚI NHẤT là THÀNH CÔNG (lần mới nhất lỗi ⇒ hàng đợi tự gửi lại lo, 2 tập không giao nhau);
//     · đã qua `donTrungPhutCho` phút kể từ `tg_to` (cho lượt kẹt bên ERP chạy xong) VÀ CHƯA có lần gửi thành công nào kết
//       thúc từ `tg_to + phút chờ` trở đi (lần đó chạy một mình ⇒ đã sạch — gồm cả lần dọn trước, gửi tay, hàng đợi);
//     · số lần dọn của IDMES < `donTrungToiDa`, chưa bị đánh dấu bỏ qua.
//   Bỏ qua (ghi vết `bo_qua`, không xét lại): tem đã HỦY · IDMES đã báo hủy sau lần gửi cuối · lỗi do dữ liệu MES (409/422).
//   ⚠ KHÔNG dọn khi ERP đang chậm: có lần timeout của kênh trong `phút chờ` gần nhất ⇒ hoãn cả lượt (gửi lúc ERP kẹt là
//   lại đẻ trùng). Gửi bằng CHÍNH `caidatapi/guiLai.guiLai` (= nút "Gửi lại ERP", giữ IDMES + ngày giờ), thay mặt người
//   gửi đầu, TUẦN TỰ; dòng lịch sử mang `tu_gui_lai = { don_trung: true, lan }`. Vết mỗi lần: `audit_log`
//   `ten_bang='erp_don_trung'`, `hanh_dong='DON_TRUNG_ERP'`, `id_ban_ghi = '<mã API>|<IDMES>'`.
// SQL gửi 1 dòng (IPS), không `--` trong chuỗi.
// ─────────────────────────────────────────────────────────────────────────────

const { query } = require('../config/db');
const env = require('../config/env');

// Kênh áp dụng — hiện chỉ phiếu in tem (SF0). Kênh khác cũng "gửi lại cùng IDMES là ghi đè" thì thêm mã vào đây.
const KENH_DON_TRUNG = ['ERP_GHI_IN_TEM'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Mốc timeout MUỘN NHẤT trong `cac_lan_loi` của 1 dòng lịch sử (dòng cũ không có mảng ⇒ null).
const TG_TIMEOUT = `(SELECT max((e->>'tg')::timestamptz) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.gia_tri_moi->'cac_lan_loi') = 'array'
  THEN a.gia_tri_moi->'cac_lan_loi' ELSE '[]'::jsonb END) e WHERE e->>'timeout' = 'true')`;

// Ứng viên dọn của 1 kênh (xem luật ở đầu file). `nguoi_dau` = người gửi đầu trong cửa sổ (gửi thay mặt họ như hàng đợi).
async function ungVien(ma, { phutCho, soGio, toiDa }) {
  const sql = `WITH l AS MATERIALIZED (
      SELECT a.id, a.id_ban_ghi, a.thoi_gian, a.hanh_dong, a.nguoi_thuc_hien_id,
             COALESCE(a.gia_tri_moi->>'id_mes', a.gia_tri_moi->'gui'->>'IDMES') AS idm, ${TG_TIMEOUT} AS tg_to
        FROM audit_log a
       WHERE a.hanh_dong IN ($1::text, $1::text || '_LOI') AND a.thoi_gian > now() - make_interval(hours => $2::int)),
    g AS (SELECT idm, max(tg_to) AS tg_to,
                 (array_agg(nguoi_thuc_hien_id ORDER BY thoi_gian) FILTER (WHERE nguoi_thuc_hien_id IS NOT NULL))[1] AS nguoi_dau
            FROM l WHERE idm ~ '^[0-9]+$' GROUP BY idm HAVING max(tg_to) IS NOT NULL),
    d AS (SELECT DISTINCT ON (idm) id, idm, hanh_dong, thoi_gian, id_ban_ghi FROM l WHERE idm ~ '^[0-9]+$'
           ORDER BY idm, thoi_gian DESC, id DESC)
    SELECT d.id::text AS audit_id, d.idm, d.id_ban_ghi, d.thoi_gian, g.tg_to, g.nguoi_dau, COALESCE(v.so_don, 0)::int AS so_don
      FROM g JOIN d ON d.idm = g.idm
      LEFT JOIN LATERAL (
        SELECT count(*) AS so_don, bool_or(x.gia_tri_moi->>'bo_qua' = 'true') AS bo_qua
          FROM audit_log x WHERE x.ten_bang = 'erp_don_trung' AND x.id_ban_ghi = $1::text || '|' || g.idm) v ON true
     WHERE d.hanh_dong = $1::text
       AND g.tg_to <= now() - make_interval(mins => $3::int)
       AND NOT EXISTS (SELECT 1 FROM l x WHERE x.idm = g.idm AND x.hanh_dong = $1::text
                         AND x.thoi_gian >= g.tg_to + make_interval(mins => $3::int))
       AND COALESCE(v.so_don, 0) < $4::int AND NOT COALESCE(v.bo_qua, false)
     ORDER BY g.tg_to`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [ma, soGio, phutCho, toiDa]);
  return rows;
}

// ERP đang chậm: kênh có lần timeout trong `phutCho` phút gần nhất (dòng lịch sử ghi ở CUỐI lượt ⇒ quét rộng thêm 5 phút).
async function erpDangCham(ma, phutCho) {
  const { rows } = await query(`SELECT EXISTS (SELECT 1 FROM audit_log a
      WHERE a.hanh_dong IN ($1::text, $1::text || '_LOI') AND a.thoi_gian > now() - make_interval(mins => $2::int + 5)
        AND ${TG_TIMEOUT} > now() - make_interval(mins => $2::int)) AS cham`.replace(/\s+/g, ' '), [ma, phutCho]);
  return !!(rows[0] && rows[0].cham);
}

async function ghiVet({ ma, idm, auditId, lan, ok, boQua = false, lyDo = null, loi = null }) {
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, thoi_gian)
     VALUES ('erp_don_trung', $1, 'DON_TRUNG_ERP', $2::jsonb, CURRENT_TIMESTAMP)`.replace(/\s+/g, ' '),
    [`${ma}|${idm}`, JSON.stringify({ ma, id_mes: idm, audit_id: auditId, lan, ok: !!ok, bo_qua: !!boQua, ly_do: lyDo, loi })]
  );
}

// 1 lượt dọn (gọi từ job). `lyDoBoQua(e)` = luật "lỗi do dữ liệu MES" của job tự gửi lại (truyền vào để khỏi require vòng).
async function chayDonTrung({ moiLuot = 30, lyDoBoQua = () => null } = {}) {
  const kq = { ung_vien: 0, da_gui: 0, thanh_cong: 0, con_loi: 0, bo_qua: 0, hoan_vi_erp_cham: false, tat: false };
  if (!env.erp.donTrungEnabled) { kq.tat = true; return kq; }
  const cfg = { phutCho: env.erp.donTrungPhutCho, soGio: env.erp.donTrungSoGio, toiDa: env.erp.donTrungToiDa };
  const { apiBat } = require('./caiDatApi');
  const repo = require('../modules/caidatapi/caidatapi.repository');
  const { chayTuGuiLai } = require('./erpApiLog');
  const { guiLai } = require('../modules/caidatapi/guiLai'); // nạp lười: guiLai kéo nhiều module nghiệp vụ

  for (const ma of KENH_DON_TRUNG) {
    if (!(await apiBat(ma))) continue; // eslint-disable-line no-await-in-loop
    const ds = await ungVien(ma, cfg); // eslint-disable-line no-await-in-loop
    kq.ung_vien += ds.length;
    if (!ds.length) continue; // eslint-disable-line no-continue
    if (await erpDangCham(ma, cfg.phutCho)) { kq.hoan_vi_erp_cham = true; continue; } // eslint-disable-line no-await-in-loop
    const lam = ds.slice(0, Math.max(0, moiLuot - kq.da_gui - kq.bo_qua));
    // eslint-disable-next-line no-await-in-loop
    const [daHuy, temHuy] = await Promise.all([repo.idMesDaBaoHuy(), repo.temDaHuy(lam.map((r) => r.id_ban_ghi))]);
    for (const r of lam) {
      const vet = { ma, idm: r.idm, auditId: r.audit_id, lan: r.so_don + 1 };
      let boQua = null;
      if (temHuy.has(String(r.id_ban_ghi))) boQua = 'TEM_HUY: tem đã hủy ở MES';
      else if (daHuy.has(String(r.idm)) && daHuy.get(String(r.idm)) >= new Date(r.thoi_gian).getTime()) {
        boQua = 'DA_BAO_HUY: IDMES đã được báo hủy sang ERP';
      }
      if (boQua) {
        kq.bo_qua += 1;
        await ghiVet({ ...vet, ok: false, boQua: true, lyDo: boQua }).catch(() => {}); // eslint-disable-line no-await-in-loop
        continue; // eslint-disable-line no-continue
      }
      kq.da_gui += 1;
      try {
        // eslint-disable-next-line no-await-in-loop
        await chayTuGuiLai({ don_trung: true, lan: vet.lan }, () => guiLai(ma, r.audit_id, r.nguoi_dau || null, { giuNgayGio: true }));
        kq.thanh_cong += 1;
        await ghiVet({ ...vet, ok: true }).catch(() => {}); // eslint-disable-line no-await-in-loop
      } catch (e) {
        const ly = lyDoBoQua(e);
        if (ly) kq.bo_qua += 1; else kq.con_loi += 1;
        // eslint-disable-next-line no-await-in-loop
        await ghiVet({ ...vet, ok: false, boQua: !!ly, lyDo: ly, loi: String(e.message || e).slice(0, 300) }).catch(() => {});
        // Lỗi ERP (timeout…) ⇒ ERP đang chậm: dừng lượt, để chu kỳ sau (dọn lúc ERP kẹt lại đẻ trùng).
        if (!ly) break;
      }
      await sleep(500); // eslint-disable-line no-await-in-loop
    }
  }
  return kq;
}

module.exports = { KENH_DON_TRUNG, ungVien, erpDangCham, chayDonTrung };
