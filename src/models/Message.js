const mongoose = require('mongoose');

const messageSchema = new mongoose.Schema(
  {
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', required: true, index: true },
    senderId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    kind: { type: String, enum: ['text', 'file'], default: 'text', required: true },
    text: { type: String, trim: true, maxlength: 2000, default: '' },
    file: {
      url: { type: String },
      name: { type: String },
      mime: { type: String },
      size: { type: Number },
    },
    replyTo: { type: mongoose.Schema.Types.ObjectId, ref: 'Message' },
    forwardedFrom: {
      messageId: { type: String },
      senderId: { type: String },
      senderUsername: { type: String },
      kind: { type: String },
      text: { type: String },
      file: {
        url: { type: String },
        name: { type: String },
        mime: { type: String },
        size: { type: Number },
      },
    },
    deletedAt: { type: Date },
    deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },

    editedAt: { type: Date },
    reactions: [
      {
        emoji: { type: String, required: true },
        userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
      },
    ],
    deliveredTo: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
    seenBy: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  },
  { timestamps: true }
);

messageSchema.index({ conversationId: 1, createdAt: -1 });

module.exports = mongoose.model('Message', messageSchema);

