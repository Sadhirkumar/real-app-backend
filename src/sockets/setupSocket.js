const { Server } = require('socket.io');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const User = require('../models/User');
const { verifyToken } = require('../utils/auth');
const { setIo } = require('./io');

// in-memory presence (per Node process)
const onlineCounts = new Map(); // userId -> number of active sockets
const typingTimers = new Map(); // key: `${convId}:${userId}` -> timeout
const groupCallRooms = new Map(); // conversationId -> Map(userId -> { id, username })

async function peerIdsForUser(userId) {
  const convs = await Conversation.find({ members: userId }).select('members').lean();
  const ids = new Set();
  convs.forEach((c) => (c.members || []).map(String).forEach((m) => (m !== userId ? ids.add(m) : null)));
  return Array.from(ids);
}

async function emitPresence(io, userId, payload) {
  const peers = await peerIdsForUser(userId);
  peers.forEach((peerId) => io.to(`user:${peerId}`).emit('presence:update', { userId, ...payload }));
}

function formatCallDuration(totalSeconds) {
  const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins >= 60) {
    const hours = Math.floor(mins / 60);
    const rest = mins % 60;
    return `${hours}:${String(rest).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function resetForwardedPollVotes(text) {
  const pMatch = text?.match(/^\[POLL\]([\s\S]*?)\[\/POLL\]$/);
  if (!pMatch) return text;

  try {
    const pollData = JSON.parse(pMatch[1]);
    if (!Array.isArray(pollData.options)) return text;
    const resetPollData = {
      ...pollData,
      _forwardReset: true,
      options: pollData.options.map((opt) => ({ ...opt, votes: [] })),
    };
    return `[POLL]${JSON.stringify(resetPollData)}[/POLL]`;
  } catch {
    return text;
  }
}

async function createCallLogMessage(io, { conversationId, actorId, actorUsername, peerId, callType, durationSeconds, status }) {
  if (!conversationId || !peerId) return null;
  const conv = await Conversation.findById(conversationId).lean();
  if (!conv) return null;
  const members = (conv.members || []).map(String);
  if (!members.includes(actorId) || !members.includes(String(peerId))) return null;

  const isAudio = callType === 'audio';
  const label = isAudio ? 'Voice call' : 'Video call';
  const text = status === 'rejected'
    ? `${label} declined`
    : `${label} ended - ${formatCallDuration(durationSeconds)}`;

  const msg = await Message.create({
    conversationId,
    senderId: actorId,
    kind: 'text',
    text,
    deliveredTo: [actorId],
    seenBy: [actorId],
  });
  await Conversation.updateOne({ _id: conversationId }, { $set: { lastMessageAt: msg.createdAt } });

  const payload = {
    id: msg._id.toString(),
    conversationId: msg.conversationId.toString(),
    senderId: msg.senderId.toString(),
    senderUsername: actorUsername,
    kind: msg.kind,
    text: msg.text,
    file: msg.file || null,
    replyTo: null,
    forwardedFrom: null,
    deletedAt: null,
    editedAt: null,
    reactions: [],
    deliveredTo: (msg.deliveredTo || []).map(String),
    seenBy: (msg.seenBy || []).map(String),
    createdAt: msg.createdAt,
  };

  io.to([`conv:${conversationId}`, ...members.map((memberId) => `user:${memberId}`)]).emit('message:new', payload);
  const update = { id: conversationId, lastMessageAt: msg.createdAt };
  io.to([`conv:${conversationId}`, ...members.map((memberId) => `user:${memberId}`)]).emit('conversation:update', update);
  return payload;
}

async function createGroupCallLogMessage(io, { conversationId, actorId, actorUsername, callType, durationSeconds }) {
  if (!conversationId) return null;
  const conv = await Conversation.findById(conversationId).lean();
  if (!conv || conv.type !== 'group') return null;
  const members = (conv.members || []).map(String);
  if (!members.includes(actorId)) return null;

  const label = callType === 'audio' ? 'Group voice call' : 'Group video call';
  const text = `${label} ended - ${formatCallDuration(durationSeconds)}`;
  const msg = await Message.create({
    conversationId,
    senderId: actorId,
    kind: 'text',
    text,
    deliveredTo: [actorId],
    seenBy: [actorId],
  });
  await Conversation.updateOne({ _id: conversationId }, { $set: { lastMessageAt: msg.createdAt } });

  const payload = {
    id: msg._id.toString(),
    conversationId: msg.conversationId.toString(),
    senderId: msg.senderId.toString(),
    senderUsername: actorUsername,
    kind: msg.kind,
    text: msg.text,
    file: msg.file || null,
    replyTo: null,
    forwardedFrom: null,
    deletedAt: null,
    editedAt: null,
    reactions: [],
    deliveredTo: (msg.deliveredTo || []).map(String),
    seenBy: (msg.seenBy || []).map(String),
    createdAt: msg.createdAt,
  };

  io.to([`conv:${conversationId}`, ...members.map((memberId) => `user:${memberId}`)]).emit('message:new', payload);
  const update = { id: conversationId, lastMessageAt: msg.createdAt };
  io.to([`conv:${conversationId}`, ...members.map((memberId) => `user:${memberId}`)]).emit('conversation:update', update);
  return payload;
}

async function requireConversationMember(conversationId, userId) {
  if (!conversationId) return null;
  const conv = await Conversation.findById(conversationId).lean();
  if (!conv) return null;
  const members = (conv.members || []).map(String);
  if (!members.includes(userId)) return null;
  return { conv, members };
}

function setupSocket(httpServer, { clientOrigin }) {
  const io = new Server(httpServer, {
    cors: { origin: clientOrigin, credentials: true },
  });
  setIo(io);

  io.use((socket, next) => {
    try {
      const token =
        socket.handshake.auth?.token ||
        (typeof socket.handshake.headers?.authorization === 'string' && socket.handshake.headers.authorization.startsWith('Bearer ')
          ? socket.handshake.headers.authorization.slice('Bearer '.length)
          : null);
      if (!token) return next(new Error('Missing auth token'));
      const payload = verifyToken(token, process.env.JWT_SECRET);
      socket.user = { id: payload.sub, username: payload.username };
      return next();
    } catch {
      return next(new Error('Invalid auth token'));
    }
  });

  io.on('connection', (socket) => {
    socket.join(`user:${socket.user.id}`);

    // mark online (support multiple tabs)
    const prev = onlineCounts.get(socket.user.id) || 0;
    onlineCounts.set(socket.user.id, prev + 1);
    if (prev === 0) {
      emitPresence(io, socket.user.id, { online: true, lastSeenAt: null }).catch(() => {});
    }

    socket.on('conversation:join', async ({ conversationId }) => {
      try {
        if (!conversationId) return;
        const conv = await Conversation.findById(conversationId).lean();
        if (!conv) return;
        if (!conv.members.map(String).includes(socket.user.id)) return;
        socket.join(`conv:${conversationId}`);
      } catch {
        // ignore
      }
    });

    socket.on('conversation:leave', ({ conversationId }) => {
      if (!conversationId) return;
      socket.leave(`conv:${conversationId}`);
    });

    socket.on('typing', async (data) => {
      try {
        const conversationId = data?.conversationId;
        const isTyping = !!data?.isTyping;
        if (!conversationId) return;
        const conv = await Conversation.findById(conversationId).lean();
        if (!conv) return;
        if (!conv.members.map(String).includes(socket.user.id)) return;

        io.to(`conv:${conversationId}`).emit('typing:update', {
          conversationId,
          userId: socket.user.id,
          username: socket.user.username,
          isTyping,
        });

        const key = `${conversationId}:${socket.user.id}`;
        if (typingTimers.has(key)) clearTimeout(typingTimers.get(key));
        if (isTyping) {
          typingTimers.set(
            key,
            setTimeout(() => {
              io.to(`conv:${conversationId}`).emit('typing:update', {
                conversationId,
                userId: socket.user.id,
                username: socket.user.username,
                isTyping: false,
              });
              typingTimers.delete(key);
            }, 2500)
          );
        }
      } catch {
        // ignore
      }
    });

    socket.on('presence:query', async (data, ack) => {
      try {
        const userIds = Array.isArray(data?.userIds) ? data.userIds.map(String).filter(Boolean) : [];
        const unique = Array.from(new Set(userIds));
        const users = await User.find({ _id: { $in: unique } }).select('lastSeenAt username').lean();
        const presence = {};
        users.forEach((u) => {
          const id = u._id.toString();
          presence[id] = {
            userId: id,
            username: u.username,
            online: (onlineCounts.get(id) || 0) > 0,
            lastSeenAt: u.lastSeenAt || null,
          };
        });
        ack?.({ ok: true, presence });
      } catch {
        ack?.({ ok: false, error: 'Server error' });
      }
    });

    socket.on('message:send', async (data, ack) => {
      try {
        const conversationId = data?.conversationId;
        const kind = typeof data?.kind === 'string' ? data.kind : 'text';
        const trimmed = typeof data?.text === 'string' ? data.text.trim() : '';
        const file = data?.file && typeof data.file === 'object' ? data.file : null;
        const replyTo = typeof data?.replyTo === 'string' ? data.replyTo : null;
        const forwardedFrom = data?.forwardedFrom && typeof data.forwardedFrom === 'object' ? data.forwardedFrom : null;
        const text = forwardedFrom ? resetForwardedPollVotes(trimmed) : trimmed;
        if (!conversationId) return ack?.({ ok: false, error: 'Missing conversationId' });
        if (kind === 'text' && text.length === 0) return ack?.({ ok: false, error: 'Missing text' });
        if (kind === 'file' && (!file?.url || !file?.name)) return ack?.({ ok: false, error: 'Missing file' });

        const conv = await Conversation.findById(conversationId).lean();
        if (!conv) return ack?.({ ok: false, error: 'Conversation not found' });
        if (!conv.members.map(String).includes(socket.user.id)) return ack?.({ ok: false, error: 'Not a member' });

        const msg = await Message.create({
          conversationId,
          senderId: socket.user.id,
          kind,
          text: kind === 'text' ? text : '',
          file: kind === 'file' ? file : null,
          replyTo,
          forwardedFrom,
          deliveredTo: [socket.user.id],
          seenBy: [socket.user.id],
        });
        await Conversation.updateOne({ _id: conversationId }, { $set: { lastMessageAt: msg.createdAt } });

        // Populate replyTo so clients get the full reply object
        let replyToPayload = null;
        if (replyTo) {
          const replyMsg = await Message.findById(replyTo)
            .populate('senderId', 'username')
            .lean();
          if (replyMsg) {
            replyToPayload = {
              id: replyMsg._id.toString(),
              kind: replyMsg.kind || 'text',
              text: replyMsg.text || '',
              file: replyMsg.file || null,
              senderId: (replyMsg.senderId?._id || replyMsg.senderId).toString(),
              senderUsername: replyMsg.senderId?.username || null,
              deletedAt: replyMsg.deletedAt || null,
            };
          }
        }

        const payload = {
          id: msg._id.toString(),
          conversationId: msg.conversationId.toString(),
          senderId: msg.senderId.toString(),
          senderUsername: socket.user.username,
          kind: msg.kind,
          text: msg.text,
          file: msg.file,
          replyTo: replyToPayload,
          forwardedFrom: msg.forwardedFrom || null,
          deletedAt: msg.deletedAt || null,
          editedAt: msg.editedAt || null,
          reactions: msg.reactions || [],
          deliveredTo: (msg.deliveredTo || []).map(String),
          seenBy: (msg.seenBy || []).map(String),
          createdAt: msg.createdAt,
        };

        const memberIds = (conv.members || []).map(String);
        io.to([`conv:${conversationId}`, ...memberIds.map((memberId) => `user:${memberId}`)]).emit('message:new', payload);

        const update = { id: conversationId, lastMessageAt: msg.createdAt };
        io.to([`conv:${conversationId}`, ...memberIds.map((memberId) => `user:${memberId}`)]).emit('conversation:update', update);
        ack?.({ ok: true, message: payload });
      } catch {
        ack?.({ ok: false, error: 'Server error' });
      }
    });

    socket.on('message:delivered', async (data) => {
      try {
        const conversationId = data?.conversationId;
        const messageIds = Array.isArray(data?.messageIds) ? data.messageIds.map(String) : [];
        if (!conversationId || !messageIds.length) return;
        const conv = await Conversation.findById(conversationId).lean();
        if (!conv) return;
        if (!conv.members.map(String).includes(socket.user.id)) return;

        await Message.updateMany(
          { _id: { $in: messageIds }, conversationId },
          { $addToSet: { deliveredTo: socket.user.id } }
        );
        io.to(`conv:${conversationId}`).emit('message:receipt', {
          conversationId,
          type: 'delivered',
          userId: socket.user.id,
          messageIds,
        });
      } catch {
        // ignore
      }
    });

    socket.on('message:seen', async (data) => {
      try {
        const conversationId = data?.conversationId;
        const messageIds = Array.isArray(data?.messageIds) ? data.messageIds.map(String) : [];
        if (!conversationId || !messageIds.length) return;
        const conv = await Conversation.findById(conversationId).lean();
        if (!conv) return;
        if (!conv.members.map(String).includes(socket.user.id)) return;

        await Message.updateMany(
          { _id: { $in: messageIds }, conversationId },
          { $addToSet: { seenBy: socket.user.id } }
        );
        io.to(`conv:${conversationId}`).emit('message:receipt', {
          conversationId,
          type: 'seen',
          userId: socket.user.id,
          messageIds,
        });
      } catch {
        // ignore
      }
    });

    socket.on('message:react', async (data, ack) => {
      try {
        const conversationId = data?.conversationId;
        const messageId = data?.messageId;
        const emoji = typeof data?.emoji === 'string' ? data.emoji.trim() : '';
        if (!conversationId || !messageId || !emoji) return ack?.({ ok: false, error: 'Missing fields' });

        const conv = await Conversation.findById(conversationId).lean();
        if (!conv) return ack?.({ ok: false, error: 'Conversation not found' });
        if (!conv.members.map(String).includes(socket.user.id)) return ack?.({ ok: false, error: 'Not a member' });

        const msg = await Message.findById(messageId);
        if (!msg) return ack?.({ ok: false, error: 'Message not found' });
        if (msg.conversationId.toString() !== conversationId) return ack?.({ ok: false, error: 'Invalid message' });
        if (msg.deletedAt) return ack?.({ ok: false, error: 'Message deleted' });

        const existingIdx = (msg.reactions || []).findIndex(
          (r) => r.emoji === emoji && r.userId.toString() === socket.user.id
        );
        if (existingIdx >= 0) msg.reactions.splice(existingIdx, 1);
        else msg.reactions.push({ emoji, userId: socket.user.id });
        await msg.save();

        io.to(`conv:${conversationId}`).emit('message:reaction', {
          conversationId,
          messageId: msg._id.toString(),
          reactions: msg.reactions || [],
        });
        ack?.({ ok: true });
      } catch {
        ack?.({ ok: false, error: 'Server error' });
      }
    });

    socket.on('message:edit', async (data, ack) => {
      try {
        const conversationId = data?.conversationId;
        const messageId = data?.messageId;
        const text = typeof data?.text === 'string' ? data.text.trim() : '';
        if (!conversationId || !messageId) return ack?.({ ok: false, error: 'Missing fields' });
        if (!text) return ack?.({ ok: false, error: 'Missing text' });

        const conv = await Conversation.findById(conversationId).lean();
        if (!conv) return ack?.({ ok: false, error: 'Conversation not found' });
        if (!conv.members.map(String).includes(socket.user.id)) return ack?.({ ok: false, error: 'Not a member' });

        const msg = await Message.findById(messageId);
        if (!msg) return ack?.({ ok: false, error: 'Message not found' });
        if (msg.conversationId.toString() !== conversationId) return ack?.({ ok: false, error: 'Invalid message' });
        if (msg.senderId.toString() !== socket.user.id) return ack?.({ ok: false, error: 'Only sender can edit' });
        if (msg.deletedAt) return ack?.({ ok: false, error: 'Message deleted' });
        if (msg.kind !== 'text') return ack?.({ ok: false, error: 'Only text messages can be edited' });

        msg.text = text;
        msg.editedAt = new Date();
        await msg.save();

        io.to(`conv:${conversationId}`).emit('message:edited', {
          conversationId,
          messageId: msg._id.toString(),
          text: msg.text,
          editedAt: msg.editedAt,
        });
        ack?.({ ok: true });
      } catch {
        ack?.({ ok: false, error: 'Server error' });
      }
    });

    socket.on('poll:vote', async (data, ack) => {
      try {
        const conversationId = data?.conversationId;
        const messageId = data?.messageId;
        const optionIndex = typeof data?.optionIndex === 'number' ? data.optionIndex : -1;
        if (!conversationId || !messageId || optionIndex < 0) return ack?.({ ok: false, error: 'Missing fields' });

        const conv = await Conversation.findById(conversationId).lean();
        if (!conv) return ack?.({ ok: false, error: 'Conversation not found' });
        if (!conv.members.map(String).includes(socket.user.id)) return ack?.({ ok: false, error: 'Not a member' });

        const msg = await Message.findById(messageId);
        if (!msg) return ack?.({ ok: false, error: 'Message not found' });
        if (msg.conversationId.toString() !== conversationId) return ack?.({ ok: false, error: 'Invalid message' });
        if (msg.deletedAt) return ack?.({ ok: false, error: 'Message deleted' });

        // Parse poll JSON from message text
        const pMatch = msg.text?.match(/^\[POLL\]([\s\S]*?)\[\/POLL\]$/);
        if (!pMatch) return ack?.({ ok: false, error: 'Not a poll message' });

        let pollData;
        try { pollData = JSON.parse(pMatch[1]); } catch { return ack?.({ ok: false, error: 'Invalid poll data' }); }

        if (!Array.isArray(pollData.options) || optionIndex >= pollData.options.length) {
          return ack?.({ ok: false, error: 'Invalid option' });
        }

        if (msg.forwardedFrom && !pollData._forwardReset) {
          pollData = {
            ...pollData,
            _forwardReset: true,
            options: pollData.options.map((opt) => ({ ...opt, votes: [] })),
          };
        }

        // Keep one active vote per user, while allowing them to change answers.
        const voterId = String(socket.user.id);
        pollData.options = pollData.options.map((opt, i) => {
          const votes = [...new Set((Array.isArray(opt.votes) ? opt.votes : [])
            .map(String)
            .filter(uid => uid && uid !== voterId))];
          if (i === optionIndex && !votes.includes(voterId)) votes.push(voterId);
          return { ...opt, votes };
        });

        msg.text = `[POLL]${JSON.stringify(pollData)}[/POLL]`;
        await msg.save();

        io.to(`conv:${conversationId}`).emit('poll:update', {
          conversationId,
          messageId: msg._id.toString(),
          text: msg.text,
        });
        ack?.({ ok: true });
      } catch {
        ack?.({ ok: false, error: 'Server error' });
      }
    });

    socket.on('message:delete', async (data, ack) => {
      try {
        const conversationId = data?.conversationId;
        const messageId = data?.messageId;
        if (!conversationId || !messageId) return ack?.({ ok: false, error: 'Missing fields' });

        const conv = await Conversation.findById(conversationId).lean();
        if (!conv) return ack?.({ ok: false, error: 'Conversation not found' });
        if (!conv.members.map(String).includes(socket.user.id)) return ack?.({ ok: false, error: 'Not a member' });

        const msg = await Message.findById(messageId);
        if (!msg) return ack?.({ ok: false, error: 'Message not found' });
        if (msg.conversationId.toString() !== conversationId) return ack?.({ ok: false, error: 'Invalid message' });
        if (msg.senderId.toString() !== socket.user.id) return ack?.({ ok: false, error: 'Only sender can delete' });

        msg.deletedAt = new Date();
        msg.deletedBy = socket.user.id;
        msg.text = '';
        msg.file = null;
        await msg.save();

        io.to(`conv:${conversationId}`).emit('message:deleted', {
          conversationId,
          messageId: msg._id.toString(),
          deletedAt: msg.deletedAt,
          deletedBy: socket.user.id,
        });
        const update = { id: conversationId, lastMessageAt: msg.deletedAt };
        io.to(`conv:${conversationId}`).emit('conversation:update', update);
        (conv.members || []).map(String).forEach((memberId) => {
          io.to(`user:${memberId}`).emit('conversation:update', update);
        });
        ack?.({ ok: true });
      } catch {
        ack?.({ ok: false, error: 'Server error' });
      }
    });

    // ── WebRTC Signaling ──────────────────────────────────────────────────
    socket.on('call:offer', ({ to, offer, callType, conversationId }) => {
      // callType: 'video' | 'audio'
      io.to(`user:${to}`).emit('call:incoming', {
        from: socket.user.id,
        fromUsername: socket.user.username,
        offer,
        callType: callType || 'video',
        conversationId,
      });
    });

    socket.on('call:answer', ({ to, answer }) => {
      io.to(`user:${to}`).emit('call:answered', { from: socket.user.id, answer });
    });

    socket.on('call:ice', ({ to, candidate }) => {
      io.to(`user:${to}`).emit('call:ice', { from: socket.user.id, candidate });
    });

    socket.on('call:end', async ({ to, conversationId, callType, durationSeconds }) => {
      io.to(`user:${to}`).emit('call:ended', { from: socket.user.id });
      try {
        await createCallLogMessage(io, {
          conversationId,
          actorId: socket.user.id,
          actorUsername: socket.user.username,
          peerId: to,
          callType,
          durationSeconds,
          status: 'ended',
        });
      } catch {
        // ignore call log failures
      }
    });

    socket.on('call:reject', async ({ to, conversationId, callType }) => {
      io.to(`user:${to}`).emit('call:rejected', { from: socket.user.id });
      try {
        await createCallLogMessage(io, {
          conversationId,
          actorId: socket.user.id,
          actorUsername: socket.user.username,
          peerId: to,
          callType,
          durationSeconds: 0,
          status: 'rejected',
        });
      } catch {
        // ignore call log failures
      }
    });

    socket.on('call:group-join', async ({ conversationId, callType, start }, ack) => {
      try {
        const checked = await requireConversationMember(conversationId, socket.user.id);
        if (!checked) return ack?.({ ok: false, error: 'Not a member' });
        const { conv, members } = checked;
        if (conv.type !== 'group') return ack?.({ ok: false, error: 'Not a group' });

        const roomName = `call:${conversationId}`;
        const existingRoom = groupCallRooms.get(String(conversationId)) || new Map();
        const existingUsers = Array.from(existingRoom.values()).filter((u) => u.id !== socket.user.id);

        socket.join(roomName);
        existingRoom.set(socket.user.id, { id: socket.user.id, username: socket.user.username });
        groupCallRooms.set(String(conversationId), existingRoom);

        socket.emit('call:group-users', { conversationId, users: existingUsers });
        socket.to(roomName).emit('call:group-user-joined', {
          conversationId,
          user: { id: socket.user.id, username: socket.user.username },
        });

        if (start) {
          members
            .filter((memberId) => memberId !== socket.user.id)
            .forEach((memberId) => {
              io.to(`user:${memberId}`).emit('call:incoming', {
                from: socket.user.id,
                fromUsername: socket.user.username,
                callType: callType || 'video',
                conversationId,
                isGroup: true,
                groupName: conv.name || 'Group',
              });
            });
        }

        ack?.({ ok: true });
      } catch {
        ack?.({ ok: false, error: 'Server error' });
      }
    });

    socket.on('call:group-signal', async ({ conversationId, to, description, candidate }) => {
      try {
        const checked = await requireConversationMember(conversationId, socket.user.id);
        if (!checked || !to) return;
        if (!checked.members.includes(String(to))) return;
        io.to(`user:${to}`).emit('call:group-signal', {
          conversationId,
          from: socket.user.id,
          fromUsername: socket.user.username,
          description,
          candidate,
        });
      } catch {
        // ignore
      }
    });

    socket.on('call:group-leave', async ({ conversationId, callType, durationSeconds }) => {
      try {
        const roomKey = String(conversationId || '');
        const roomName = `call:${roomKey}`;
        socket.leave(roomName);

        const room = groupCallRooms.get(roomKey);
        let roomEnded = false;
        if (room) {
          room.delete(socket.user.id);
          socket.to(roomName).emit('call:group-user-left', { conversationId, userId: socket.user.id });
          if (room.size === 0) {
            groupCallRooms.delete(roomKey);
            roomEnded = true;
          }
        }

        if (roomEnded) {
          await createGroupCallLogMessage(io, {
            conversationId,
            actorId: socket.user.id,
            actorUsername: socket.user.username,
            callType,
            durationSeconds,
          });
        }
      } catch {
        // ignore
      }
    });

    socket.on('disconnect', () => {
      for (const [conversationId, room] of groupCallRooms.entries()) {
        if (room.has(socket.user.id)) {
          room.delete(socket.user.id);
          io.to(`call:${conversationId}`).emit('call:group-user-left', { conversationId, userId: socket.user.id });
          if (room.size === 0) groupCallRooms.delete(conversationId);
        }
      }

      // clear typing states for this user (best-effort)
      for (const key of typingTimers.keys()) {
        if (key.endsWith(`:${socket.user.id}`)) {
          const [conversationId] = key.split(':');
          clearTimeout(typingTimers.get(key));
          typingTimers.delete(key);
          io.to(`conv:${conversationId}`).emit('typing:update', {
            conversationId,
            userId: socket.user.id,
            username: socket.user.username,
            isTyping: false,
          });
        }
      }

      const prevCount = onlineCounts.get(socket.user.id) || 0;
      const next = Math.max(0, prevCount - 1);
      if (next === 0) onlineCounts.delete(socket.user.id);
      else onlineCounts.set(socket.user.id, next);

      if (prevCount === 1) {
        const lastSeenAt = new Date();
        User.updateOne({ _id: socket.user.id }, { $set: { lastSeenAt } }).catch(() => {});
        emitPresence(io, socket.user.id, { online: false, lastSeenAt }).catch(() => {});
      }
    });
  });

  return io;
}

module.exports = { setupSocket };
