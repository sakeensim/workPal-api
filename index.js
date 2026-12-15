require('dotenv').config()
const express = require('express')
const cors = require('cors')
const morgan = require('morgan')

require('./utils/resetDayOffCron')
require('./utils/history-snapshot-cron')
const app = express()
const prisma = require('./configs/prisma')

// Start opening the shared pool while Express loads the routers.
prisma.$connect().catch(error => {
  console.error('Database startup connection failed:', error.code || error.name)
})

app.set("trust proxy", true)

const handlesErrors = require('./middleware/error')

// Import Router
const authRouter = require('./routes/auth-route')
const userRouter = require('./routes/user-route')
const adminRouter = require('./routes/admin-route')

// Middleware
app.use(cors({ maxAge: 600 }))
app.use(morgan('dev'))
app.use(express.json({ limit: '10mb' }))

// Routing
app.use('/', authRouter)
app.use('/', userRouter)
app.use('/', adminRouter)

// Error
app.use(handlesErrors)

const PORT = 9191

app.listen(PORT, () =>
  console.log(`Server is running on ${PORT}`)
)