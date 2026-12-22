'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// KIẾNG ỦI — TEM IN KIẾNG (công đoạn đầu) KHÔNG ĐI KCS, chỉ tem ép đi KCS (07/12/2026 người dùng chốt; 08/12/2026 thu hẹp:
//   "ẩn tem công đoạn đầu (in kiếng) CHỈ đối với tính chất in Kiếng ủi" — In + Ép / In + Logo KHÔNG ẩn tem nào, cả 2 công
//   đoạn đi KCS như in thường). Thay luật 06/12 "KCS 1 công đoạn ⇒ ẩn tem công đoạn kia cùng đợt". NGUỒN LUẬT DUY NHẤT.
//
//   · ⚠ KIENG_EP_IN (kiếng ủi CÓ In thường — 14/12/2026 người dùng chốt: "chỉ kiểm phần in, tem ép ẩn hết"): CHỈ tem In thường đi
//     KCS → OQC → giao; tem In kiếng + tem ÉP đều ẩn (`nguon` = `CONG_DOAN_DAU` / `EP_CO_IN_THUONG`) — cùng 1 lô hàng in thường rồi
//     ép, để cả 2 tem là tồn KCS + SL giao đếm 2 lần. Kiếng ủi thuần `IN_KIENG` KHÔNG đổi: không có tem In thường nên tem ép là
//     tem duy nhất để kiểm. Đổi luồng vào / ra KIENG_EP_IN ⇒ `dongBoTheoLuongTx` ẩn / nhả lại tem chưa kiểm theo luồng mới.
//   · Tem của lệnh công đoạn đầu của phần in luồng kiếng ủi `IN_KIENG` (`anCongDoanDauSql`: `lenh_san_xuat.la_cong_doan_dau`
//     + `phan_in.luong_sx = 'IN_KIENG'` — tính chất KIENG UI / KIENG UI DQ / T+KIENG UI… theo *Hệ thống › Tính chất in*)
//     ⇒ ẨN NGAY LÚC IN (`anKhiInTx`): `tem.cong_doan_dau = true` (= "tem không kiểm KCS": `conKcsSql` = 0, khô ⇒ `CHO_CD_SAU`,
//     ngoài trạm KCS / Excel tồn). Vết `tem` · `AN_KCS_CONG_DOAN_KHAC` `nguon` = `CONG_DOAN_DAU`. Chỉ tem ép đi KCS → OQC → giao.
//   · Lưới an toàn: khi 1 tem T (công đoạn cuối) được KCS (`recordKcs` — gồm hàng đợi tích tem —, `donDenGiao`, Mở lại lượt
//     KCS) ⇒ tem in kiếng (`anCongDoanDauSql`) cùng đợt còn sót chưa ẩn (sổ cái trống, chưa được admin mở lại) ⇒ ẩn
//     (`anSauKcsTx`). Không ẩn tem ép của `IN_KIENG`, không ẩn tem phần in ngoài kiếng ủi.
//   · Admin (chỉ '*') MỞ LẠI tem đã ẩn ⇒ `cong_doan_dau = false`, `CHO_CD_SAU` ⇒ `DA_KHO`, vết `MO_LAI_KCS_CONG_DOAN`; tem đã mở
//     lại không bao giờ bị ẩn lại và KCS của nó không ẩn tem nào.
//   · Hủy xác nhận KCS / hoàn tác dọn đến giao (`xetLaiTx`) KHÔNG nhả tem công đoạn đầu (lý do ẩn là cố định).
//   · Đổi luồng / ép trước khiến lệnh thôi là công đoạn đầu ⇒ `phaninadmin.repository` nhả tem của lệnh đó về KCS.
//   · ⚠ TEM BTP TRƯỚC (11/12/2026 người dùng chốt, MỌI tính chất in): tem `btp_truoc` (in 1 đầu tấm vải, không in nhãn) KHÔNG
//     KCS — chỉ tem BTP cuối / tem thường đi KCS ⇒ `anKhiInTx` ẩn ngay lúc in (`nguon` = `BTP_TRUOC`). Không bao giờ tự nhả
//     (`xetLaiTx`, `nhaTemCongDoanDauTx` bỏ qua); admin Mở lại được như trên.
// ─────────────────────────────────────────────────────────────────────────────
const { query, withTransaction } = require('../../config/db');
const AppError = require('../../utils/AppError');
const { gdSql, GD_EP, LUONG_3CD, lenhInKiengSql } = require('../../utils/luongSanXuat');

const HD_AN = 'AN_KCS_CONG_DOAN_KHAC';
const HD_MO = 'MO_LAI_KCS_CONG_DOAN';
const HD_NHA = 'NHA_KCS_CONG_DOAN';
const NGUON_CD_DAU = 'CONG_DOAN_DAU'; // `nguon` của vết ẩn vì là tem công đoạn đầu (07/12/2026)
const NGUON_BTP_TRUOC = 'BTP_TRUOC'; // `nguon` của vết ẩn vì là tem BTP trước (11/12/2026)
const NGUON_EP_CO_IN = 'EP_CO_IN_THUONG'; // `nguon` của vết ẩn tem ép kiếng ủi có In thường (14/12/2026)
const mot = (s) => s.replace(/\s+/g, ' ').trim();

// Tem `t` đã được admin mở lại (không bao giờ ẩn lại / không kích ẩn).
const daMoLaiSql = (t) => `EXISTS (SELECT 1 FROM audit_log zmo WHERE zmo.ten_bang = 'tem' AND zmo.id_ban_ghi = ${t}.id::text AND zmo.hanh_dong = '${HD_MO}')`;
// Sổ cái tem `t` còn trống (chưa KCS / OQC / giao gì).
const soCaiTrongSql = (t) => `(COALESCE(${t}.sl_kcs_dat,0) + COALESCE(${t}.sl_kcs_sua,0) + COALESCE(${t}.sl_kcs_huy,0)
  + COALESCE(${t}.sl_oqc_dat,0) + COALESCE(${t}.sl_da_giao,0)) = 0`;
// Lệnh `ls` thuộc diện ẨN TEM: công đoạn đầu của phần in luồng kiếng ủi (`IN_KIENG`) · lệnh IN KIẾNG hoặc lệnh ÉP của phần in
//   kiếng ủi có In thường (`KIENG_EP_IN` — thứ tự không cố định nên không dựa cờ công đoạn đầu; chỉ tem In thường đi KCS).
const LUONG_AN_CD_DAU = 'IN_KIENG';
const coLuongSql = (ls, luong) => `EXISTS (SELECT 1 FROM lenh_sx_dot_vai zlx JOIN dot_vai_ve zld ON zld.id = zlx.dot_vai_ve_id
  JOIN phan_in zlp ON zlp.id = zld.phan_in_id WHERE zlx.lenh_san_xuat_id = ${ls}.id AND zlp.luong_sx = '${luong}')`;
const epCoInThuongSql = (ls) => `(${gdSql(ls)} = '${GD_EP}' AND ${coLuongSql(ls, LUONG_3CD)})`;
const anCongDoanDauSql = (ls) => `((COALESCE(${ls}.la_cong_doan_dau, false) AND ${coLuongSql(ls, LUONG_AN_CD_DAU)})
  OR ${epCoInThuongSql(ls)} OR (${coLuongSql(ls, LUONG_3CD)} AND ${lenhInKiengSql(ls)}))`;
// Lệnh `lb` có chung đợt (SL > 0) với 1 lệnh KHÁC CÔNG ĐOẠN mà lệnh đó có tem gốc sống (chưa được admin mở lại) với ≥ 1
//   lượt KCS chưa hủy ⇒ tem của `lb` phải ẩn. Dùng lúc in tem + lúc xét lại sau hủy.
const coKcsCongDoanKhacSql = (lb) => `EXISTS (SELECT 1 FROM lenh_sx_dot_vai zxb
  JOIN lenh_sx_dot_vai zxa ON zxa.dot_vai_ve_id = zxb.dot_vai_ve_id AND COALESCE(zxa.so_luong,0) > 0
  JOIN lenh_san_xuat zla ON zla.id = zxa.lenh_san_xuat_id AND zla.trang_thai <> 'HUY' AND ${gdSql('zla')} <> ${gdSql(lb)}
  JOIN phieu_san_xuat zpa ON zpa.lenh_san_xuat_id = zla.id
  JOIN tem zta ON zta.phieu_san_xuat_id = zpa.id AND zta.tem_goc_id IS NULL AND zta.trang_thai <> 'HUY'
  JOIN kcs zka ON zka.tem_id = zta.id
  WHERE zxb.lenh_san_xuat_id = ${lb}.id AND COALESCE(zxb.so_luong,0) > 0
    AND NOT EXISTS (SELECT 1 FROM audit_log zh WHERE zh.ten_bang = 'kcs' AND zh.hanh_dong = 'HUY_XAC_NHAN' AND zh.id_ban_ghi = zka.id::text)
    AND NOT ${daMoLaiSql('zta')})`;

// Ghi vết cho các tem vừa đổi (`ds` = [{ id, trang_thai_cu, ... }]) — 1 câu.
async function ghiVet(db, hanhDong, ds, giaTriMoi, actorId) {
  if (!ds.length) return;
  await db.query(mot(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     SELECT 'tem', x.id, $1, jsonb_build_object('trang_thai', x.tt, 'cong_doan_dau', x.cdd), $2::jsonb || jsonb_build_object('ma_tem', x.ma),
            $3, CURRENT_TIMESTAMP, $3
       FROM jsonb_to_recordset($4::jsonb) AS x(id text, tt text, cdd boolean, ma text)`),
  [hanhDong, JSON.stringify(giaTriMoi || {}), actorId || null,
    JSON.stringify(ds.map((r) => ({ id: String(r.id), tt: r.trang_thai_cu, cdd: !!r.cdd_cu, ma: r.ma_tem })))]);
}

// SAU KHI GHI 1 LƯỢT KCS của tem `temId` (trong transaction `client`) ⇒ ẩn tem công đoạn kia cùng đợt. Trả các tem đã ẩn.
async function anSauKcsTx(client, temId, { kcsId = null, nguon = 'KCS', actorId = null } = {}) {
  const { rows } = await client.query(mot(`WITH tt AS (
       SELECT t.id, t.ma_tem, ps.lenh_san_xuat_id AS lid, ${gdSql('ls')} AS g
         FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
        WHERE t.id = $1 AND t.tem_goc_id IS NULL AND NOT ${daMoLaiSql('t')}),
     c AS (
       SELECT b.id, b.trang_thai AS tt_cu, ${gdSql('lb')} AS g_b,
              (SELECT array_agg(DISTINCT xb.dot_vai_ve_id::text) FROM lenh_sx_dot_vai xb JOIN lenh_sx_dot_vai xa ON xa.dot_vai_ve_id = xb.dot_vai_ve_id
                WHERE xb.lenh_san_xuat_id = lb.id AND xa.lenh_san_xuat_id = tt.lid AND COALESCE(xb.so_luong,0) > 0 AND COALESCE(xa.so_luong,0) > 0) AS dots
         FROM tt JOIN lenh_san_xuat lb ON lb.trang_thai <> 'HUY' AND lb.id <> tt.lid AND ${gdSql('lb')} <> tt.g
                                     AND ${anCongDoanDauSql('lb')}
         JOIN phieu_san_xuat pb ON pb.lenh_san_xuat_id = lb.id
         JOIN tem b ON b.phieu_san_xuat_id = pb.id
        WHERE b.tem_goc_id IS NULL AND b.trang_thai <> 'HUY' AND NOT COALESCE(b.cong_doan_dau, false) AND NOT ${daMoLaiSql('b')}
          AND EXISTS (SELECT 1 FROM lenh_sx_dot_vai xb2 JOIN lenh_sx_dot_vai xa2 ON xa2.dot_vai_ve_id = xb2.dot_vai_ve_id
                       WHERE xb2.lenh_san_xuat_id = lb.id AND xa2.lenh_san_xuat_id = tt.lid
                         AND COALESCE(xb2.so_luong,0) > 0 AND COALESCE(xa2.so_luong,0) > 0)),
     u AS (
       UPDATE tem SET cong_doan_dau = true,
              trang_thai = CASE WHEN tem.trang_thai = 'DA_KHO' THEN 'CHO_CD_SAU' ELSE tem.trang_thai END,
              updated_by = $2, updated_date = CURRENT_TIMESTAMP
         FROM c WHERE tem.id = c.id AND tem.trang_thai <> 'HUY' AND NOT COALESCE(tem.cong_doan_dau, false) AND ${soCaiTrongSql('tem')}
       RETURNING tem.id, tem.ma_tem, c.tt_cu, c.g_b, c.dots)
     SELECT u.*, tt.ma_tem AS boi_ma_tem, tt.g AS boi_gd FROM u, tt`), [temId, actorId]);
  for (const r of rows) {
    // eslint-disable-next-line no-await-in-loop
    await ghiVet(client, HD_AN, [{ id: r.id, ma_tem: r.ma_tem, trang_thai_cu: r.tt_cu, cdd_cu: false }], {
      boi_tem_id: temId, boi_ma_tem: r.boi_ma_tem, boi_kcs_id: kcsId, cong_doan: r.g_b, cong_doan_boi: r.boi_gd,
      dot_vai_ids: r.dots || [], nguon,
    }, actorId);
  }
  return rows.map((r) => ({ id: r.id, ma_tem: r.ma_tem }));
}

// LÚC IN TEM (trong transaction in, sau `createTem`): tem in kiếng của kiếng ủi · tem ép của kiếng ủi có In thường
//   (`anCongDoanDauSql`) · tem BTP TRƯỚC
//   (`tem.btp_truoc` — in 1 đầu của tấm vải; chỉ tem BTP cuối đi KCS) ⇒ ẩn luôn (không đi KCS).
async function anKhiInTx(client, temId, actorId) {
  const { rows } = await client.query(mot(`UPDATE tem t SET cong_doan_dau = true, updated_by = $2, updated_date = CURRENT_TIMESTAMP
       FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
      WHERE t.id = $1 AND ps.id = t.phieu_san_xuat_id AND t.tem_goc_id IS NULL AND NOT COALESCE(t.cong_doan_dau, false)
        AND (${anCongDoanDauSql('ls')} OR COALESCE(t.btp_truoc, false))
     RETURNING t.id, t.ma_tem, t.trang_thai, ${gdSql('ls')} AS g, (${anCongDoanDauSql('ls')}) AS kieng, ${epCoInThuongSql('ls')} AS ep_co_in`), [temId, actorId]);
  if (rows.length) {
    const r = rows[0];
    await ghiVet(client, HD_AN, [{ ...r, trang_thai_cu: r.trang_thai, cdd_cu: false }],
      r.ep_co_in ? { cong_doan: r.g, nguon: NGUON_EP_CO_IN, ly_do: 'Tem ép (kiếng ủi có In thường) — chỉ tem In thường đi KCS' }
        : r.kieng ? { cong_doan: r.g, nguon: NGUON_CD_DAU, ly_do: 'Tem in kiếng (kiếng ủi) — chỉ tem ép đi KCS' }
        : { cong_doan: r.g, nguon: NGUON_BTP_TRUOC, ly_do: 'Tem BTP trước — chỉ kiểm tem BTP cuối' }, actorId);
  }
  return rows.length > 0;
}

// XÉT LẠI sau khi 1 lượt KCS bị hủy xác nhận (`kcsIds`) / 1 lượt dọn đến giao bị hoàn tác (`nguon`): tem đang ẩn do các lượt
//   đó mà lệnh của nó không còn lý do ẩn (`coKcsCongDoanKhacSql`) ⇒ nhả về KCS. Trả các tem đã nhả.
async function xetLaiTx(client, { kcsIds = [], nguon = null, actorId = null, lyDo = null } = {}) {
  const ids = (kcsIds || []).filter(Boolean).map(String);
  if (!ids.length && !nguon) return [];
  // Ứng viên: tem ẩn do chính các lượt / nguồn đó + MỌI tem đang ẩn của lệnh chung đợt với tem của lượt bị hủy (tem ẩn lúc
  //   in — vết `IN_TEM` — không mang `boi_kcs_id`). Điều kiện `NOT coKcsCongDoanKhacSql` quyết định có nhả hay không.
  const { rows } = await client.query(mot(`WITH bi AS (
       SELECT a.id_ban_ghi::uuid AS id FROM audit_log a
        WHERE a.ten_bang = 'tem' AND a.hanh_dong = '${HD_AN}'
          AND ((a.gia_tri_moi->>'boi_kcs_id') = ANY($1::text[]) OR ($2::text IS NOT NULL AND a.gia_tri_moi->>'nguon' = $2::text))
       UNION
       SELECT tb.id FROM kcs k JOIN tem tk ON tk.id = k.tem_id JOIN phieu_san_xuat pk ON pk.id = tk.phieu_san_xuat_id
         JOIN lenh_sx_dot_vai xa ON xa.lenh_san_xuat_id = pk.lenh_san_xuat_id
         JOIN lenh_sx_dot_vai xb ON xb.dot_vai_ve_id = xa.dot_vai_ve_id AND xb.lenh_san_xuat_id <> pk.lenh_san_xuat_id
         JOIN phieu_san_xuat pb ON pb.lenh_san_xuat_id = xb.lenh_san_xuat_id
         JOIN tem tb ON tb.phieu_san_xuat_id = pb.id AND tb.tem_goc_id IS NULL AND COALESCE(tb.cong_doan_dau, false)
        WHERE k.id = ANY($1::text[]::uuid[])),
     c AS (
       SELECT t.id, t.trang_thai AS tt_cu FROM bi JOIN tem t ON t.id = bi.id
         JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
        WHERE COALESCE(t.cong_doan_dau, false) AND t.trang_thai <> 'HUY' AND ${soCaiTrongSql('t')} AND NOT ${coKcsCongDoanKhacSql('ls')}
          AND NOT ${anCongDoanDauSql('ls')} AND NOT COALESCE(t.btp_truoc, false))
     UPDATE tem SET cong_doan_dau = false,
            trang_thai = CASE WHEN tem.trang_thai = 'CHO_CD_SAU' THEN 'DA_KHO' ELSE tem.trang_thai END,
            updated_by = $3, updated_date = CURRENT_TIMESTAMP
       FROM c WHERE tem.id = c.id
     RETURNING tem.id, tem.ma_tem, c.tt_cu`), [ids, nguon, actorId]);
  await ghiVet(client, HD_NHA, rows.map((r) => ({ ...r, trang_thai_cu: r.tt_cu, cdd_cu: true })),
    { kcs_ids: ids, nguon, ly_do: lyDo }, actorId);
  return rows.map((r) => ({ id: r.id, ma_tem: r.ma_tem }));
}

// ĐỔI LUỒNG vào / ra `KIENG_EP_IN` (trong transaction đổi luồng, SAU khi đã ghi `phan_in.luong_sx` + đánh lại công đoạn đầu):
//   tem CHƯA KIỂM của mọi lệnh sống của phần in đi theo luồng MỚI — lệnh thuộc diện ẩn ⇒ ẩn (trừ tem admin đã mở lại), lệnh hết
//   diện ẩn ⇒ nhả về KCS (trừ tem BTP trước). Không có bước này: KIENG_EP_IN → IN_KIENG thì tem ép nằm ẩn mãi, không tem nào để
//   kiểm. Trả { an, nha } = [{ id, ma_tem }].
async function dongBoTheoLuongTx(client, phanInId, actorId) {
  const { rows } = await client.query(mot(`WITH c AS (
       SELECT t.id, t.trang_thai AS tt_cu, COALESCE(t.cong_doan_dau, false) AS cdd_cu, (${anCongDoanDauSql('ls')}) AS can_an
         FROM lenh_san_xuat ls JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = ls.id JOIN tem t ON t.phieu_san_xuat_id = ps.id
        WHERE ls.trang_thai <> 'HUY' AND t.tem_goc_id IS NULL AND t.trang_thai <> 'HUY' AND ${soCaiTrongSql('t')}
          AND NOT COALESCE(t.btp_truoc, false) AND NOT ${daMoLaiSql('t')}
          AND ls.id IN (SELECT xd.lenh_san_xuat_id FROM lenh_sx_dot_vai xd JOIN dot_vai_ve dd ON dd.id = xd.dot_vai_ve_id WHERE dd.phan_in_id = $1))
     UPDATE tem SET cong_doan_dau = c.can_an,
            trang_thai = CASE WHEN c.can_an AND tem.trang_thai = 'DA_KHO' THEN 'CHO_CD_SAU'
                              WHEN NOT c.can_an AND tem.trang_thai = 'CHO_CD_SAU' THEN 'DA_KHO' ELSE tem.trang_thai END,
            updated_by = $2, updated_date = CURRENT_TIMESTAMP
       FROM c WHERE tem.id = c.id AND c.can_an <> c.cdd_cu
     RETURNING tem.id, tem.ma_tem, c.tt_cu, c.cdd_cu, c.can_an`), [phanInId, actorId]);
  const an = rows.filter((r) => r.can_an); const nha = rows.filter((r) => !r.can_an);
  const vet = (ds) => ds.map((r) => ({ ...r, trang_thai_cu: r.tt_cu }));
  const gt = { nguon: 'DOI_LUONG', ly_do: 'Đổi luồng sản xuất của phần in' };
  await ghiVet(client, HD_AN, vet(an), gt, actorId);
  await ghiVet(client, HD_NHA, vet(nha), gt, actorId);
  const gon = (ds) => ds.map((r) => ({ id: r.id, ma_tem: r.ma_tem }));
  return { an: gon(an), nha: gon(nha) };
}

// SỬA TEM ĐỔI CỜ BTP TRƯỚC (22/12/2026 — Danh sách tem in › Sửa, chọn Thường / BTP trước / BTP cuối). Gọi trong transaction
//   `suaTem` SAU khi đã ghi `tem.btp_truoc` mới; nơi gọi đã chặn tem có sổ cái (chưa KCS mới đổi được).
//   · Thành BTP trước ⇒ ẩn khỏi KCS y như lúc in (`cong_doan_dau`, `DA_KHO` ⇒ `CHO_CD_SAU`), vết `nguon` = `BTP_TRUOC`.
//   · Bỏ BTP trước ⇒ nhả về KCS (`CHO_CD_SAU` ⇒ `DA_KHO`) — TRỪ tem vẫn thuộc diện ẩn theo luồng kiếng ủi (`anCongDoanDauSql`).
//   Trả { an | nha: [{ id, ma_tem }] }.
async function doiBtpTruocTx(client, temId, laBtpTruoc, { lyDo = null, actorId = null } = {}) {
  const { rows } = await client.query(mot(laBtpTruoc
    ? `UPDATE tem t SET cong_doan_dau = true, trang_thai = CASE WHEN t.trang_thai = 'DA_KHO' THEN 'CHO_CD_SAU' ELSE t.trang_thai END,
          updated_by = $2, updated_date = CURRENT_TIMESTAMP
        FROM tem c WHERE c.id = t.id AND t.id = $1 AND t.tem_goc_id IS NULL AND t.trang_thai <> 'HUY'
          AND NOT COALESCE(t.cong_doan_dau, false) AND ${soCaiTrongSql('t')}
       RETURNING t.id, t.ma_tem, c.trang_thai AS tt_cu, false AS cdd_cu`
    : `UPDATE tem t SET cong_doan_dau = false, trang_thai = CASE WHEN t.trang_thai = 'CHO_CD_SAU' THEN 'DA_KHO' ELSE t.trang_thai END,
          updated_by = $2, updated_date = CURRENT_TIMESTAMP
        FROM tem c, phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
       WHERE c.id = t.id AND t.id = $1 AND ps.id = t.phieu_san_xuat_id AND t.tem_goc_id IS NULL AND t.trang_thai <> 'HUY'
          AND COALESCE(t.cong_doan_dau, false) AND ${soCaiTrongSql('t')} AND NOT ${anCongDoanDauSql('ls')}
       RETURNING t.id, t.ma_tem, c.trang_thai AS tt_cu, true AS cdd_cu`), [temId, actorId]);
  const ds = rows.map((r) => ({ ...r, trang_thai_cu: r.tt_cu }));
  await ghiVet(client, laBtpTruoc ? HD_AN : HD_NHA, ds, laBtpTruoc
    ? { nguon: NGUON_BTP_TRUOC, ly_do: `Sửa tem thành BTP trước — chỉ kiểm tem BTP cuối${lyDo ? ` (${lyDo})` : ''}` }
    : { nguon: 'SUA_TEM_BO_BTP_TRUOC', ly_do: `Sửa tem bỏ BTP trước${lyDo ? ` (${lyDo})` : ''}` }, actorId);
  const gon = rows.map((r) => ({ id: r.id, ma_tem: r.ma_tem }));
  return laBtpTruoc ? { an: gon, nha: [] } : { an: [], nha: gon };
}

// ADMIN MỞ LẠI 1 tem đã ẩn (controller chỉ cho '*'). Lý do bắt buộc.
async function moLai(temId, lyDoVao, actorId) {
  const lyDo = String(lyDoVao || '').trim();
  if (!lyDo) throw new AppError('Nhập lý do mở lại tem vào KCS', { status: 422, errorCode: 'NO_LY_DO' });
  return withTransaction(async (client) => {
    const { rows: [t] } = await client.query(
      'SELECT id, ma_tem, trang_thai, tem_goc_id, COALESCE(cong_doan_dau, false) AS cdd FROM tem WHERE id = $1 FOR UPDATE', [temId]);
    if (!t) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
    if (t.tem_goc_id) throw new AppError('Chỉ mở lại tem gốc', { status: 409, errorCode: 'KHONG_PHAI_TEM_GOC' });
    if (t.trang_thai === 'HUY') throw new AppError('Tem đã hủy', { status: 409, errorCode: 'TEM_HUY' });
    if (!t.cdd) throw new AppError(`Tem ${t.ma_tem} không bị ẩn khỏi KCS`, { status: 409, errorCode: 'KHONG_AN' });
    const { rows: [m] } = await client.query(mot(`UPDATE tem SET cong_doan_dau = false,
         trang_thai = CASE WHEN trang_thai = 'CHO_CD_SAU' THEN 'DA_KHO' ELSE trang_thai END, updated_by = $2, updated_date = CURRENT_TIMESTAMP
       WHERE id = $1 RETURNING trang_thai`), [temId, actorId]);
    await ghiVet(client, HD_MO, [{ id: t.id, ma_tem: t.ma_tem, trang_thai_cu: t.trang_thai, cdd_cu: true }],
      { ly_do: lyDo, trang_thai_moi: m.trang_thai }, actorId);
    return { tem_id: t.id, ma_tem: t.ma_tem, trang_thai: m.trang_thai };
  });
}

// Tem đang ẩn của danh sách (Danh sách tem in): lý do ẩn gần nhất — { tem_id: { boi_ma_tem, cong_doan, nguon, luc } }.
async function lyDoAn(temIds) {
  if (!temIds || !temIds.length) return {};
  const { rows } = await query(mot(`SELECT DISTINCT ON (a.id_ban_ghi) a.id_ban_ghi AS tem_id, a.gia_tri_moi->>'boi_ma_tem' AS boi_ma_tem,
       a.gia_tri_moi->>'cong_doan_boi' AS cong_doan_boi, a.gia_tri_moi->>'nguon' AS nguon, a.thoi_gian AS luc
     FROM audit_log a WHERE a.ten_bang = 'tem' AND a.hanh_dong = '${HD_AN}' AND a.id_ban_ghi = ANY($1::text[])
     ORDER BY a.id_ban_ghi, a.thoi_gian DESC`), [temIds.map(String)]);
  return Object.fromEntries(rows.map((r) => [r.tem_id, r]));
}

module.exports = {
  HD_AN, HD_MO, HD_NHA, NGUON_CD_DAU, NGUON_BTP_TRUOC, NGUON_EP_CO_IN, LUONG_AN_CD_DAU, anCongDoanDauSql, anSauKcsTx, anKhiInTx, xetLaiTx, dongBoTheoLuongTx, doiBtpTruocTx, moLai, lyDoAn, coKcsCongDoanKhacSql,
};
