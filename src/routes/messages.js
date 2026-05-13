const express = require('express');
const mongoose = require('mongoose');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const { requireAuth } = require('../middleware/requireAuth');

const router = express.Router();
router.use(requireAuth);

router.get('/:conversationId', async (req, res) => {
  const { conversationId } = req.params;
  if (!mongoose.isValidObjectId(conversationId)) return res.status(400).json({ error: 'Invalid conversationId' });

  const conv = await Conversation.findById(conversationId).lean();
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  if (!conv.members.map(String).includes(req.user.id)) return res.status(403).json({ error: 'Not a member' });

  const limit = Math.min(100, Number(req.query.limit || 50) || 50);
  const before = req.query.before ? new Date(req.query.before.toString()) : null;
  const filter = { conversationId };
  if (before && !Number.isNaN(before.getTime())) filter.createdAt = { $lt: before };

  const msgs = await Message.find(filter)
    .sort({ createdAt: -1 })
    .limit(limit)
    .populate('senderId', 'username')
    .populate({
      path: 'replyTo',
      select: 'kind text file senderId createdAt deletedAt',
      populate: { path: 'senderId', select: 'username' },
    })
    .lean();
  msgs.reverse();

  return res.json({
    messages: msgs.map((m) => ({
      id: m._id.toString(),
      conversationId: m.conversationId.toString(),
      senderId: (m.senderId?._id || m.senderId).toString(),
      senderUsername: m.senderId?.username || null,
      kind: m.kind || 'text',
      text: m.text,
      file: m.file || null,
      replyTo: m.replyTo
        ? {
            id: m.replyTo._id.toString(),
            kind: m.replyTo.kind || 'text',
            text: m.replyTo.text || '',
            file: m.replyTo.file || null,
            senderId: (m.replyTo.senderId?._id || m.replyTo.senderId).toString(),
            senderUsername: m.replyTo.senderId?.username || null,
            createdAt: m.replyTo.createdAt,
            deletedAt: m.replyTo.deletedAt || null,
          }
        : null,
      forwardedFrom: m.forwardedFrom || null,
      deletedAt: m.deletedAt || null,
      editedAt: m.editedAt || null,
      reactions: m.reactions || [],
      deliveredTo: (m.deliveredTo || []).map(String),
      seenBy: (m.seenBy || []).map(String),
      createdAt: m.createdAt,
    })),
  });
});

module.exports = router;

