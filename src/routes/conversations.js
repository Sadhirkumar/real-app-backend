const express = require('express');
const multer = require('multer');
const Conversation = require('../models/Conversation');
const User = require('../models/User');
const { requireAuth } = require('../middleware/requireAuth');
const { getIo } = require('../sockets/io');

const router = express.Router();
router.use(requireAuth);

const avatarStorage = multer.memoryStorage();
const avatarUpload = multer({ storage: avatarStorage, limits: { fileSize: 5 * 1024 * 1024 } });

function fileToDataUrl(file) {
  return `data:${file.mimetype};base64,${file.buffer.toString('base64')}`;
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

async function emitConversationSnapshot(conversationId) {
  const populated = await Conversation.findById(conversationId).populate('members', 'username avatar').lean();
  if (!populated) return null;
  const payload = mapConversation(populated);
  const io = getIo();
  if (io) {
    (populated.members || []).forEach((m) => {
      const id = (m._id || m).toString();
      io.to(`user:${id}`).emit('conversation:update', payload);
    });
  }
  return payload;
}

router.get('/', async (req, res) => {
  const userId = req.user.id;
  const convs = await Conversation.find({ members: userId })
    .sort({ lastMessageAt: -1, updatedAt: -1 })
    .populate('members', 'username avatar')
    .lean();

  return res.json({ conversations: convs.map(mapConversation) });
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
    return res.json({ conversation: mapConversation(existing) });
  }

  const created = await Conversation.create({ type: 'dm', members: ids });
  const populated = await Conversation.findById(created._id).populate('members', 'username avatar').lean();
  const io = getIo();
  if (io) {
    const convPayload = mapConversation(populated);
    ids.forEach((id) => io.to(`user:${id}`).emit('conversation:new', convPayload));
  }
  return res.status(201).json({ conversation: mapConversation(populated) });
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

  const created = await Conversation.create({ type: 'group', name, members: unique, adminIds: [userId] });
  const populated = await Conversation.findById(created._id).populate('members', 'username avatar').lean();
  const io = getIo();
  if (io) {
    const convPayload = mapConversation(populated);
    unique.forEach((id) => io.to(`user:${id}`).emit('conversation:new', convPayload));
  }
  return res.status(201).json({ conversation: mapConversation(populated) });
});

router.put('/:id/name', async (req, res) => {
  const userId = req.user.id;
  const nameRaw = req.body?.name;
  const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
  if (name.length < 2) return res.status(400).json({ error: 'Group name too short' });
  if (name.length > 64) return res.status(400).json({ error: 'Group name too long' });

  const conv = await Conversation.findById(req.params.id);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  if (conv.type !== 'group') return res.status(400).json({ error: 'Only groups can be renamed' });

  const adminIds = conv.adminIds?.length ? conv.adminIds.map(String) : [conv.members[0]?.toString()].filter(Boolean);
  if (!adminIds.includes(userId)) return res.status(403).json({ error: 'Only group admins can rename the group' });

  conv.name = name;
  await conv.save();
  const conversation = await emitConversationSnapshot(conv._id);
  return res.json({ conversation });
});

router.post('/:id/members', async (req, res) => {
  const userId = req.user.id;
  const conv = await Conversation.findById(req.params.id);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  if (conv.type !== 'group') return res.status(400).json({ error: 'Only groups can have members added' });

  const adminIds = conv.adminIds?.length ? conv.adminIds.map(String) : [conv.members[0]?.toString()].filter(Boolean);
  if (!adminIds.includes(userId)) return res.status(403).json({ error: 'Only group admins can add members' });

  const memberId = typeof req.body?.memberId === 'string' ? req.body.memberId : '';
  if (!memberId) return res.status(400).json({ error: 'Missing memberId' });
  const user = await User.findById(memberId).select('_id').lean();
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (conv.members.map(String).includes(memberId)) return res.status(400).json({ error: 'User is already in the group' });

  conv.members.push(memberId);
  await conv.save();
  const conversation = await emitConversationSnapshot(conv._id);
  return res.json({ conversation });
});

router.delete('/:id/members/:memberId', async (req, res) => {
  const userId = req.user.id;
  const memberId = req.params.memberId;
  const conv = await Conversation.findById(req.params.id);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  if (conv.type !== 'group') return res.status(400).json({ error: 'Only groups can have members removed' });

  const adminIds = conv.adminIds?.length ? conv.adminIds.map(String) : [conv.members[0]?.toString()].filter(Boolean);
  if (!adminIds.includes(userId)) return res.status(403).json({ error: 'Only group admins can remove members' });
  if (memberId === userId) return res.status(400).json({ error: 'Admin cannot remove themselves' });
  if (!conv.members.map(String).includes(memberId)) return res.status(404).json({ error: 'User is not in the group' });

  conv.members = conv.members.filter((id) => id.toString() !== memberId);
  conv.adminIds = (conv.adminIds || []).filter((id) => id.toString() !== memberId);
  await conv.save();
  const conversation = await emitConversationSnapshot(conv._id);

  const io = getIo();
  if (io) io.to(`user:${memberId}`).emit('conversation:removed', { id: conv._id.toString() });
  return res.json({ conversation });
});

router.put('/:id/admins/:memberId', async (req, res) => {
  const userId = req.user.id;
  const memberId = req.params.memberId;
  const conv = await Conversation.findById(req.params.id);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  if (conv.type !== 'group') return res.status(400).json({ error: 'Only groups can have admins' });

  const adminIds = conv.adminIds?.length ? conv.adminIds.map(String) : [conv.members[0]?.toString()].filter(Boolean);
  if (!adminIds.includes(userId)) return res.status(403).json({ error: 'Only group admins can make admins' });
  if (!conv.members.map(String).includes(memberId)) return res.status(404).json({ error: 'User is not in the group' });
  if (adminIds.includes(memberId)) return res.status(400).json({ error: 'User is already an admin' });

  conv.adminIds = Array.from(new Set([...adminIds, memberId]));
  await conv.save();
  const conversation = await emitConversationSnapshot(conv._id);
  return res.json({ conversation });
});

router.delete('/:id/admins/:memberId', async (req, res) => {
  const userId = req.user.id;
  const memberId = req.params.memberId;
  const conv = await Conversation.findById(req.params.id);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  if (conv.type !== 'group') return res.status(400).json({ error: 'Only groups can have admins' });

  const adminIds = conv.adminIds?.length ? conv.adminIds.map(String) : [conv.members[0]?.toString()].filter(Boolean);
  if (!adminIds.includes(userId)) return res.status(403).json({ error: 'Only group admins can remove admins' });
  if (!adminIds.includes(memberId)) return res.status(400).json({ error: 'User is not an admin' });
  if (adminIds.length <= 1) return res.status(400).json({ error: 'Group must have at least one admin' });

  conv.adminIds = adminIds.filter((id) => id !== memberId);
  await conv.save();
  const conversation = await emitConversationSnapshot(conv._id);
  return res.json({ conversation });
});

router.put('/:id/avatar', avatarUpload.single('avatar'), async (req, res) => {
  const userId = req.user.id;
  const conv = await Conversation.findById(req.params.id);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  if (conv.type !== 'group') return res.status(400).json({ error: 'Only groups can have a profile photo' });
  if (!conv.members.map(String).includes(userId)) return res.status(403).json({ error: 'Not a member' });
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  const avatarUrl = fileToDataUrl(req.file);
  await Conversation.updateOne({ _id: conv._id }, { $set: { avatar: avatarUrl } });

  const io = getIo();
  if (io) {
    const payload = { id: conv._id.toString(), avatar: avatarUrl };
    conv.members.map(String).forEach((id) => io.to(`user:${id}`).emit('conversation:update', payload));
  }

  return res.json({ avatar: avatarUrl });
});

module.exports = router;
