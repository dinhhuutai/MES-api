'use strict';

const express = require('express');
const auth = require('../../middlewares/auth');
const rbac = require('../../middlewares/rbac');
const asyncHandler = require('../../utils/asyncHandler');
const AppError = require('../../utils/AppError');
const { ok } = require('../../utils/response');
const { khoangNgayTuQuery } = require('../../utils/khoangNgay');
const svc = require('./baoCaoTongFinish');

// MODULE FINISH (mig 140) — Báo cáo tổng finish + điều phối chưa finish. Danh sách đã finish dùng lại API
//   `/api/quality/oqc/finish-list` (đã nhận `FINISH_VIEW`). Quyền gương FE `constants/modules.js`.
const router = express.Router();
router.use(auth);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idPhanIn = (req) => {
  const id = String(req.params.phanInId || '');
  if (!UUID_RE.test(id)) throw new AppError('Mã phần in không hợp lệ', { status: 400, errorCode: 'INVALID_ID' });
  return id;
};

router.get('/bao-cao-tong', rbac('FINISH_VIEW'), asyncHandler(async (req, res) => {
  const { tu, den } = khoangNgayTuQuery(req.query, 93);
  return ok(res, await svc.baoCaoTongFinish(tu, den));
}));
// Báo cáo tổng DONE DELIVERY (11/12/2026 — trang đầu module DONE, `delivery/baoCaoTongDone.js`).
router.get('/done/bao-cao-tong', rbac('DONE_VIEW'), asyncHandler(async (req, res) => {
  const { tu, den } = khoangNgayTuQuery(req.query, 93);
  return ok(res, await require('../delivery/baoCaoTongDone').baoCaoTongDone(tu, den));
}));
router.get('/phan-in/:phanInId/dot-vai', rbac('FINISH_VIEW', 'DONE_VIEW'),
  asyncHandler(async (req, res) => ok(res, await svc.dotVaiPhanIn(idPhanIn(req)))));
router.get('/dieu-phoi/:phanInId/lich-su', rbac('FINISH_VIEW'),
  asyncHandler(async (req, res) => ok(res, await svc.lichSuDieuPhoi(idPhanIn(req)))));
router.put('/dieu-phoi/:phanInId', rbac('FINISH_DIEU_PHOI'),
  asyncHandler(async (req, res) => ok(res, await svc.luuDieuPhoi(idPhanIn(req), req.body, req.user.id), 'Đã lưu điều phối')));

module.exports = router;
