const express = require('express');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const path = require('path');
const User = require('../models/User');
const { signToken } = require('../utils/auth');
const { requireAuth } = require('../middleware/requireAuth');

const router = express.Router();

const avatarStorage = multer.diskStorage({
  destination: path.join(process.cwd(), 'uploads'),
  filename: (req, file, cb) => cb(null, `${Date.now()}_avatar_${file.originalname.replace(/\s/g, '_')}`),
});
const avatarUpload = multer({ storage: avatarStorage, limits: { fileSize: 5 * 1024 * 1024 } });

router.post('/register', async (req, res) => {
  const usernameRaw = req.body?.username;
  const passwordRaw = req.body?.password;
  const username = typeof usernameRaw === 'string' ? usernameRaw.trim() : '';
  const password = typeof passwordRaw === 'string' ? passwordRaw : '';

  if (username.length < 2) return res.status(400).json({ error: 'Username too short' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });

  const existing = await User.findOne({ username }).lean();
  if (existing) return res.status(409).json({ error: 'Username already exists' });

  const passwordHash = await bcrypt.hash(password, 10);
  const user = await User.create({ username, passwordHash });

  const token = signToken({ userId: user._id.toString(), username: user.username }, process.env.JWT_SECRET);
  return res.status(201).json({ token, user: { id: user._id.toString(), username: user.username, avatar: user.avatar || null } });
});

router.post('/login', async (req, res) => {
  const usernameRaw = req.body?.username;
  const passwordRaw = req.body?.password;
  const username = typeof usernameRaw === 'string' ? usernameRaw.trim() : '';
  const password = typeof passwordRaw === 'string' ? passwordRaw : '';

  if (username.length < 2) return res.status(400).json({ error: 'Invalid credentials' });
  if (!password) return res.status(400).json({ error: 'Invalid credentials' });

  const user = await User.findOne({ username }).select('+passwordHash');
  if (!user) return res.status(401).json({ error: 'Invalid credentials' });

  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) return res.status(401).json({ error: 'Invalid credentials' });

  const token = signToken({ userId: user._id.toString(), username: user.username }, process.env.JWT_SECRET);
  return res.json({ token, user: { id: user._id.toString(), username: user.username, avatar: user.avatar || null } });
});

router.get('/users', requireAuth, async (req, res) => {
  const q = (req.query.q || '').toString().trim();
  const limit = Math.min(20, Number(req.query.limit || 20) || 20);
  const filter = q ? { username: new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') } : {};
  const users = await User.find(filter).sort({ username: 1 }).limit(limit).lean();
  const meId = req.user.id;
  return res.json({
    users: users
      .filter((u) => u._id.toString() !== meId)
      .map((u) => ({ id: u._id.toString(), username: u.username, avatar: u.avatar || null })),
  });
});

// Upload/change own avatar
router.put('/avatar', requireAuth, avatarUpload.single('avatar'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const avatarUrl = `/uploads/${req.file.filename}`;
  await User.updateOne({ _id: req.user.id }, { $set: { avatar: avatarUrl } });
  return res.json({ avatar: avatarUrl });
});

// Get own profile (to refresh avatar after login)
router.get('/me', requireAuth, async (req, res) => {
  const user = await User.findById(req.user.id).lean();
  if (!user) return res.status(404).json({ error: 'Not found' });
  return res.json({ user: { id: user._id.toString(), username: user.username, avatar: user.avatar || null } });
});

module.exports = router;

