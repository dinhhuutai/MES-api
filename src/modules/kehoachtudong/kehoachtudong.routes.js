'use strict';

const express = require('express');
const auth = require('../../middlewares/auth');
const rbac = require('../../middlewares/rbac');
const asyncHandler = require('../../utils/asyncHandler');
const AppError = require('../../utils/AppError');
const { ok, created } = require('../../utils/response');
const svc = require('./kehoachtudong.service');

// KẾ HOẠCH TỰ ĐỘNG (khu Máy) — quyền `KE_HOACH_TU_DONG` (mig 142: gán IT; ADMIN có '*').
const router = express.Router();
router.use(auth, rbac('KE_HOACH_TU_DONG'));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const laUuid = (v) => UUID_RE.test(String(v || ''));
const hsktId = (req) => {
  const id = (req.body || {}).hsktId;
  if (!laUuid(id)) throw new AppError('Phần in chưa có hồ sơ kỹ thuật', { status: 422, errorCode: 'INVALID_ID' });
  return id;
};

router.get('/', asyncHandler(async (req, res) => ok(res, await svc.layDuLieu())));
router.put('/cai-dat', asyncHandler(async (req, res) => ok(res, await svc.luuCaiDat(req.body, req.user.id), 'Đã lưu cài đặt')));
// SL release mỗi ngày của phần in × công đoạn (khoa = [...] lấy từ `khoa_ngay`, soLuong null = bỏ).
router.put('/sl-ngay', asyncHandler(async (req, res) => ok(res, await svc.datSlNgay(req.body, req.user.id), 'Đã lưu số lượng mỗi ngày')));
// Quét QR code phần / tem / LSX / HSKT → các công đoạn của phần in + kế hoạch.
router.get('/phan-in', asyncHandler(async (req, res) => ok(res, await svc.traPhanIn(req.query.ma))));
router.put('/dinh-muc', asyncHandler(async (req, res) => {
  const { may, vong, vai } = req.body || {};
  return ok(res, await svc.nhapDinhMuc({ hsktId: hsktId(req), may, vong, vai }, req.user.id), 'Đã lưu định mức');
}));
router.post('/lay-dinh-muc', asyncHandler(async (req, res) => ok(res, await svc.layLaiTuErp(hsktId(req), req.user.id), 'Đã lấy định mức từ ERP')));
router.post('/xac-nhan', asyncHandler(async (req, res) => {
  const { dotVaiIds } = req.body || {};
  if (!Array.isArray(dotVaiIds) || !dotVaiIds.length || !dotVaiIds.every(laUuid)) {
    throw new AppError('Chọn ít nhất một đợt vải', { status: 422, errorCode: 'NO_DOT_VAI' });
  }
  return created(res, await svc.xacNhan(req.body, req.user.id), 'Đã xác nhận kế hoạch');
}));

// Kế hoạch đã xác nhận: loai = 'LENH' (lệnh chưa chạy) | 'TAM' (kế hoạch tạm).
const keHoach = (req) => {
  const { loai, id } = req.params;
  if (!['LENH', 'TAM'].includes(loai) || !laUuid(id)) throw new AppError('Kế hoạch không hợp lệ', { status: 422, errorCode: 'INVALID_ID' });
  return { loai, id };
};
router.put('/ke-hoach/:loai/:id', asyncHandler(async (req, res) => ok(res, await svc.suaKeHoach(keHoach(req), req.body || {}, req.user.id), 'Đã lưu kế hoạch')));
router.post('/ke-hoach/:loai/:id/huy', asyncHandler(async (req, res) => ok(res, await svc.huyKeHoach(keHoach(req), req.body || {}, req.user.id), 'Đã hủy kế hoạch')));

module.exports = router;
