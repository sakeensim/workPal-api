const cron = require('node-cron')
const { resetMonthlyDayOff } = require('../services/monthly-day-off')
const { getBangkokDateString } = require('./bangkok')

let running = false
async function run() {
  const now = new Date()
  if (running || !getBangkokDateString(now).endsWith('-01')) return
  running = true
  try {
    const count = await resetMonthlyDayOff(now)
    console.log(`Monthly day off reset completed for ${count} employees`)
  } catch (error) {
    console.error('Cron reset error:', error.message)
  } finally {
    running = false
  }
}

// Retry on the first day only. A mid-month deployment never grants old balances.
cron.schedule('0 * 1 * *', run, { timezone: 'Asia/Bangkok' })
void run()
