const prisma = require('../configs/prisma')
const { previewMonthlyDayOff, repairMonthlyDayOff } = require('../services/monthly-day-off')

exports.preview = async (req, res, next) => {
  try {
    const owner = await prisma.employees.findFirst({
      where: { id: Number(req.user.id), role: 'OWNER', isActive: true, isDeleted: false },
      select: { id: true },
    })
    if (!owner) return res.status(403).json({ message: 'เฉพาะเจ้าของร้านที่ยังใช้งานอยู่' })
    res.set('Cache-Control', 'no-store')
    res.json(await previewMonthlyDayOff())
  } catch (error) { next(error) }
}

exports.repair = async (req, res, next) => {
  try {
    const id = Number(req.params.id)
    const { period, version } = req.body || {}
    if (!Number.isSafeInteger(id) || id <= 0 || typeof version !== 'string') {
      return res.status(400).json({ message: 'ข้อมูลยืนยันไม่ครบถ้วน' })
    }
    res.json(await repairMonthlyDayOff(id, Number(req.user.id), period, version))
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ message: error.message })
    next(error)
  }
}
