const express = require('express');
const Conversation = require('../models/Conversation');
const User = require('../models/User');
const { requireAuth } = require('../middleware/requireAuth');
const { getIo } = require('../sockets/io');

const router = express.Router();
router.use(requireAuth);

router.get('/', async (req, res) => {
  const userId = req.user.id;
  const convs = await Conversation.find({ members: userId })
    .sort({ lastMessageAt: -1, updatedAt: -1 })
    .populate('members', 'username avatar')
    .lean();

  const mapped = convs.map((c) => {
    const members = (c.members || []).map((m) => ({ id: m._id.toString(), username: m.username, avatar: m.avatar || null }));
    return {
      id: c._id.toString(),
      type: c.type,
      name: c.name || null,
      members,
      lastMessageAt: c.lastMessageAt || null,
      updatedAt: c.updatedAt,
      createdAt: c.createdAt,
    };
  });

  return res.json({ conversations: mapped });
});

router.post('/dm', async (req, res) => {
  const userId = req.user.id;
  const otherUsernameRaw = req.body?.username;
  const otherUsername = typeof otherUsernameRaw === 'string' ? otherUsernameRaw.trim() : '';
  if (otherUsername.length < 2) return res.status(400).json({ error: 'Invalid username' });

  const other = await User.findOne({ username: otherUsername });
  if (!other) return res.status(404).json({ error: 'User not found' });
  if (other._id.toString() === userId) return res.status(400).json({ error: 'Cannot DM yourself' });

  const ids = [userId, other._id.toString()].sort();
  const existing = await Conversation.findOne({ type: 'dm', members: { $all: ids }, $expr: { $eq: [{ $size: '$members' }, 2] } })
    .populate('members', 'username avatar')
    .lean();

  if (existing) {
    return res.json({
      conversation: {
        id: existing._id.toString(),
        type: existing.type,
        name: existing.name || null,
        members: existing.members.map((m) => ({ id: m._id.toString(), username: m.username, avatar: m.avatar || null })),
        lastMessageAt: existing.lastMessageAt || null,
      },
    });
  }

  const created = await Conversation.create({ type: 'dm', members: ids });
  const populated = await Conversation.findById(created._id).populate('members', 'username avatar').lean();
  const io = getIo();
  if (io) {
    const convPayload = {
      id: populated._id.toString(),
      type: populated.type,
      name: populated.name || null,
      members: populated.members.map((m) => ({ id: m._id.toString(), username: m.username, avatar: m.avatar || null })),
      lastMessageAt: populated.lastMessageAt || null,
    };
    ids.forEach((id) => io.to(`user:${id}`).emit('conversation:new', convPayload));
  }
  return res.status(201).json({
    conversation: {
      id: populated._id.toString(),
      type: populated.type,
      name: populated.name || null,
      members: populated.members.map((m) => ({ id: m._id.toString(), username: m.username, avatar: m.avatar || null })),
      lastMessageAt: populated.lastMessageAt || null,
    },
  });
});

router.post('/group', async (req, res) => {
  const userId = req.user.id;
  const nameRaw = req.body?.name;
  const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
  if (name.length < 2) return res.status(400).json({ error: 'Group name too short' });

  const memberIdsRaw = Array.isArray(req.body?.memberIds) ? req.body.memberIds : [];
  const memberIds = memberIdsRaw.map(String).filter(Boolean);
  const unique = Array.from(new Set([userId, ...memberIds]));
  if (unique.length < 3) return res.status(400).json({ error: 'Group must have at least 3 members (including you)' });

  const created = await Conversation.create({ type: 'group', name, members: unique });
  const populated = await Conversation.findById(created._id).populate('members', 'username avatar').lean();
  const io = getIo();
  if (io) {
    const convPayload = {
      id: populated._id.toString(),
      type: populated.type,
      name: populated.name || null,
      members: populated.members.map((m) => ({ id: m._id.toString(), username: m.username, avatar: m.avatar || null })),
      lastMessageAt: populated.lastMessageAt || null,
    };
    unique.forEach((id) => io.to(`user:${id}`).emit('conversation:new', convPayload));
  }
  return res.status(201).json({
    conversation: {
      id: populated._id.toString(),
      type: populated.type,
      name: populated.name || null,
      members: populated.members.map((m) => ({ id: m._id.toString(), username: m.username, avatar: m.avatar || null })),
      lastMessageAt: populated.lastMessageAt || null,
    },
  });
});

module.exports = router;

