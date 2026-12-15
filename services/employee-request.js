const prisma = require('../configs/prisma')
const { getBangkokMonthRange } = require('../utils/bangkok')

// Serialize balance checks and writes for this employee only. This must be
// the first read in the MySQL transaction, before establishing its snapshot.
const withEmployeeLock = (employeeId, work) => prisma.$transaction(async (tx) => {
  await tx.$queryRaw`SELECT id FROM Employees WHERE id = ${employeeId} FOR UPDATE`
  return work(tx)
})

const getUsedAdvance = async (db, employeesId, date) => {
  const { start, end } = getBangkokMonthRange(date)
  const { _sum } = await db.advanceSalary.aggregate({
    where: {
      employeesId,
      status: { in: ['PENDING', 'APPROVED'] },
      requestDate: { gte: start, lte: end },
    },
    _sum: { amount: true },
  })
  return Number(_sum.amount || 0)
}

module.exports = { withEmployeeLock, getUsedAdvance }
