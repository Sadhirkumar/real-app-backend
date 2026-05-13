const mongoose = require('mongoose');

const statusSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: { type: String, enum: ['text', 'image', 'video'], required: true },
    content: { type: String, required: true }, // text content or file URL
    caption: { type: String, default: '' },
    bgColor: { type: String, default: '#1a1a2e' }, // for text statuses
    viewers: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
    expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Status', statusSchema);
