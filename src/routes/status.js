const express = require('express');
const Status = require('../models/Status');
const Conversation = require('../models/Conversation');
const { requireAuth } = require('../middleware/requireAuth');

const router = express.Router();
router.use(requireAuth);

// Get statuses from contacts (people you share a conversation with)
router.get('/', async (req, res) => {
  try {
    const userId = req.user.id;
    // Find all users this person has conversations with
    const convs = await Conversation.find({ members: userId }).select('members').lean();
    const contactIds = new Set();
    convs.forEach(c => c.members.map(String).forEach(m => contactIds.add(m)));
    contactIds.add(userId); // include own statuses

    const statuses = await Status.find({
      userId: { $in: Array.from(contactIds) },
      expiresAt: { $gt: new Date() },
    })
      .populate('userId', 'username')
      .populate('viewers', 'username')
      .sort({ createdAt: -1 })
      .lean();

    // Group by user
    const grouped = {};
    statuses.forEach(s => {
      const uid = s.userId._id.toString();
      if (!grouped[uid]) grouped[uid] = { userId: uid, username: s.userId.username, statuses: [] };
      const viewerMap = new Map();
      (s.viewers || []).forEach((viewer) => {
        if (!viewer) return;
        const viewerId = String(viewer._id || viewer.id || viewer).trim();
        if (!viewerId || viewerId === 'undefined' || viewerId === 'null') return;
        if (!viewerMap.has(viewerId)) {
          viewerMap.set(viewerId, {
            id: viewerId,
            username: viewer.username || 'Unknown user',
          });
        }
      });
      const viewers = Array.from(viewerMap.values());
      grouped[uid].statuses.push({
        id: s._id.toString(),
        type: s.type,
        content: s.content,
        caption: s.caption,
        bgColor: s.bgColor,
        viewed: viewers.some((viewer) => viewer.id === userId),
        viewers,
        viewCount: viewers.length,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
      });
    });

    return res.json({ statuses: Object.values(grouped) });
  } catch (e) {
    return res.status(500).json({ error: 'Server error' });
  }
});

// Create a new status
router.post('/', async (req, res) => {
  try {
    const userId = req.user.id;
    const { type, content, caption, bgColor } = req.body;
    if (!type || !content) return res.status(400).json({ error: 'Missing type or content' });
    if (!['text', 'image', 'video'].includes(type)) return res.status(400).json({ error: 'Invalid type' });

    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
    const status = await Status.create({
      userId,
      type,
      content,
      caption: caption || '',
      bgColor: bgColor || '#1a1a2e',
      expiresAt,
    });

    return res.status(201).json({
      status: {
        id: status._id.toString(),
        userId,
        type: status.type,
        content: status.content,
        caption: status.caption,
        bgColor: status.bgColor,
        viewed: false,
        viewCount: 0,
        createdAt: status.createdAt,
        expiresAt: status.expiresAt,
      },
    });
  } catch (e) {
    return res.status(500).json({ error: 'Server error' });
  }
});

// Mark a status as viewed
router.post('/:id/view', async (req, res) => {
  try {
    const userId = req.user.id;
    const status = await Status.findOneAndUpdate(
      { _id: req.params.id, expiresAt: { $gt: new Date() } },
      { $addToSet: { viewers: userId } },
      { new: true }
    );
    if (!status) return res.status(404).json({ error: 'Status not found' });

    // Persist deduplicated viewers (fixes legacy duplicate entries)
    const uniqueViewerIds = [...new Set((status.viewers || []).map((v) => String(v._id || v)))];
    if (uniqueViewerIds.length !== (status.viewers || []).length) {
      status.viewers = uniqueViewerIds;
      await status.save();
    }

    return res.json({ ok: true });
  } catch (e) {
    return res.status(500).json({ error: 'Server error' });
  }
});

// Delete own status
router.delete('/:id', async (req, res) => {
  try {
    const userId = req.user.id;
    const status = await Status.findById(req.params.id);
    if (!status) return res.status(404).json({ error: 'Status not found' });
    if (status.userId.toString() !== userId) return res.status(403).json({ error: 'Forbidden' });
    await status.deleteOne();
    return res.json({ ok: true });
  } catch (e) {
    return res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
