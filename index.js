require('dotenv').config({ path: require('path').join(__dirname, '.env') });

const http = require('http');
const express = require('express');
const cors = require('cors');
const path = require('path');

const { connectDb } = require('./src/config/db');
const authRoutes = require('./src/routes/auth');
const conversationRoutes = require('./src/routes/conversations');
const messageRoutes = require('./src/routes/messages');
const uploadRoutes = require('./src/routes/uploads');
const statusRoutes = require('./src/routes/status');
const { setupSocket } = require('./src/sockets/setupSocket');

const PORT = Number(process.env.PORT || 5000);
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || 'http://localhost:5173';
const ALLOW_LOCALHOST = /^http:\/\/localhost:\d+$/;

async function main() {
  await connectDb(process.env.MONGO_URI);

  const app = express();
  // app.use(
  //   cors({
  //     origin(origin, cb) {
  //       if (!origin) return cb(null, true);
  //       if (origin === CLIENT_ORIGIN) return cb(null, true);
  //       if (ALLOW_LOCALHOST.test(origin)) return cb(null, true);
  //       return cb(new Error('Not allowed by CORS'));
  //     },
  //     credentials: true,
  //   })
  // );
  app.get("/",(req,res)=>{
    res.send("server is running successfully")
  })

  app.use(cors())
  app.use(express.json({ limit: '1mb' }));
  app.use('/uploads', express.static(path.join(process.cwd(), 'uploads')));

  app.get('/health', (req, res) => res.json({ ok: true }));
  app.use('/api/auth', authRoutes);
  app.use('/api/conversations', conversationRoutes);
  app.use('/api/messages', messageRoutes);
  app.use('/api/uploads', uploadRoutes);
  app.use('/api/status', statusRoutes);

  const server = http.createServer(app);
  setupSocket(server, { clientOrigin: CLIENT_ORIGIN });

  server.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`Server listening on http://localhost:${PORT}`);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      // eslint-disable-next-line no-console
      console.error(`Port ${PORT} is already in use. Kill the process using it and restart.`);
      process.exit(1);
    } else {
      throw err;
    }
  });
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});

