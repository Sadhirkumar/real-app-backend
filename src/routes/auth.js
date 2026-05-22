const express = require('express');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const User = require('../models/User');
const Conversation = require('../models/Conversation');
const { signToken } = require('../utils/auth');
const { requireAuth } = require('../middleware/requireAuth');
const { getIo } = require('../sockets/io');

const router = express.Router();

const avatarStorage = multer.memoryStorage();
const avatarUpload = multer({ storage: avatarStorage, limits: { fileSize: 5 * 1024 * 1024 } });

function fileToDataUrl(file) {
  return `data:${file.mimetype};base64,${file.buffer.toString('base64')}`;
}

function mapUser(user) {
  return {
    id: user._id.toString(),
    username: user.username,
    avatar: user.avatar || null,
    statusLabel: user.statusLabel || 'Available',
    customStatus: user.customStatus || '',
  };
}

function mapConversation(c) {
  const members = (c.members || []).map((m) => ({
    id: m._id.toString(),
    username: m.username,
    avatar: m.avatar || null,
  }));
  const adminIds = (c.adminIds?.length ? c.adminIds : c.type === 'group' && c.members?.[0] ? [c.members[0]._id || c.members[0]] : [])
    .map((id) => id.toString());
  return {
    id: c._id.toString(),
    type: c.type,
    name: c.name || null,
    avatar: c.avatar || null,
    members,
    adminIds,
    lastMessageAt: c.lastMessageAt || null,
    updatedAt: c.updatedAt,
    createdAt: c.createdAt,
  };
}

async function emitProfileConversationUpdates(userId) {
  const io = getIo();
  if (!io) return;
  const convs = await Conversation.find({ members: userId }).populate('members', 'username avatar').lean();
  convs.forEach((conv) => {
    const payload = mapConversation(conv);
    (conv.members || []).forEach((member) => {
      io.to(`user:${(member._id || member).toString()}`).emit('conversation:update', payload);
    });
  });
}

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
  return res.status(201).json({ token, user: mapUser(user) });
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
  return res.json({ token, user: mapUser(user) });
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
  const avatarUrl = fileToDataUrl(req.file);
  const user = await User.findByIdAndUpdate(
    req.user.id,
    { $set: { avatar: avatarUrl } },
    { new: true }
  );
  if (!user) return res.status(404).json({ error: 'Not found' });
  await emitProfileConversationUpdates(req.user.id);
  return res.json({ avatar: avatarUrl, user: mapUser(user) });
});

router.put('/status-profile', requireAuth, async (req, res) => {
  const allowedStatuses = new Set(['Available', 'Busy', 'Away', 'Do not disturb', 'Invisible']);
  const statusLabelRaw = typeof req.body?.statusLabel === 'string' ? req.body.statusLabel.trim() : 'Available';
  const customStatusRaw = typeof req.body?.customStatus === 'string' ? req.body.customStatus.trim() : '';
  const statusLabel = allowedStatuses.has(statusLabelRaw) ? statusLabelRaw : 'Available';
  const customStatus = customStatusRaw.slice(0, 80);

  const user = await User.findByIdAndUpdate(
    req.user.id,
    { $set: { statusLabel, customStatus } },
    { new: true }
  );
  if (!user) return res.status(404).json({ error: 'Not found' });
  return res.json({ user: mapUser(user) });
});

// Get own profile (to refresh avatar after login)
router.get('/me', requireAuth, async (req, res) => {
  const user = await User.findById(req.user.id).lean();
  if (!user) return res.status(404).json({ error: 'Not found' });
  return res.json({ user: mapUser(user) });
});

module.exports = router;
