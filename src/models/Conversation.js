const mongoose = require('mongoose');

const conversationSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ['dm', 'group'], required: true },
    name: { type: String, trim: true, maxlength: 64 },
    members: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true }],
    lastMessageAt: { type: Date },
  },
  { timestamps: true }
);

conversationSchema.index({ members: 1, type: 1 });

module.exports = mongoose.model('Conversation', conversationSchema);

